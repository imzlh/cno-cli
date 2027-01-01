/**
 * Native nghttp2 flow control, callback ownership, and feature-disabled behavior.
 *
 * COVERAGE WARNING: every protocol test below is gated by `h2Available()`. A
 * green file with CNO_EMBED_EXT_H2=OFF means only the unconditional gates ran;
 * native HTTP/2 behavior remains unmeasured. Build with
 * -DCNO_EMBED_EXT_H2=ON to execute the protocol tests.
 *
 * The two GATE tests at the bottom intentionally run in every build and assert
 * the fail-closed contract. Do not add `ignore:` to them.
 */
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import {
    h2Available,
    requireH2,
    tryLoadH2,
    __forceH2Unavailable,
    type H2Header,
    type H2Session,
} from '@cnojs/http/h2-native';
import { h2 } from '@cnojs/http/h2';
import { concatBytes as joinBytes } from '../_helpers/bytes';

function wirePair(client: H2Session, server: H2Session) {
    const toServer: Uint8Array[] = [];
    const toClient: Uint8Array[] = [];
    client.onsend = chunk => toServer.push(new Uint8Array(chunk));
    server.onsend = chunk => toClient.push(new Uint8Array(chunk));

    const drain = () => {
        for (let turn = 0; turn < 1000; turn++) {
            let progressed = false;
            while (toServer.length > 0) {
                progressed = true;
                server.receive(toServer.shift()!);
            }
            while (toClient.length > 0) {
                progressed = true;
                client.receive(toClient.shift()!);
            }
            if (!progressed) return;
        }
        throw new Error('HTTP/2 in-memory pump did not quiesce');
    };

    return { drain, toClient };
}

function requestHeaders(method = 'GET'): H2Header[] {
    return [
        [':method', method],
        [':path', '/'],
        [':scheme', 'http'],
        [':authority', 'localhost'],
    ];
}

Deno.test({
    name: 'native h2: flow-controlled DATA owns bytes until provider EOF',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const received: Uint8Array[] = [];
    let remoteEnded = false;

    const { drain } = wirePair(client, server);
    server.ondata = (_streamId, chunk, ended) => {
        received.push(new Uint8Array(chunk));
        remoteEnded ||= ended;
    };

    try {
        drain();
        const streamId = client.request(requestHeaders('POST'), false);
        const payload = new Uint8Array(256 * 1024);
        payload.fill(0x61);
        client.write(streamId, payload, true);
        payload.fill(0x62);
        drain();

        const body = joinBytes(received);
        strictEqual(body.byteLength, 256 * 1024);
        deepStrictEqual(body, new Uint8Array(body.byteLength).fill(0x61));
        strictEqual(remoteEnded, true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: physical DATA credit gates the next frame',
    ignore: !h2Available(),
}, () => {
    const native = requireH2();
    const sender = new native.Session(false, undefined, { manualDataOutput: true });
    const receiver = new native.Session(true);
    const toReceiver: Uint8Array[] = [];
    const toSender: Uint8Array[] = [];
    const received: Uint8Array[] = [];
    let dataFrames = 0;
    let ended = false;
    sender.onsend = chunk => toReceiver.push(new Uint8Array(chunk));
    receiver.onsend = chunk => toSender.push(new Uint8Array(chunk));
    receiver.ondata = (_streamId, chunk, endStream) => {
        received.push(new Uint8Array(chunk));
        ended ||= endStream;
    };
    sender.onframesent = (frameType, _streamId, _flags) => {
        if (frameType === native.constants.DATA) dataFrames++;
    };

    const drain = () => {
        for (let turn = 0; turn < 100; turn++) {
            let progressed = false;
            while (toReceiver.length > 0) {
                progressed = true;
                receiver.receive(toReceiver.shift()!);
            }
            while (toSender.length > 0) {
                progressed = true;
                sender.receive(toSender.shift()!);
            }
            if (!progressed) return;
        }
        throw new Error('HTTP/2 physical credit pump did not quiesce');
    };

    try {
        drain();
        const streamId = sender.request(requestHeaders('POST'), false);
        drain();
        sender.write(streamId, new Uint8Array([0x61]), false);
        strictEqual(dataFrames, 1);
        sender.write(streamId, new Uint8Array([0x62]), true);
        strictEqual(dataFrames, 1, 'a second DATA frame must wait for physical credit');

        sender.releaseDataCredit();
        strictEqual(dataFrames, 2);
        drain();
        deepStrictEqual(joinBytes(received), new Uint8Array([0x61, 0x62]));
        strictEqual(ended, true);
    } finally {
        sender.destroy();
        receiver.destroy();
    }
});

Deno.test({
    name: 'native h2: a retired tail DATA source leaves later writes linked',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true, undefined, { manualDataOutput: true });
    const { drain } = wirePair(client, server);
    const received = new Map<number, Uint8Array[]>();
    const ended = new Set<number>();
    let responseCount = 0;
    let firstStreamId = 0;
    let firstBytes = 0;
    const firstPayload = new Uint8Array(256 * 1024).fill(0x41);

    server.onstream = streamId => {
        server.respond(streamId, [[':status', '200']], false);
        if (responseCount++ === 0) server.write(streamId, firstPayload, false);
        else server.write(streamId, new Uint8Array([0x43]), true);
    };
    client.ondata = (streamId, chunk) => {
        let body = received.get(streamId);
        if (!body) received.set(streamId, body = []);
        body.push(new Uint8Array(chunk));
        if (streamId === firstStreamId) firstBytes += chunk.byteLength;
    };
    client.onframe = (frameType, streamId, flags) => {
        if (frameType === h2.constants.DATA && (flags & h2.constants.FLAG_END_STREAM)) ended.add(streamId);
    };

    try {
        drain();
        const first = client.request(requestHeaders(), true);
        firstStreamId = first;
        drain();
        const retired = client.request(requestHeaders(), true);
        drain();
        client.reset(retired);
        drain();
        const last = client.request(requestHeaders(), true);
        drain();

        for (let turn = 0; turn < 20 && (firstBytes < firstPayload.byteLength || !ended.has(last)); turn++) {
            server.releaseDataCredit();
            drain();
        }

        const firstBody = joinBytes(received.get(first) ?? []);
        strictEqual(firstBody.byteLength, firstPayload.byteLength);
        deepStrictEqual(firstBody, firstPayload);
        deepStrictEqual(joinBytes(received.get(retired) ?? []), new Uint8Array(0));
        deepStrictEqual(joinBytes(received.get(last) ?? []), new Uint8Array([0x43]));
        strictEqual(ended.has(last), true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: many interleaved stream sources submit in order',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    const streamCount = 128;
    const blockCount = 8;
    const received = new Map<number, Uint8Array[]>();
    server.onstream = streamId => {
        server.respond(streamId, [[':status', '200']], false);
        for (let block = 0; block < blockCount; block++) {
            server.write(streamId, new Uint8Array([block]), block === blockCount - 1);
        }
    };
    client.ondata = (streamId, chunk) => {
        let blocks = received.get(streamId);
        if (!blocks) received.set(streamId, blocks = []);
        blocks.push(new Uint8Array(chunk));
    };
    try {
        drain();
        for (let index = 0; index < streamCount; index++) client.request(requestHeaders(), true);
        drain();
        strictEqual(received.size, streamCount);
        for (const blocks of received.values()) {
            const bytes = joinBytes(blocks);
            strictEqual(bytes.byteLength, blockCount);
            deepStrictEqual(bytes, Uint8Array.from({ length: blockCount }, (_, index) => index));
        }
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test('h2 stream: queued DATA waits for its own frames before advancing', async () => {
    const submitted: Array<{ length: number; endStream: boolean }> = [];
    const Stream = h2.Stream as unknown as new (conn: unknown, id: number, isServer: boolean) => InstanceType<typeof h2.Stream>;
    const stream = new Stream({
        session: {
            write(_id: number, data: Uint8Array, endStream: boolean) {
                submitted.push({ length: data.byteLength, endStream });
            },
        },
    }, 1, false);
    stream.markHeadSent(false);

    const first = stream.writeData(new Uint8Array(2));
    const second = stream.writeData(new Uint8Array(3));
    deepStrictEqual(submitted, [{ length: 2, endStream: false }]);

    stream.acceptDataFrameSent(2, 0);
    await first;
    await Promise.resolve();
    deepStrictEqual(submitted, [
        { length: 2, endStream: false },
        { length: 3, endStream: false },
    ]);

    stream.acceptDataFrameSent(3, 0);
    await second;
    const ending = stream.sendData(new Uint8Array(0), true);
    deepStrictEqual(submitted.at(-1), { length: 0, endStream: true });
    stream.acceptDataFrameSent(0, 1);
    await ending;

    const largeSubmitted: Array<{ length: number; endStream: boolean }> = [];
    const largeStream = new Stream({
        session: {
            write(_id: number, data: Uint8Array, endStream: boolean) {
                largeSubmitted.push({ length: data.byteLength, endStream });
            },
        },
    }, 3, false);
    largeStream.markHeadSent(false);
    const largeWrite = largeStream.sendData(new Uint8Array((1 << 20) + 7), true);
    deepStrictEqual(largeSubmitted, [{ length: 1 << 20, endStream: false }]);
    largeStream.acceptDataFrameSent(1 << 20, 0);
    for (let turn = 0; turn < 10 && largeSubmitted.length === 1; turn++) await Promise.resolve();
    deepStrictEqual(largeSubmitted.at(-1), { length: 7, endStream: true });
    largeStream.acceptDataFrameSent(7, 0);
    await largeWrite;
});

Deno.test('h2 stream: queued DATA waits for physical frame completion', async () => {
    const submitted: number[] = [];
    const Stream = h2.Stream as unknown as new (conn: unknown, id: number, isServer: boolean) => InstanceType<typeof h2.Stream>;
    const stream = new Stream({
        session: {
            write(_id: number, data: Uint8Array) {
                submitted.push(data.byteLength);
            },
        },
    }, 5, false);
    stream.markHeadSent(false);

    const first = stream.writeData(new Uint8Array(2));
    const second = stream.writeData(new Uint8Array(3));
    const physical = Promise.withResolvers<void>();
    stream.acceptDataFrameSent(2, 0, physical.promise);
    deepStrictEqual(submitted, [2]);

    physical.resolve();
    await first;
    deepStrictEqual(submitted, [2, 3]);
    stream.acceptDataFrameSent(3, 0);
    await second;
});

Deno.test({
    name: 'native h2: connection-only consumption does not release the stream window',
    ignore: !h2Available(),
}, () => {
    const native = requireH2();
    const windowSize = 65535;
    const client = new native.Session(false);
    const server = new native.Session(true, { initialWindowSize: windowSize }, {
        manualWindowUpdate: true,
    });
    const { drain } = wirePair(client, server);
    let received = 0;
    server.ondata = (_streamId, chunk) => { received += chunk.byteLength; };
    try {
        drain();
        const streamId = client.request(requestHeaders('POST'), false);
        client.write(streamId, new Uint8Array(256 * 1024).fill(0x61), true);
        drain();
        strictEqual(received, windowSize);
        strictEqual(client.remoteWnd, 0);

        server.consume(0, received);
        drain();
        strictEqual(client.remoteWnd, windowSize);
        strictEqual(received, windowSize);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: manual stream consumption advances flow-controlled DATA',
    ignore: !h2Available(),
}, () => {
    const native = requireH2();
    const windowSize = 65535;
    const client = new native.Session(false);
    const server = new native.Session(true, { initialWindowSize: windowSize }, {
        manualWindowUpdate: true,
    });
    const { drain } = wirePair(client, server);
    const chunks: Uint8Array[] = [];
    let received = 0;
    server.ondata = (_streamId, chunk) => {
        chunks.push(new Uint8Array(chunk));
        received += chunk.byteLength;
    };
    try {
        drain();
        const streamId = client.request(requestHeaders('POST'), false);
        const payload = new Uint8Array(256 * 1024).fill(0x61);
        client.write(streamId, payload, true);
        drain();
        strictEqual(received, windowSize);
        strictEqual(client.remoteWnd, 0);

        let consumed = 0;
        const maxUpdates = Math.ceil(payload.byteLength / windowSize) + 1;
        for (let update = 0; update < maxUpdates && received < payload.byteLength; update++) {
            const before = received;
            const available = received - consumed;
            ok(available > 0);
            server.consume(streamId, available);
            consumed = received;
            drain();
            if (received < payload.byteLength) ok(received > before);
        }

        strictEqual(received, payload.byteLength);
        deepStrictEqual(joinBytes(chunks), payload);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: callback-triggered destroy is deferred until native frames unwind',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();

    {
        const session = new h2.Session(false);
        let sends = 0;
        session.onsend = () => {
            sends++;
            session.destroy();
        };
        strictEqual(sends > 0, true);
        strictEqual(session.wantRead, undefined);
        session.destroy();
    }

    {
        const client = new h2.Session(false);
        const server = new h2.Session(true);
        const { drain } = wirePair(client, server);
        let frames = 0;
        server.onframe = () => {
            frames++;
            server.destroy();
        };
        try {
            drain();
            strictEqual(frames > 0, true);
        } finally {
            client.destroy();
            server.destroy();
        }
    }

    {
        const client = new h2.Session(false);
        const server = new h2.Session(true);
        const { drain } = wirePair(client, server);
        let streams = 0;
        server.onstream = () => {
            streams++;
            server.destroy();
        };
        try {
            drain();
            client.request(requestHeaders(), true);
            drain();
            strictEqual(streams, 1);
        } finally {
            client.destroy();
            server.destroy();
        }
    }

    {
        const client = new h2.Session(false);
        const server = new h2.Session(true);
        const { drain } = wirePair(client, server);
        let dataCallbacks = 0;
        server.ondata = () => {
            dataCallbacks++;
            server.destroy();
        };
        try {
            drain();
            const streamId = client.request(requestHeaders('POST'), false);
            client.write(streamId, new Uint8Array([1]), true);
            drain();
            strictEqual(dataCallbacks, 1);
        } finally {
            client.destroy();
            server.destroy();
        }
    }

    {
        const client = new h2.Session(false);
        const server = new h2.Session(true);
        const { drain } = wirePair(client, server);
        let closes = 0;
        server.onclose = () => {
            closes++;
            server.destroy();
        };
        try {
            drain();
            const streamId = client.request(requestHeaders(), false);
            drain();
            client.reset(streamId);
            drain();
            strictEqual(closes, 1);
        } finally {
            client.destroy();
            server.destroy();
        }
    }
});

Deno.test({
    name: 'native h2: respond and write inside onstream flush after receive unwinds',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain, toClient } = wirePair(client, server);
    const received: Uint8Array[] = [];
    let callbackActive = false;
    let sendReentered = false;
    let ended = false;

    server.onsend = chunk => {
        if (callbackActive) sendReentered = true;
        toClient.push(new Uint8Array(chunk));
    };
    server.onstream = streamId => {
        callbackActive = true;
        server.respond(streamId, [[':status', '200']], false);
        server.write(streamId, new TextEncoder().encode('ok'), true);
        callbackActive = false;
    };
    client.ondata = (_streamId, chunk, endStream) => {
        received.push(new Uint8Array(chunk));
        ended ||= endStream;
    };
    client.onframe = (frameType, _streamId, flags) => {
        if (frameType === h2.constants.DATA && (flags & h2.constants.FLAG_END_STREAM)) ended = true;
    };

    try {
        drain();
        client.request(requestHeaders(), true);
        drain();
        strictEqual(sendReentered, false);
        strictEqual(ended, true);
        deepStrictEqual(joinBytes(received), new Uint8Array([0x6f, 0x6b]));
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: queues flow-controlled consecutive DATA writes in order',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    const received: Uint8Array[] = [];
    const blocks = [
        new Uint8Array(128 * 1024).fill(0x61),
        new Uint8Array(128 * 1024).fill(0x62),
        new Uint8Array(128 * 1024).fill(0x63),
    ];
    let ended = false;

    server.ondata = (_streamId, chunk, endStream) => {
        received.push(new Uint8Array(chunk));
        ended ||= endStream;
    };
    server.onframe = (frameType, _streamId, flags) => {
        if (frameType === h2.constants.DATA && (flags & h2.constants.FLAG_END_STREAM)) ended = true;
    };

    try {
        drain();
        const streamId = client.request(requestHeaders('POST'), false);
        client.write(streamId, blocks[0], false);
        client.write(streamId, blocks[1], false);
        client.write(streamId, blocks[2], true);
        drain();

        deepStrictEqual(joinBytes(received), joinBytes(blocks));
        strictEqual(ended, true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: rejects writes queued after END_STREAM synchronously',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    const received: Uint8Array[] = [];
    let streamCount = 0;
    const rejectionMessages: string[] = [];

    server.onstream = streamId => {
        if (streamCount++ === 0) {
            server.respond(streamId, [[':status', '200']], false);
            server.write(streamId, new Uint8Array([0x61]), true);
        } else {
            server.respond(streamId, [[':status', '204']], true);
        }
        try {
            server.write(streamId, new Uint8Array([0x62]), false);
        } catch (error) {
            rejectionMessages.push(String(error));
        }
    };
    client.ondata = (_streamId, chunk) => received.push(new Uint8Array(chunk));

    try {
        drain();
        client.request(requestHeaders(), true);
        client.request(requestHeaders(), true);
        drain();
        deepStrictEqual(joinBytes(received), new Uint8Array([0x61]));
        strictEqual(streamCount, 2);
        strictEqual(rejectionMessages.length, 2);
        strictEqual(rejectionMessages.every(message => /END_STREAM/i.test(message)), true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: retires every queued DATA source after submit failure',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    let queued = false;

    server.onsettings = isAck => {
        if (isAck || queued) return;
        queued = true;
        server.write(0, new Uint8Array([0x61]), false);
        server.write(0, new Uint8Array([0x62]), true);
    };

    try {
        throws(() => drain());
        strictEqual(queued, true);
        server.flush();
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: sends trailers after queued flow-controlled DATA',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    const received: Uint8Array[] = [];
    const blocks = [
        new Uint8Array(96 * 1024).fill(0x71),
        new Uint8Array(96 * 1024).fill(0x72),
    ];
    const receivedTrailers: H2Header[][] = [];
    let ended = false;
    let writeAfterTrailersRejected = false;

    server.onstream = streamId => {
        server.respond(streamId, [[':status', '200']], false);
        server.write(streamId, blocks[0], false);
        server.write(streamId, blocks[1], false);
        server.trailers(streamId, [['x-checksum', 'ok']]);
        try {
            server.write(streamId, new Uint8Array([0x73]), false);
        } catch (_error) {
            writeAfterTrailersRejected = true;
        }
    };
    client.ondata = (_streamId, chunk) => received.push(new Uint8Array(chunk));
    client.onheaders = (_streamId, headers, flags) => {
        receivedTrailers.push(headers);
        ended ||= Boolean(flags & h2.constants.FLAG_END_STREAM);
    };

    try {
        drain();
        client.request(requestHeaders(), true);
        drain();
        deepStrictEqual(joinBytes(received), joinBytes(blocks));
        deepStrictEqual(receivedTrailers, [[['x-checksum', 'ok']]]);
        strictEqual(ended, true);
        strictEqual(writeAfterTrailersRejected, true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: queues consecutive DATA writes per stream',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    const received: Uint8Array[] = [];
    let ended = false;

    server.onstream = streamId => {
        server.respond(streamId, [[':status', '200']], false);
        server.write(streamId, new Uint8Array([0x61]), false);
        server.write(streamId, new Uint8Array([0x62]), false);
        server.write(streamId, new Uint8Array(0), true);
    };
    client.ondata = (_streamId, chunk, endStream) => {
        received.push(new Uint8Array(chunk));
        ended ||= endStream;
    };
    client.onframe = (frameType, _streamId, flags) => {
        if (frameType === h2.constants.DATA && (flags & h2.constants.FLAG_END_STREAM)) ended = true;
    };

    try {
        drain();
        client.request(requestHeaders(), true);
        drain();
        deepStrictEqual(joinBytes(received), new Uint8Array([0x61, 0x62]));
        strictEqual(ended, true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: callback exceptions propagate to the receive caller',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain } = wirePair(client, server);
    const sentinel = new Error('settings callback failed');
    server.onsettings = () => { throw sentinel; };
    try {
        throws(drain, error => error === sentinel);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({
    name: 'native h2: the package entry resolves the embedded module',
    ignore: !h2Available(),
}, async () => {
    const module = await import('@cnojs/http/ext-h2');
    strictEqual(module.default, requireH2());
});

Deno.test({
    name: 'native h2: workers exchange flow-controlled DATA using their own sessions',
    ignore: !h2Available(),
    timeout: 15000,
}, async () => {
    const source = `
        const { Session, constants } = import.meta.use('@cnojs/http/ext-h2');
        const client = new Session(false);
        const server = new Session(true);
        const toClient = [];
        const toServer = [];
        let bytes = 0;
        let ended = false;
        client.onsend = data => toServer.push(data.slice());
        server.onsend = data => toClient.push(data.slice());
        server.onstream = id => {
            server.respond(id, [[':status', '200']], false);
            server.write(id, new Uint8Array(256 * 1024).fill(0x61), true);
        };
        client.ondata = (_id, data) => {
            for (const value of data) if (value !== 0x61) throw new Error('corrupt DATA');
            bytes += data.byteLength;
        };
        client.onframe = (type, _id, flags) => {
            if (type === constants.DATA && (flags & constants.FLAG_END_STREAM)) ended = true;
        };
        client.request([
            [':method', 'GET'], [':path', '/'],
            [':scheme', 'http'], [':authority', 'localhost'],
        ], true);
        for (let turn = 0; turn < 1000 && (toClient.length || toServer.length); turn++) {
            while (toServer.length) server.receive(toServer.shift());
            while (toClient.length) client.receive(toClient.shift());
        }
        client.destroy();
        server.destroy();
        self.postMessage({ bytes, ended });
        self.close();
    `;
    const worker = new Worker(`data:application/typescript;base64,${btoa(source)}`, { type: 'module' });
    try {
        const reply = await new Promise<{ bytes: number; ended: boolean }>((resolve, reject) => {
            worker.onmessage = event => resolve(event.data);
            worker.onerror = reject;
        });
        deepStrictEqual(reply, { bytes: 256 * 1024, ended: true });
        const session = new (requireH2().Session)(false);
        session.destroy();
    } finally {
        worker.terminate();
    }
});

Deno.test({
    name: 'native h2: rejects malformed header lists without crashing',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const session = new h2.Session(false);
    session.onsend = () => {};
    try {
        throws(
            () => Reflect.apply(session.request, session, [{ ':method': 'GET' }, true]),
            /headers must be an array/i,
        );
        throws(
            () => Reflect.apply(session.request, session, [[[':method', 1]], true]),
            /names and values must be strings/i,
        );
        throws(
            () => Reflect.apply(session.request, session, [[['x-test', 'a\0b']], true]),
            /must not contain NUL/i,
        );
    } finally {
        session.destroy();
    }
});

Deno.test({
    name: 'native h2: terminal protocol errors stop input and queue GOAWAY',
    ignore: !h2Available(),
}, () => {
    const h2 = requireH2();
    const client = new h2.Session(false);
    const server = new h2.Session(true);
    const { drain, toClient } = wirePair(client, server);
    try {
        drain();
        let threw = false;
        try {
            server.receive(new Uint8Array([0, 0, 0, h2.constants.DATA, 0, 0, 0, 0, 1]));
        } catch {
            threw = true;
        }
        strictEqual(threw, false);
        strictEqual(server.wantRead, false);
        strictEqual(server.wantWrite, false);
        let goaway = false;
        for (const chunk of toClient) {
            for (let offset = 0; offset + 9 <= chunk.byteLength;) {
                const length = (chunk[offset]! << 16) | (chunk[offset + 1]! << 8) | chunk[offset + 2]!;
                if (chunk[offset + 3] === h2.constants.GOAWAY) goaway = true;
                offset += 9 + length;
                if (offset > chunk.byteLength) break;
            }
        }
        strictEqual(goaway, true);
    } finally {
        client.destroy();
        server.destroy();
    }
});

/* ── GATE: these two run in EVERY build configuration ──────────────────────
 * Without them this file reported PASS while executing zero tests whenever
 * CNO_EMBED_EXT_H2=OFF. They assert the fail-closed contract rather than the
 * native behaviour, so they are meaningful with or without the extension.
 * Never add an `ignore:` to them. */

Deno.test({
    name: 'native h2 GATE: the load gate is self-consistent and names its build flag',
}, () => {
    // h2Available() must never disagree with tryLoadH2().
    strictEqual(h2Available(), tryLoadH2() !== null);
    if (h2Available()) {
        const mod = requireH2();
        strictEqual(tryLoadH2(), mod, 'tryLoadH2 is cached/stable');
    } else {
        // The error must be actionable: it has to name the build flag, or nobody
        // reading a CI log can tell a missing extension from a broken one.
        let msg = '';
        try {
            requireH2();
            ok(false, 'expected requireH2() to throw when h2 is unavailable');
        } catch (e) {
            msg = e instanceof Error ? e.message : String(e);
        }
        ok(/CNO_EMBED_EXT_H2/.test(msg), `message must name the build flag, got: ${msg}`);
        ok(/HTTP\/2/i.test(msg), msg);
    }
});

Deno.test({
    name: 'native h2 GATE: h2 protocol module fails closed, it does not silently no-op',
}, async () => {
    // __forceH2Unavailable drives the same path as CNO_EMBED_EXT_H2=OFF, so this
    // half of the contract is measured even on a build that HAS the extension.
    __forceH2Unavailable(true);
    try {
        strictEqual(h2Available(), false);
        strictEqual(tryLoadH2(), null);

        // Both protocol entry points must reject. A resolved promise here would
        // mean an h2 connection object built on a missing native.
        for (const [label, run] of [
            ['server.accept', () => h2.server.accept(null as never, { secure: true } as never)],
            ['client.connect', () => h2.client.connect(null as never, { secure: true } as never)],
        ] as const) {
            await rejects(run, error => {
                const msg = error instanceof Error ? error.message : String(error);
                return /CNO_EMBED_EXT_H2/.test(msg);
            }, `${label} must reject with the build flag when the native is absent`);
        }

        // requireH2 reached through the protocol module must be the same gate.
        throws(() => h2.requireH2(), /CNO_EMBED_EXT_H2/);
    } finally {
        __forceH2Unavailable(false);
    }
    // The force flag must be reversible: a leaked `true` would silently disable
    // h2 for every test file that runs after this one in the same process.
    strictEqual(h2Available(), tryLoadH2() !== null);
});
