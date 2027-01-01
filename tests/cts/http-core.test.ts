import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { dnsCache, clearDnsCache } from '../../http/src/dns-cache.ts';
import { BodyBuffer } from '../../http/src/body-buffer.ts';
import { H1ServerConnection, HttpRequestBuilder, HttpResponseParser, h1 } from '../../http/src/h1.ts';
import type { H1ServerResponse } from '../../http/src/h1.ts';
import { H2Stream, h2 } from '../../http/src/h2.ts';
import { h2Available } from '../../http/src/h2-native.ts';
import { ALPN, HttpVersion, alpnToProtocol, defaultAlpnProtocols } from '../../http/src/protocol.ts';
import type { ProtocolConnection, ProtocolStream, RawRequest } from '../../http/src/protocol.ts';
import { Server } from '../../http/src/server.ts';
import { ResponseFraming } from '../../http/src/response.ts';
import { TcpSocket } from '../../http/src/socket.ts';
import {
    StreamingCompressor,
    StreamingDecompressor,
    createCompressor,
    createDecompressor,
    parseAcceptEncoding,
    pickEncoding,
    shouldCompress,
} from '../../http/src/zlib.ts';
import { concatBytes as concat } from '../_helpers/bytes';
import { withTimeout } from '../_helpers/timeout.ts';

const engine = import.meta.use('engine');
const streams = import.meta.use('streams');

function enc(s: string): Uint8Array {
    return new Uint8Array(engine.encodeString(s));
}

function dec(u8: Uint8Array): string {
    return engine.decodeString(u8);
}

Deno.test('http h2: a segmented write stays ahead of concurrent writes', async () => {
    const submitted: Uint8Array[] = [];
    const connection = {
        secure: false,
        session: {
            respond() {},
            write(_id: number, data: Uint8Array) { submitted.push(data.slice()); },
            reset() {},
        },
        resetStream() {},
    } as never;
    const stream = new H2Stream(connection, 1, true);
    stream.respond([[':status', '200']], false);
    const first = stream.writeData(new Uint8Array((1 << 20) + 3).fill(0x41));
    const second = stream.writeData(new Uint8Array([0x42, 0x43]));

    const waitForFrames = async (count: number) => {
        for (let attempt = 0; attempt < 20 && submitted.length < count; attempt++) await Promise.resolve();
        strictEqual(submitted.length, count);
    };
    const completeFrame = async (index: number) => {
        const physical = Promise.withResolvers<void>();
        stream.acceptDataFrameSent(submitted[index]!.byteLength, 0, physical.promise);
        physical.resolve();
        await Promise.resolve();
        await Promise.resolve();
    };

    try {
        await waitForFrames(1);
        await completeFrame(0);
        await waitForFrames(2);
        deepStrictEqual(Array.from(submitted[1]!), [0x41, 0x41, 0x41]);
        await completeFrame(1);
        await withTimeout(first, 1000, 'segmented HTTP/2 write');
        await waitForFrames(3);
        deepStrictEqual(Array.from(submitted[2]!), [0x42, 0x43]);
        await completeFrame(2);
        await withTimeout(second, 1000, 'concurrent HTTP/2 write');
    } finally {
        stream.abort();
    }
});

Deno.test('http h2: end preserves previously admitted writes', async () => {
    const submitted: Array<{ data: Uint8Array; endStream: boolean }> = [];
    const connection = {
        secure: false,
        session: {
            respond() {},
            write(_id: number, data: Uint8Array, endStream: boolean) {
                submitted.push({ data: data.slice(), endStream });
            },
            reset() {},
        },
        resetStream() {},
    } as never;
    const stream = new H2Stream(connection, 1, true);
    stream.respond([[':status', '200']], false);
    const prior = stream.writeData(new Uint8Array([0x41]));
    const ending = stream.end(new Uint8Array([0x42]));
    await rejects(stream.writeData(new Uint8Array([0x43])), /HTTP\/2 stream already ended/);

    const waitForFrames = async (count: number) => {
        for (let attempt = 0; attempt < 20 && submitted.length < count; attempt++) await Promise.resolve();
        strictEqual(submitted.length, count);
    };
    const completeFrame = async (index: number) => {
        const physical = Promise.withResolvers<void>();
        const frame = submitted[index]!;
        const flags = frame.endStream ? 1 : 0;
        stream.acceptDataFrameSent(frame.data.byteLength, flags, physical.promise);
        if (frame.endStream) stream.acceptLocalEnd(physical.promise);
        physical.resolve();
        await Promise.resolve();
        await Promise.resolve();
    };

    try {
        await waitForFrames(1);
        deepStrictEqual(Array.from(submitted[0]!.data), [0x41]);
        strictEqual(submitted[0]!.endStream, false);
        await completeFrame(0);
        await withTimeout(prior, 1000, 'admitted HTTP/2 write');
        await waitForFrames(2);
        deepStrictEqual(Array.from(submitted[1]!.data), [0x42]);
        strictEqual(submitted[1]!.endStream, true);
        await completeFrame(1);
        await withTimeout(ending, 1000, 'HTTP/2 end after write');
    } finally {
        stream.abort();
    }
});

Deno.test('http body buffer merges only unread bytes', () => {
    const buffer = new BodyBuffer();
    buffer.push(new Uint8Array([1]));
    buffer.push(new Uint8Array([2]));
    buffer.push(new Uint8Array([3]));
    strictEqual(buffer.shift()?.[0], 1);
    buffer.push(new Uint8Array([4]));
    deepStrictEqual([...buffer.merge()!], [2, 3, 4]);
    strictEqual(buffer.byteLength, 3);
});

Deno.test('http response framing filters HTTP2 hop headers without mutating caller fields', () => {
    const headers: [string, string][] = [
        ['Connection', 'keep-alive, X-Hop'], ['Keep-Alive', 'timeout=2'], ['X-Hop', 'removed'],
        ['Transfer-Encoding', 'chunked'], ['Upgrade', 'echo'], ['Proxy-Connection', 'keep-alive'],
        ['Content-Type', 'text/plain'],
    ];
    const framing = new ResponseFraming(200, headers, '2.0', false, { hasBody: true });
    deepStrictEqual(framing.headers, [['content-type', 'text/plain']]);
    strictEqual(headers.length, 7);
    strictEqual(framing.chunked, false);
    framing.close();
    for (const transfer of ['gzip', 'chunked']) {
        const fixed = new ResponseFraming(200, [['Transfer-Encoding', transfer], ['Content-Length', '2']],
            '2.0', false, { hasBody: true });
        deepStrictEqual(fixed.headers, [['content-length', '2']]);
        fixed.close();
    }
});

Deno.test('http response framing rejects status values outside the wire grammar', () => {
    for (const status of [-1, 0, 99, 1000, 200.5, NaN, Infinity]) {
        throws(() => new ResponseFraming(status, [], '1.1', false), RangeError);
    }
    for (const status of [100, 200, 599, 600, 999]) {
        const framing = new ResponseFraming(status, [], '1.1', false);
        strictEqual(framing.status, status);
        framing.close();
    }
});

Deno.test('http h1: 205 chunked responses send the required empty terminator', async () => {
    for (const method of ['GET', 'HEAD']) {
        const { connection, writes } = fakeH1Server(`${method} / HTTP/1.1\r\nHost: local\r\n\r\n`);
        try {
            await connection.handleRequest(async () => {
                const response = connection.currentResponse;
                await response.writeHead(205, 'Reset Content', [['Transfer-Encoding', 'chunked']]);
                await response.endResponse();
            });
            const wire = dec(concat(writes));
            strictEqual(wire.includes('transfer-encoding: chunked\r\n'), method === 'GET');
            strictEqual(wire.includes('content-length: 0\r\n'), method === 'HEAD');
            if (method === 'GET') ok(wire.endsWith('\r\n\r\n0\r\n\r\n'));
            else strictEqual(wire.slice(wire.indexOf('\r\n\r\n') + 4), '');
        } finally {
            connection.close();
        }
    }
});

Deno.test('http prepared response framing reserves output only when its head is sent', async () => {
    const { connection, writes } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n');
    try {
        strictEqual(await connection.handleRequest(async () => {
            const response = connection.currentResponse;
            response.prepareHead(200, 'Unused', [['content-length', '7']], { hasBody: true });
            const interim = response.prepareHead(103, 'Early Hints', []);
            await interim.send();
            throws(() => interim.send(), /Headers already sent/);
            await response.prepareHead(503, 'Recovered', [['content-length', '2']], { hasBody: true }).send();
            await response.endResponse('ok');
        }), true);
        const wire = dec(concat(writes));
        strictEqual(wire.includes('200 Unused'), false);
        strictEqual(wire.split('103 Early Hints').length, 2);
        ok(wire.endsWith('ok'));
    } finally {
        connection.close();
    }
});

async function fakeH1Client(responseText = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'):
    Promise<{ socket: TcpSocket; connection: ProtocolConnection; writes: Uint8Array[] }> {
    const writes: Uint8Array[] = [];
    const response = enc(responseText);
    let responseRead = false;
    const socket = {
        write: async (data: Uint8Array) => { writes.push(data.slice()); },
        read: async () => {
            if (responseRead) return null;
            responseRead = true;
            return response;
        },
        close: () => {},
    } as unknown as TcpSocket;
    const connection = await h1.client.connect(socket, {
        hostname: 'example.test', port: 80, secure: false,
    });
    return { socket, connection, writes };
}

Deno.test('http h1 client closes and drops pending input after Connection close', async () => {
    let closed = false;
    let writes = 0;
    const socket = {
        write: async (_data: Uint8Array) => {
            if (closed) throw new Error('socket closed');
            writes++;
        },
        read: async () => enc(
            'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'
            + 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
        ),
        close: () => { closed = true; },
    } as unknown as TcpSocket;
    const connection = await h1.client.connect(socket, { hostname: 'example.test', port: 80, secure: false });
    const request = { method: 'GET', url: '/', headers: [], body: null, httpVersion: '1.1' } as const;
    const response = await h1.client.request(connection, request);
    strictEqual(response.status, 200);
    strictEqual(closed, true);
    strictEqual(writes, 1);
    await rejects(h1.client.request(connection, request), /socket closed/);
    strictEqual(writes, 1);
});

Deno.test('http h1: request and response trailers stay separate from headers', async () => {
    const { connection, writes } = await fakeH1Client(
        'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'
        + '2\r\nok\r\n0\r\nX-Trailer: tail\r\n\r\n',
    );
    try {
        const request: RawRequest = {
            method: 'POST', url: '/', headers: [], body: null, httpVersion: '1.1',
            trailers: [['X-End', 'one'], ['X-End', 'two']],
        };
        await rejects(h1.client.request(connection, { ...request, headers: [['Content-Length', '0']] }), /Content-Length/);
        strictEqual(writes.length, 0);
        const response = await h1.client.request(connection, request);
        ok(dec(writes[0]!).includes('transfer-encoding: chunked\r\n'));
        strictEqual(dec(writes[1]!), '0\r\nX-End: one\r\nX-End: two\r\n\r\n');
        deepStrictEqual(response.headers, [['transfer-encoding', 'chunked']]);
        deepStrictEqual(response.trailers, [['x-trailer', 'tail']]);
    } finally {
        connection.close();
    }
});

function fakeH1Server(requestText: string, write?: (bytes: Uint8Array) => Promise<void>) {
    const writes: Uint8Array[] = [];
    const state = {
        closes: 0,
        readable: null as ((bytes: Uint8Array | null) => void) | null,
        error: null as ((fault: Error) => void) | null,
        readableReady: Promise.withResolvers<void>(),
    };
    let request: Uint8Array | null = enc(requestText);
    const socket = {
        read: async () => {
            const bytes = request;
            request = null;
            return bytes;
        },
        write: async (bytes: Uint8Array) => {
            await write?.(bytes);
            writes.push(bytes.slice());
        },
        onReadable: (callback: (bytes: Uint8Array | null) => void, onError: (fault: Error) => void) => {
            state.readable = callback;
            state.error = onError;
            state.readableReady.resolve();
        },
        stopReading: () => { state.readable = null; state.error = null; },
        close: () => { state.closes++; },
        destroy: () => { state.closes++; },
    } as unknown as TcpSocket;
    return { connection: new H1ServerConnection(socket, false), writes, state };
}

Deno.test('http h1: timeout observer can take ownership without changing default close behavior', async () => {
    const { connection, state } = fakeH1Server('');
    const seen: string[] = [];
    connection.setTimeoutObserver(async kind => {
        seen.push(kind);
        return true;
    });
    await connection.timeoutRequest('headers');
    strictEqual(seen.join(','), 'headers');
    strictEqual(state.closes, 0);
    await connection.timeoutRequest('request');
    strictEqual(seen.join(','), 'headers,request');
    strictEqual(state.closes, 0);
    const fallback = fakeH1Server('');
    await fallback.connection.timeoutRequest('request');
    strictEqual(fallback.state.closes, 1);
    ok(dec(concat(fallback.writes)).startsWith('HTTP/1.1 408 Request Timeout'));
    connection.close();
});

Deno.test('http h1: terminal close listeners run when close observers throw', () => {
    for (const failure of [new Error('close observer failed'), undefined]) {
        const { connection } = fakeH1Server('');
        const terminalError = new Error('terminal close observer failed');
        let terminalCloses = 0;
        connection.on({ onClose() { throw failure; } });
        connection.onTerminalClose(() => { throw terminalError; });
        connection.onTerminalClose(() => { terminalCloses++; });
        throws(() => connection.close(), error => error === failure);
        strictEqual(terminalCloses, 1);
        strictEqual(connection.isClosed(), true);
    }
});

Deno.test('http h1: async timeout decisions preserve arriving bytes without blocking EOF', async () => {
    for (const disconnected of [false, true]) {
        const { connection, writes, state } = fakeH1Server(
            'POST /late HTTP/1.1\r\nHost: local\r\nContent-Length: 5\r\n\r\nab',
        );
        const decision = Promise.withResolvers<boolean>();
        connection.setTimeoutObserver(() => decision.promise);
        const received: Array<[string, string]> = [];
        const handle = async (request: RawRequest) => {
            let body = '';
            while (request.body) {
                const bytes = await request.body();
                if (bytes === null) break;
                body += dec(bytes);
            }
            received.push([request.url, body]);
            await connection.currentResponse.endResponse(request.url + body);
        };
        const handling = connection.handleRequest(handle);
        const deadline = connection.timeoutRequest('headers');
        let decided = false;
        void deadline.then(() => { decided = true; });
        try {
            await withTimeout(state.readableReady.promise, 1000, 'async timeout reader');
            ok(state.readable);
            state.readable(enc('cdeGET /next HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n'));
            if (disconnected) {
                ok(state.readable);
                state.readable(null);
                strictEqual(await withTimeout(handling, 1000, 'EOF during timeout decision'), false);
                strictEqual(state.closes, 1);
                strictEqual(decided, false);
                deepStrictEqual(received, []);
                strictEqual(writes.length, 0);
            } else {
                decision.resolve(true);
                await deadline;
                strictEqual(await withTimeout(handling), true);
                strictEqual(await withTimeout(connection.handleRequest(handle)), false);
                deepStrictEqual(received, [['/late', 'abcde'], ['/next', '']]);
                const wire = dec(concat(writes));
                strictEqual(wire.split('HTTP/1.1 200 OK\r\n').length - 1, 2, wire);
            }
        } finally {
            decision.resolve(true);
            connection.close();
            await deadline;
            await handling;
        }
    }

    const { connection } = fakeH1Server('');
    const decision = Promise.withResolvers<boolean>();
    connection.setTimeoutObserver(() => decision.promise);
    const handling = connection.handleRequest(() => { throw new Error('EOF dispatched a request'); });
    const deadline = connection.timeoutRequest('headers');
    try {
        strictEqual(await withTimeout(handling, 1000, 'EOF before timeout decision'), false);
    } finally {
        decision.resolve(true);
        connection.close();
        await deadline;
        await handling;
    }
});

Deno.test('http h1: server responses and streams retain their own keep-alive exchange', async () => {
    const { connection, writes, state } = fakeH1Server(
        'GET /first HTTP/1.1\r\nHost: local\r\n\r\nGET /second HTTP/1.1\r\nHost: local\r\n\r\nGET /empty HTTP/1.1\r\nHost: local\r\n\r\n',
    );
    const connectionOwner: ProtocolConnection = connection;
    let firstResponse: H1ServerResponse | undefined;
    let firstStream: ProtocolStream | undefined;
    let terminalCloses = 0;
    connection.onTerminalClose(() => { terminalCloses++; });
    try {
        strictEqual(await connection.handleRequest(async () => {
            firstResponse = connection.currentResponse;
            firstStream = connection.createStream();
            await firstResponse.writeHead(200, 'OK', [['content-length', '5']]);
            await firstResponse.writeData('first');
            await firstResponse.release();
            await firstResponse.endResponse('late');
            firstResponse.close();
            strictEqual(state.closes, 0, 'release must detach before the handler returns');
            strictEqual(terminalCloses, 0, 'response release is not a terminal connection event');
        }), true);
        strictEqual(await connection.handleRequest(async () => {
            const response = connection.currentResponse;
            ok(firstResponse);
            ok(firstStream);
            ok(firstResponse !== response);
            const count = writes.length;
            await rejects(firstResponse.writeHead(500, 'Late', []), /Response already ended/);
            await rejects(firstResponse.writeData('late'), /Response already ended/);
            await firstResponse.endResponse('late');
            firstResponse.close();
            await rejects(firstStream.writeData(enc('late')), /Response already ended/);
            await firstStream.end(enc('late'));
            firstStream.abort();
            firstStream.close();
            const firstRequest = await firstStream.readMessage();
            ok('method' in firstRequest);
            strictEqual(firstRequest.url, '/first');
            strictEqual(writes.length, count);
            strictEqual(state.closes, 0);
            await response.endResponse('second');
        }), true);
        strictEqual(await connection.handleRequest(async () => {
            await connection.currentResponse.endResponse();
        }), true);
        const wire = dec(concat(writes));
        strictEqual(wire.match(/HTTP\/1.1 200 OK/g)?.length, 3);
        ok(wire.includes('\r\n\r\nfirstHTTP/1.1 200 OK'), 'first response body must precede the next response');
        ok(wire.includes('transfer-encoding: chunked\r\n'));
        ok(wire.includes('\r\n\r\n6\r\nsecond\r\n0\r\n\r\nHTTP/1.1'));
        ok(wire.includes('content-length: 0\r\n'));
        ok(wire.endsWith('\r\n\r\n'));
        ok(!wire.includes('late'));
        ok(firstResponse);
        firstResponse.close();
        strictEqual(state.closes, 0, 'an old response cannot close the idle keep-alive transport');
        connectionOwner.close();
        strictEqual(state.closes, 1, 'the connection owner must still close the idle transport');
        strictEqual(terminalCloses, 1);
        connectionOwner.close();
        strictEqual(state.closes, 1);
    } finally {
        connection.close();
    }
    strictEqual(terminalCloses, 1);
});

Deno.test('http h1: a queued close response stops pipelined dispatch immediately', async () => {
    const { connection, writes } = fakeH1Server(
        'GET /close HTTP/1.1\r\nHost: local\r\n\r\nGET /must-not-run HTTP/1.1\r\nHost: local\r\n\r\n',
    );
    connection.pipelining = true;
    const paths: string[] = [];
    try {
        strictEqual(await connection.handleRequest(request => {
            paths.push(request.url);
            connection.currentResponse.headers.push(['connection', 'close']);
            void connection.currentResponse.endResponse('done');
        }), false);
        deepStrictEqual(paths, ['/close']);
        ok(dec(concat(writes)).includes('Connection: close\r\n'));
    } finally {
        connection.close();
    }
});

Deno.test('http h1: response end joins pending writes before releasing the exchange', async () => {
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { connection, writes } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n', async bytes => {
        if (dec(bytes) === '2\r\nab\r\n') {
            blocked.resolve();
            await release.promise;
        }
    });
    let response: H1ServerResponse | undefined;
    let ending: Promise<void> | undefined;
    let handled = false;
    const handling = connection.handleRequest(() => {
        response = connection.currentResponse;
        ending = response.endResponse('ab');
    }).then(keepAlive => { handled = true; return keepAlive; });
    try {
        await blocked.promise;
        ok(response);
        connection.beginDrain();
        const duplicate = response.endResponse('ignored');
        await rejects(response.writeData('late'), /Response already ended/);
        strictEqual(handled, false, 'a queued response must retain its exchange until the write finishes');
        ok(!dec(concat(writes)).includes('0\r\n\r\n'));
        release.resolve();
        await Promise.all([ending, duplicate]);
        strictEqual(await handling, false, 'graceful drain must wait for the response without keeping the connection alive');
        const wire = dec(concat(writes));
        strictEqual(wire.match(/HTTP\/1.1 200 OK/g)?.length, 1);
        ok(wire.endsWith('2\r\nab\r\n0\r\n\r\n'));
    } finally {
        release.resolve();
        connection.close();
        await handling;
    }
});

Deno.test('http h1: response release finishes framing and rejects short content lengths', async () => {
    const { connection, writes } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n');
    strictEqual(await connection.handleRequest(async () => {
        const response = connection.currentResponse;
        await response.writeData('partial');
    }), true);
    const wire = dec(concat(writes));
    ok(wire.endsWith('7\r\npartial\r\n0\r\n\r\n'), 'release must terminate chunked framing');
    connection.close();

    const short = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n');
    await rejects(short.connection.handleRequest(async () => {
        const response = short.connection.currentResponse;
        await response.writeHead(200, 'OK', [['content-length', '3']]);
        await response.writeData('x');
    }), /response body does not match Content-Length/);
    strictEqual(dec(concat(short.writes)).match(/HTTP\/1\.1 200 OK/g)?.length, 1);
    short.connection.close();
});

Deno.test('http h1: response release reports queued transport and framing failures', async () => {
    const fault = Object.assign(new Error('queued write failed'), { code: 'EPIPE' });
    for (const failureType of ['transport', 'framing', 'unawaited-framing'] as const) {
        const { connection, writes } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n', async () => {
            if (failureType === 'transport') throw fault;
        });
        let response: H1ServerResponse | undefined;
        let ending: Promise<void> | undefined;
        let writeError: unknown;
        try {
            await rejects(connection.handleRequest(async () => {
                response = connection.currentResponse;
                if (failureType === 'unawaited-framing') {
                    void response.writeHead(200, 'OK', [['content-length', 'invalid']])
                        .catch(error => { writeError = error; });
                    return;
                }
                if (failureType === 'framing') await response.writeHead(200, 'OK', [['content-length', '2']]);
                ending = response.endResponse('x');
                ending.catch(error => { writeError = error; });
            }), error => {
                strictEqual(error, writeError, 'release must preserve the queued operation error');
                if (failureType === 'transport') strictEqual(error, fault);
                else if (failureType === 'unawaited-framing') ok(error instanceof Error && /invalid Content-Length/.test(error.message));
                else ok(error instanceof Error && /does not match Content-Length/.test(error.message));
                return true;
            });
            ok(response);
            await rejects(response.writeData('late'), error => error === writeError);
            strictEqual(writes.length, failureType === 'framing' ? 2 : 0);
        } finally {
            connection.close();
            await ending?.catch(() => {});
        }
    }
});

Deno.test('http h1: queued heads permit informational responses only before the final head', async () => {
    const blocked = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const { connection, writes } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n', async bytes => {
        if (dec(bytes).startsWith('HTTP/1.1 200')) {
            blocked.resolve();
            await unblock.promise;
        }
    });
    const handling = connection.handleRequest(async () => {
        const response = connection.currentResponse;
        await response.writeHead(103, 'Early Hints', [['link', '</style.css>; rel=preload']]);
        strictEqual(response.headersSent, false);
        const head = response.writeHead(200, 'OK', [['content-length', '2']]);
        const duplicate = rejects(response.writeHead(201, 'Duplicate', []), /Headers already sent/);
        const lateHints = rejects(response.writeHead(103, 'Late Hints', []), /Headers already sent/);
        await head;
        strictEqual(response.headersSent, true);
        await Promise.all([duplicate, lateHints]);
        await response.endResponse('ok');
    });
    handling.catch(() => {});
    try {
        await blocked.promise;
        strictEqual(connection.currentResponse.headersSent, false);
        unblock.resolve();
        strictEqual(await handling, true, 'rejected duplicate heads must not poison the valid response');
        const wire = dec(concat(writes));
        strictEqual(wire.match(/HTTP\/1.1 /g)?.length, 2);
        ok(wire.endsWith('\r\n\r\nok'));
    } finally {
        unblock.resolve();
        connection.close();
        await handling.catch(() => {});
    }
});

Deno.test('http h1: implicit informational and switching responses fail before writing', async () => {
    for (const status of [101, 103]) {
        for (const operation of ['write', 'end'] as const) {
            const { connection, writes } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n', async () => {});
            await rejects(connection.handleRequest(async () => {
                const response = connection.currentResponse;
                response.status = status;
                if (operation === 'write') await response.writeData('body');
                else await response.endResponse();
            }), /Informational and switching responses must be sent with writeHead/);
            strictEqual(writes.length, 0, `${operation} must not implicitly send status ${status}`);
            connection.close();
        }
    }
});

for (const code of ['ECONNRESET', 'EPIPE']) {
    Deno.test(`http h1: an unfinished response preserves its terminal ${code}`, async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const fault = Object.assign(new Error('peer gone'), { code });
        const { connection, state } = fakeH1Server('GET / HTTP/1.1\r\nHost: local\r\n\r\n');
        let response: H1ServerResponse | undefined;
        const handling = connection.handleRequest(async () => {
            response = connection.currentResponse;
            entered.resolve();
            await release.promise;
        });
        try {
            await entered.promise;
            ok(state.error);
            state.error(fault);
            strictEqual(await handling, false);
            ok(response);
            await rejects(response.writeData('late'), error => error === fault);
            await rejects(response.endResponse(), error => error === fault);
            response.close();
            strictEqual(state.closes, 1);
        } finally {
            release.resolve();
            connection.close();
            await handling;
        }
    });
}

Deno.test('http h1: connection owner force close releases a reused exchange with a blocked response write', async () => {
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blockWrites = false;
    const { connection, state, writes } = fakeH1Server(
        'GET /first HTTP/1.1\r\nHost: local\r\n\r\nGET /second HTTP/1.1\r\nHost: local\r\n\r\n',
        async () => {
            if (!blockWrites) return;
            blocked.resolve();
            await release.promise;
        },
    );
    const connectionOwner: ProtocolConnection = connection;
    let firstResponse: H1ServerResponse | undefined;
    strictEqual(await connection.handleRequest(async () => {
        firstResponse = connection.currentResponse;
        await firstResponse.endResponse();
    }), true);
    const completedWrites = writes.length;
    blockWrites = true;
    let response: H1ServerResponse | undefined;
    let ending: Promise<void> | undefined;
    const handling = connection.handleRequest(() => {
        response = connection.currentResponse;
        ending = response.endResponse('blocked');
    });
    try {
        await blocked.promise;
        ok(firstResponse);
        firstResponse.close();
        strictEqual(state.closes, 0, 'the first response cannot close the active second exchange');
        connectionOwner.close();
        strictEqual(await handling, false, 'terminal close must not wait for the blocked writer');
        strictEqual(state.closes, 1);
        release.resolve();
        ok(ending);
        await rejects(ending);
        strictEqual(writes.length, completedWrites + 1, 'a released response must not enqueue body bytes after its blocked header');
        ok(response);
        response.close();
        strictEqual(state.closes, 1);
    } finally {
        release.resolve();
        connection.close();
        await ending?.catch(() => {});
        await handling;
    }
});

Deno.test('http h1: response drain policy and upgrade handoff keep transport ownership', async () => {
    const { connection, writes, state } = fakeH1Server(
        'GET / HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\nleftover',
    );
    let response: H1ServerResponse | undefined;
    try {
        strictEqual(await connection.handleRequest(async () => {
            response = connection.currentResponse;
            await response.writeHead(101, 'Switching Protocols', [['connection', 'Upgrade'], ['upgrade', 'echo']]);
            response.markUpgraded();
            await response.endResponse();
            response.close();
            await rejects(response.writeData('late'), /Response already ended/);
        }), false);
        strictEqual(state.closes, 0);
        strictEqual(dec(connection.takeUpgradeLeftover()!), 'leftover');
        connection.beginDrain();
        strictEqual(state.closes, 0, 'a graceful drain must exclude the upgraded transport');
        ok(dec(concat(writes)).includes('connection: Upgrade\r\n'));
    } finally {
        connection.close();
    }
});

Deno.test('http h1: pipelined upgrade waits for the last response byte and keeps read-ahead', async () => {
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { connection, writes, state } = fakeH1Server(
        'GET /slow HTTP/1.1\r\nHost: local\r\n\r\n' +
        'GET /echo HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\nhead',
        async bytes => {
            if (dec(bytes) === '0\r\n\r\n') {
                blocked.resolve();
                await release.promise;
            }
        },
    );
    connection.pipelining = true;
    try {
        strictEqual(await withTimeout(connection.handleRequest(() => connection.currentResponse.endResponse('slow'))), true);
        const upgrading = connection.handleRequest(() => connection.currentResponse.markUpgraded());
        await withTimeout(blocked.promise);
        strictEqual(connection.isUpgraded, false);
        ok(state.readable);
        state.readable(enc('more'));
        release.resolve();
        strictEqual(await withTimeout(upgrading), false);
        ok(dec(concat(writes)).endsWith('4\r\nslow\r\n0\r\n\r\n'));
        strictEqual(connection.isUpgraded, true);
        strictEqual(dec(connection.takeUpgradeLeftover()!), 'headmore');
        strictEqual(state.readable, null);
    } finally {
        release.resolve();
        connection.close();
    }
});

Deno.test('http h1: EOF cancels pipelined upgrades and parse failures behind stalled output', async () => {
    for (const suffix of [
        'CONNECT local:443 HTTP/1.1\r\nHost: local:443\r\n\r\n',
        'GET /bad HTTP/1.1\r\nHost: local\r\nContent-Length: nope\r\n\r\n',
        'GET /large HTTP/1.1\r\nHost: local\r\nX-Large: ' + 'a'.repeat(16384) + '\r\n\r\n',
    ]) {
        const stalled = Promise.withResolvers<void>();
        const { connection, state, writes } = fakeH1Server(
            'GET /slow HTTP/1.1\r\nHost: local\r\n\r\n' + suffix,
        );
        connection.pipelining = true;
        let dispatched = false;
        let following: Promise<boolean> | undefined;
        try {
            strictEqual(await withTimeout(connection.handleRequest(() => stalled.promise)), true);
            following = connection.handleRequest(() => {
                dispatched = true;
                connection.currentResponse.markUpgraded();
            });
            void following.catch(() => {});
            await withTimeout(state.readableReady.promise, 1000, 'pipelined rejection reader');
            strictEqual(connection.isUpgraded, false);
            ok(state.readable);
            state.readable(null);
            strictEqual(await withTimeout(following, 1000, 'pipelined cancellation'), false);
            strictEqual(dispatched, false);
            strictEqual(connection.isUpgraded, false);
            strictEqual(state.closes, 1);
            strictEqual(writes.length, 0);
        } finally {
            stalled.resolve();
            connection.close();
            await following?.catch(() => {});
        }
    }
});

Deno.test('http h1: client request drains StreamPoll with chunked framing', async () => {
    const { connection, writes } = await fakeH1Client();
    const chunks: Array<Uint8Array | null> = [enc('ab'), enc('cd'), null];
    const req: RawRequest = {
        method: 'POST', url: '/upload', headers: [['host', 'example.test']],
        httpVersion: '1.1', body: async () => chunks.shift() ?? null,
    };

    const response = await h1.client.request(connection, req);
    strictEqual(response.status, 200);
    const wire = dec(concat(writes));
    ok(wire.includes('transfer-encoding: chunked\r\n'));
    ok(wire.endsWith('2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n'));
});

Deno.test('http h1: request framing accepts only one unambiguous chunked coding', async () => {
    const cases: Array<{ headers: [string, string][]; accepted: boolean }> = [
        { headers: [['Transfer-Encoding', 'chunked']], accepted: true },
        { headers: [['tRaNsFeR-eNcOdInG', '  ChUnKeD  ']], accepted: true },
        ...['gzip, chunked', 'chunked, gzip', 'chunked, chunked', '', ',chunked', 'chunked,']
            .map(value => ({ headers: [['Transfer-Encoding', value] as [string, string]], accepted: false })),
        { headers: [['Transfer-Encoding', 'chunked'], ['Transfer-Encoding', 'chunked']], accepted: false },
        { headers: [['Transfer-Encoding', 'chunked'], ['Content-Length', '0']], accepted: false },
    ];
    for (const { headers, accepted } of cases) {
        const client = await fakeH1Client();
        try {
            const response = h1.client.request(client.connection, {
                method: 'POST', url: '/upload', headers: [['host', 'example.test'], ...headers],
                httpVersion: '1.1', body: async () => null,
            });
            if (accepted) {
                strictEqual((await response).status, 200);
                ok(dec(concat(client.writes)).endsWith('0\r\n\r\n'));
            } else {
                await rejects(response, /Transfer-Encoding/);
                strictEqual(client.writes.length, 0);
            }
        } finally {
            client.connection.close();
        }

        const head = headers.map(([name, value]) => `${name}: ${value}\r\n`).join('');
        const server = fakeH1Server(`POST / HTTP/1.1\r\nHost: local\r\n${head}\r\n0\r\n\r\n`);
        let dispatched = false;
        try {
            const handling = server.connection.handleRequest(async () => { dispatched = true; });
            const keepAlive = await handling.catch(error => {
                if (accepted) throw new Error(`Accepted transfer coding failed: ${JSON.stringify(head)}`, { cause: error });
                ok(error instanceof Error && /^Parse error:/.test(error.message), head);
                return false;
            });
            strictEqual(keepAlive, accepted, head);
            strictEqual(dispatched, accepted, head);
            ok(dec(concat(server.writes)).startsWith(accepted ? 'HTTP/1.1 200 OK\r\n' : 'HTTP/1.1 400 Bad Request\r\n'), head);
        } finally {
            server.connection.close();
        }
    }
});

Deno.test('http h1: ProtocolStream sends request data and validates Content-Length', async () => {
    const { connection, writes } = await fakeH1Client();
    const stream = connection.createStream();
    const req: RawRequest = {
        method: 'POST', url: '/upload', headers: [
            ['host', 'example.test'], ['content-length', '4'],
        ], httpVersion: '1.1', body: async () => null,
    };

    await stream.writeHead(req);
    await stream.writeData(enc('ab'));
    await stream.end(enc('cd'));
    const response = await stream.readMessage();
    if ('method' in response) throw new Error('expected an HTTP response');
    strictEqual(response.status, 200);
    const wire = dec(concat(writes));
    ok(wire.endsWith('ab' + 'cd'));
    ok(!wire.includes('transfer-encoding: chunked\r\n'));
});

Deno.test('http h1: a null request body ends at the head', async () => {
    const { connection, writes } = await fakeH1Client();
    const stream = connection.createStream();
    await stream.writeHead({
        method: 'GET', url: '/', headers: [['host', 'example.test']],
        httpVersion: '1.1', body: null,
    });
    const response = await stream.readMessage();
    if ('method' in response) throw new Error('expected an HTTP response');
    strictEqual(response.status, 200);
    ok(!dec(concat(writes)).includes('transfer-encoding: chunked\r\n'));
});

Deno.test('http h1: bodyless responses skip decoding and preserve connection policy', async () => {
    const cases = [
        { method: 'HEAD', status: 200, framing: ['content-length', '42'], tail: '' },
        { method: 'head', status: 200, framing: ['content-length', '42'], tail: '' },
        { method: 'GET', status: 204, framing: ['content-length', '0'], tail: '' },
        { method: 'GET', status: 304, framing: ['content-length', '42'], tail: '' },
        { method: 'GET', status: 205, framing: ['transfer-encoding', 'chunked'], tail: '0\r\n\r\n' },
    ] as const;
    for (const { method, status, framing, tail } of cases) {
        const { socket, connection, writes } = await fakeH1Client(
            'HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\n'
            + `HTTP/1.1 ${status} Example\r\n${framing[0]}: ${framing[1]}\r\nContent-Encoding: gzip\r\n\r\n${tail}`
            + 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
        );
        let closed = false;
        socket.close = () => { closed = true; };
        try {
            const stream = connection.createStream();
            await stream.writeHead({
                method, url: '/metadata', headers: [['host', 'example.test']],
                httpVersion: '1.1', body: null,
            });
            const response = await stream.readMessage();
            if ('method' in response) throw new Error('expected an HTTP response');
            strictEqual(response.status, status);
            deepStrictEqual(response.headers, [framing, ['content-encoding', 'gzip']]);
            strictEqual(response.body?.byteLength, 0);

            const next = await h1.client.request(connection, {
                method: 'GET', url: '/next', headers: [['host', 'example.test']],
                httpVersion: '1.1', body: null,
            });
            strictEqual(next.status, 200);
            strictEqual(dec(next.body!), 'ok');
            strictEqual(closed, false, 'a bodyless response must preserve its keep-alive connection');
            strictEqual(writes.length, 2);
            ok(dec(writes[0]!).startsWith(`${method.toUpperCase()} /metadata HTTP/1.1\r\n`));
            ok(dec(writes[1]!).startsWith('GET /next HTTP/1.1\r\n'));
        } finally {
            connection.close();
        }
    }
    for (const [version, connection, reusable] of [
        ['1.1', '', true],
        ['1.1', 'keep-alive', true],
        ['1.1', 'close', false],
        ['1.0', '', false],
        ['1.0', 'keep-alive', true],
        ['1.0', 'keep-alive, close', false],
    ] as const) {
        const parser = new HttpResponseParser(true);
        const head = 'HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\n'
            + `HTTP/${version} 200 OK\r\nContent-Encoding: gzip\r\n`
            + (connection ? `Connection: ${connection}\r\n` : '') + '\r\n';
        const result = parser.feed(enc(head + 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
        strictEqual(result?.bytesConsumed, enc(head).byteLength);
        strictEqual(parser.isCompleted, true);
        strictEqual(parser.canReuse, reusable, `${version} ${connection}`);
        strictEqual(parser.getBodyChunks().length, 0);
    }
});

Deno.test('http h1: request builder emits defaults without overriding explicit headers', () => {
    const body = enc('hello');
    const builder = new HttpRequestBuilder({
        method: 'post',
        path: '/submit',
        host: 'example.test',
        headers: [['accept', 'application/json'], ['connection', 'close']],
        body,
    });

    const text = dec(builder.build());
    ok(text.startsWith('POST /submit HTTP/1.1\r\n'));
    ok(text.includes('host: example.test\r\n'));
    ok(text.includes('content-length: 5\r\n'));
    ok(text.includes('accept: application/json\r\n'));
    ok(!text.includes('accept: text/html'));
    ok(text.includes('connection: close\r\n'));
    ok(text.endsWith('\r\n\r\nhello'));
});

Deno.test('http h1: request builder treats header names case-insensitively', () => {
    const builder = new HttpRequestBuilder({
        method: 'POST',
        path: '/submit',
        host: 'example.test',
        headers: [['Host', 'override.test'], ['Content-Length', '5'], ['Connection', 'close']],
        body: enc('hello'),
    });

    const text = dec(builder.build());
    strictEqual((text.match(/^host:/gim) ?? []).length, 1);
    strictEqual((text.match(/^content-length:/gim) ?? []).length, 1);
    strictEqual((text.match(/^connection:/gim) ?? []).length, 1);
    ok(text.includes('Host: override.test\r\n'));
    ok(text.endsWith('\r\n\r\nhello'));
});

Deno.test('http h1: request builder preserves empty header values', () => {
    const builder = new HttpRequestBuilder({
        method: 'GET',
        path: '/',
        host: 'example.test',
        headers: [['x-empty', '']],
    });

    const text = dec(builder.build());
    ok(text.includes('x-empty: \r\n'));
});

Deno.test('http h1: request builder supports full URL request-target and HTTP/1.0 close', () => {
    const builder = new HttpRequestBuilder({
        method: 'GET',
        host: 'proxy.test',
        useFullUrl: 'http://proxy.test/resource?q=1',
        httpVersion: '1.0',
    });

    const text = dec(builder.build());
    ok(text.startsWith('GET http://proxy.test/resource?q=1 HTTP/1.0\r\n'));
    ok(text.includes('host: proxy.test\r\n'));
    ok(text.includes('connection: close\r\n'));
});

Deno.test('http h1: response parser handles incremental headers and body', () => {
    const parser = new HttpResponseParser();
    const data: Uint8Array[] = [];
    let complete = false;
    let seenStatus = 0;
    let seenHeaders: Array<[string, string]> = [];

    parser.onHeadersComplete = (status, headers) => {
        seenStatus = status;
        seenHeaders = headers;
    };
    parser.onData = (chunk) => data.push(chunk);
    parser.onComplete = () => { complete = true; };

    parser.feed(enc('HTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhe'));
    strictEqual(parser.isHeadersComplete, true);
    strictEqual(seenStatus, 201);
    deepStrictEqual(seenHeaders, [['content-type', 'text/plain'], ['content-length', '5']]);
    parser.feed(enc('llo'));

    strictEqual(complete, true);
    strictEqual(parser.isCompleted, true);
    strictEqual(parser.getStatusCode(), 201);
    strictEqual(parser.getStatusText(), 'Created');
    strictEqual(parser.getHttpVersion(), '1.1');
    strictEqual(dec(concat(data)), 'hello');
});

Deno.test('http h1: response parser joins callback fragments across feed boundaries', () => {
    const parser = new HttpResponseParser();
    parser.feed(enc('HTTP/1.1 200 O'));
    parser.feed(enc('K\r\nContent-Len'));
    parser.feed(enc('gth: 3\r\nX-Test: a'));
    parser.feed(enc('bc\r\n\r\nxyz'));

    strictEqual(parser.getStatusText(), 'OK');
    deepStrictEqual(parser.getHeaders(), [
        ['content-length', '3'],
        ['x-test', 'abc'],
    ]);
    strictEqual(dec(concat(parser.getBodyChunks())), 'xyz');
});

Deno.test('http h1: response parser buffers body when no data callback is set', () => {
    const parser = new HttpResponseParser();
    parser.feed(enc('HTTP/1.0 204 No Content\r\nContent-Length: 0\r\n\r\n'));
    strictEqual(parser.isCompleted, true);
    strictEqual(parser.isHttp10, true);
    strictEqual(parser.getStatusCode(), 204);
    deepStrictEqual(parser.getBodyChunks(), []);

    parser.reset();
    parser.feed(enc('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nbody'));
    const chunks = parser.getBodyChunks();
    strictEqual(dec(concat(chunks)), 'body');
    deepStrictEqual(parser.getBodyChunks(), []);
});

Deno.test('http h1: parse errors call onError instead of throwing when installed', () => {
    const parser = new HttpResponseParser();
    let error: Error | null = null;
    parser.onError = (err) => { error = err; };
    parser.feed(enc('not a response\r\n\r\n'));
    ok(error);
    ok(error.message.includes('HTTP parse error'));

    const throwingParser = new HttpResponseParser();
    throws(() => throwingParser.feed(enc('not a response\r\n\r\n')), /HTTP parse error/);
});

Deno.test('http h1: response parser skips informational responses and preserves final body', () => {
    const parser = new HttpResponseParser();
    const statuses: number[] = [];
    const body: Uint8Array[] = [];
    parser.onHeadersComplete = (status) => statuses.push(status);
    parser.onData = (chunk) => body.push(chunk);
    parser.feed(enc('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello'));
    deepStrictEqual(statuses, [200]);
    strictEqual(dec(concat(body)), 'hello');
    strictEqual(parser.getStatusCode(), 200);
});

Deno.test('http h1: response parser handles informational response split across reads', () => {
    const parser = new HttpResponseParser();
    const statuses: number[] = [];
    const body: Uint8Array[] = [];
    parser.onHeadersComplete = (status) => statuses.push(status);
    parser.onData = (chunk) => body.push(chunk);
    parser.feed(enc('HTTP/1.1 100 Continue\r\n\r\n'));
    parser.feed(enc('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
    deepStrictEqual(statuses, [200]);
    strictEqual(dec(concat(body)), 'ok');
    strictEqual(parser.isCompleted, true);
});

const codecs = [
    ...(import.meta.use('zstd') ? ['zstd'] : []),
    ...(import.meta.use('brotli') ? ['br'] : []),
    'gzip', 'deflate',
];

for (const { version, client } of [h1, h2]) {
    const isH2 = version === HttpVersion.HTTP2;
    const httpVersion = isH2 ? '2.0' : '1.1';
    Deno.test({
        name: `http ${httpVersion}: server compression is opt-in and negotiated per response on one connection`,
        ignore: isH2 && !h2Available(),
        timeout: 15000,
    }, async () => {
        const hostname = '127.0.0.1';
        const payload = 'streamed response ✓'.repeat(256);
        const length = String(enc(payload).byteLength);
        for (const compression of [undefined, true]) {
            const server = new Server(async (request, response) => {
                await response.writeHead(200, 'OK', [
                    ['Content-Type', 'text/plain'], ['Content-Length', length], ['Vary', 'Origin'],
                    ['Cache-Control', request.url === '/fixed' ? 'public, no-transform' : 'public'],
                    ['Keep-Alive', 'timeout=2'],
                ]);
                await response.write(payload.slice(0, 512));
                await response.end(payload.slice(512));
            }, { hostname, port: 0, protocols: [version], compression });
            const tcp = new streams.TCP();
            let connection: ProtocolConnection | undefined;
            try {
                server.listen();
                await server.acceptLoop();
                const port = server.config.port;
                await tcp.connect({ ip: hostname, port });
                connection = await client.connect(new TcpSocket(tcp), { hostname, port, secure: false });
                const check = async (accept: string, coding: string | null, url = '/') => {
                    const response = await withTimeout(client.request(connection!, {
                        method: 'GET', httpVersion, url, body: null,
                        headers: [['host', hostname], ['accept-encoding', accept]],
                    }), 3000, accept);
                    const headers = new Headers(response.headers);
                    strictEqual(response.status, 200);
                    strictEqual(headers.get('content-encoding'), coding, accept);
                    strictEqual(headers.get('content-length'), coding ? null : length);
                    strictEqual(headers.get('transfer-encoding'), coding && !isH2 ? 'chunked' : null);
                    strictEqual(headers.get('keep-alive'), isH2 ? null : 'timeout=2');
                    strictEqual(headers.get('vary'), compression && url !== '/fixed' ? 'Origin, Accept-Encoding' : 'Origin');
                    const body = coding && isH2 ? createDecompressor(coding)!(response.body!) : response.body!;
                    strictEqual(dec(body), payload, accept);
                };
                if (!compression) {
                    await check('gzip', null);
                    continue;
                }
                await check('zstd, br, gzip;q=0.8, deflate;q=0.2', codecs[0]);
                await check('gzip', null, '/fixed');
                await check('identity, gzip;q=0.3', null);
                await check('gzip;q=0.3', null);
                await check('gzip;q=0.3, identity;q=0', 'gzip');
                await check('gzip;q=0, identity;q=0', null);
                for (const coding of codecs) await check(coding, coding);
            } finally {
                if (connection) connection.destroy();
                else tcp.close();
                await server.shutdown();
            }
        }
    });
}

for (const { version, client } of [h1, h2]) {
    const isH2 = version === HttpVersion.HTTP2;
    const httpVersion = isH2 ? '2.0' : '1.1';
    Deno.test({
        name: `http ${httpVersion}: implicit response writes negotiate and decode compression`,
        ignore: isH2 && !h2Available(),
        timeout: 15000,
    }, async () => {
        const hostname = '127.0.0.1';
        const payload = 'implicit response compression ✓'.repeat(96);
        const server = new Server(async (request, response) => {
            response.headers.push(['content-type', 'text/plain']);
            await response.write(payload.slice(0, 512));
            await response.end(payload.slice(512));
        }, { hostname, port: 0, protocols: [version], compression: true });
        const tcp = new streams.TCP();
        let connection: ProtocolConnection | undefined;
        try {
            server.listen();
            await server.acceptLoop();
            const port = server.config.port;
            await tcp.connect({ ip: hostname, port });
            connection = await client.connect(new TcpSocket(tcp), { hostname, port, secure: false });
            const response = await client.request(connection, {
                method: 'GET', httpVersion, url: '/', body: null,
                headers: [['host', hostname], ['accept-encoding', 'gzip']],
            });
            const headers = new Headers(response.headers);
            strictEqual(headers.get('content-encoding'), 'gzip');
            strictEqual(headers.get('transfer-encoding'), isH2 ? null : 'chunked');
            strictEqual(headers.get('content-length'), null);
            strictEqual(headers.get('vary'), 'Accept-Encoding');
            strictEqual(dec(isH2 ? createDecompressor('gzip')!(response.body!) : response.body!), payload);

            for (const coding of codecs) {
                const head = await withTimeout(client.request(connection, {
                    method: 'HEAD', httpVersion, url: '/', body: null,
                    headers: [['host', hostname], ['accept-encoding', coding]],
                }), 3000, `${coding} HEAD`);
                const headHeaders = new Headers(head.headers);
                strictEqual(head.status, 200);
                strictEqual(headHeaders.get('content-encoding'), coding);
                strictEqual(headHeaders.get('content-length'), null);
                strictEqual(headHeaders.get('transfer-encoding'), null);
                strictEqual(headHeaders.get('vary'), 'Accept-Encoding');
                strictEqual(head.body?.byteLength ?? 0, 0);

                const next = await withTimeout(client.request(connection, {
                    method: 'GET', httpVersion, url: '/', body: null,
                    headers: [['host', hostname]],
                }), 3000, `GET after ${coding} HEAD`);
                strictEqual(new Headers(next.headers).get('content-encoding'), null);
                strictEqual(dec(next.body!), payload);
            }
        } finally {
            if (connection) connection.destroy();
            else tcp.close();
            await server.shutdown();
        }
    });

    Deno.test({
        name: `http ${httpVersion}: response head ownership survives informational, prepared and implicit output`,
        ignore: isH2 && !h2Available(),
        timeout: 15000,
    }, async () => {
        const hostname = '127.0.0.1';
        const server = new Server(async (request, response) => {
            switch (request.url) {
                case '/hints':
                    await response.writeHead(103, 'Early Hints', [['link', '</hint>; rel=preload']]);
                    response.status = 202;
                    response.statusText = 'Accepted Metadata';
                    response.headers.push(['x-head', 'hints']);
                    await response.end('hints');
                    return;
                case '/prepared': {
                    response.status = 500;
                    response.headers.push(['x-head', 'ignored']);
                    const head = response.prepareHead(203, 'Prepared Metadata', [
                        ['x-head', 'prepared'], ['content-length', '8'],
                    ], { hasBody: true });
                    await Promise.all([head.send(), response.end('prepared')]);
                    return;
                }
                case '/explicit': {
                    response.status = 500;
                    response.headers.push(['x-head', 'ignored']);
                    await Promise.all([
                        response.writeHead(206, 'Explicit Metadata', [['x-head', 'explicit'], ['content-length', '8']]),
                        response.end('explicit'),
                    ]);
                    return;
                }
                case '/return':
                    response.status = 202;
                    response.statusText = 'Returned Metadata';
                    response.headers.push(['x-head', 'return']);
                    return;
                case '/bodyless':
                    response.status = 204;
                    response.statusText = 'Bodyless Metadata';
                    response.headers.push(['x-head', 'bodyless']);
                    return;
                case '/not-modified':
                    await response.writeHead(304, 'Not Modified', [
                        ['x-head', 'not-modified'], ['Content-Encoding', 'gzip'], ['Content-Length', '42'],
                        ['Vary', 'Accept-Encoding'], ['ETag', '"cached-gzip"'],
                    ]);
                    await response.write('discarded');
                    await response.end('discarded');
                    return;
                case '/snapshot-write': {
                    response.status = 201;
                    response.headers.push(['x-head', 'snapshot-write']);
                    const writing = response.write('snap');
                    response.status = 500;
                    response.headers[0]![1] = 'changed';
                    const ending = response.end('shot');
                    await rejects(response.writeHead(500, 'Late', []), /Headers already sent|Response already ended/);
                    await Promise.all([writing, ending]);
                    return;
                }
                case '/snapshot-end': {
                    response.status = 202;
                    response.headers.push(['x-head', 'snapshot-end']);
                    const ending = response.end('finished');
                    response.status = 500;
                    response.headers[0]![1] = 'changed';
                    if (!isH2) throws(() => response.upgrade(), /Response already ended/);
                    await rejects(response.write('late'), /Response already ended/);
                    await ending;
                    return;
                }
                default:
                    response.status = 201;
                    response.statusText = 'Streamed Metadata';
                    response.headers.push(['x-head', 'streamed']);
                    await response.write('stream');
                    await response.end('ed');
            }
        }, { hostname, port: 0, protocols: [version] });
        const tcp = new streams.TCP();
        let connection: ProtocolConnection | undefined;
        try {
            server.listen();
            await server.acceptLoop();
            const port = server.config.port;
            await tcp.connect({ ip: hostname, port });
            connection = await client.connect(new TcpSocket(tcp), { hostname, port, secure: false });
            for (const [url, status, head, body] of [
                ['/hints', 202, 'hints', 'hints'],
                ['/prepared', 203, 'prepared', 'prepared'],
                ['/explicit', 206, 'explicit', 'explicit'],
                ['/return', 202, 'return', ''],
                ['/bodyless', 204, 'bodyless', ''],
                ['/snapshot-write', 201, 'snapshot-write', 'snapshot'],
                ['/snapshot-end', 202, 'snapshot-end', 'finished'],
                ['/not-modified', 304, 'not-modified', ''],
                ['/sentinel', 201, 'streamed', 'streamed'],
            ] as const) {
                const response = await withTimeout(client.request(connection, {
                    method: 'GET', httpVersion, url, body: null, headers: [['host', hostname]],
                }), 3000, url);
                strictEqual(response.status, status, url);
                const headers = new Headers(response.headers);
                strictEqual(headers.get('x-head'), head, url);
                strictEqual(headers.get('link'), null, url);
                strictEqual(response.body ? dec(response.body) : '', body, url);
                if (url === '/not-modified') {
                    strictEqual(headers.get('content-encoding'), 'gzip');
                    strictEqual(headers.get('content-length'), '42');
                    strictEqual(headers.get('vary'), 'Accept-Encoding');
                    strictEqual(headers.get('etag'), '"cached-gzip"');
                    strictEqual(headers.get('transfer-encoding'), null);
                }
                if (!isH2) {
                    if (url === '/hints') strictEqual(response.statusText, 'Accepted Metadata');
                    if (url === '/prepared') strictEqual(response.statusText, 'Prepared Metadata');
                    if (url === '/return') strictEqual(headers.get('content-length'), '0');
                }
            }
        } finally {
            if (connection) connection.destroy();
            else tcp.close();
            await server.shutdown();
        }
    });
}

Deno.test('http h1: split coded responses validate their frame before reporting completion', () => {
    const source = enc('compressed response payload'.repeat(500));
    for (const coding of codecs) {
        const compressed = createCompressor(coding)!(source);
        const parser = new HttpResponseParser();
        const body: Uint8Array[] = [];
        parser.onData = chunk => body.push(chunk);
        const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${coding}\r\nContent-Length: `;
        parser.feed(concat([enc(head + compressed.length + '\r\n\r\n'), compressed.subarray(0, 1)]));
        parser.feed(compressed.subarray(1));
        strictEqual(dec(concat(body)), dec(source), coding);
        strictEqual(parser.isCompleted, true);

        const truncated = compressed.subarray(0, -1);
        const invalid = concat([enc(head + truncated.length + '\r\n\r\n'), truncated]);
        throws(() => new HttpResponseParser().feed(invalid));
        parser.reset();
        const failures: Error[] = [];
        parser.onError = error => failures.push(error);
        parser.feed(invalid);
        strictEqual(failures.length, 1, coding);
        strictEqual(parser.isCompleted, false);
    }
});

Deno.test('http: negotiate available content codings by weight before server preference', () => {
    deepStrictEqual(parseAcceptEncoding('deflate, gzip;q=0.8, BR, gzip, ZsTd'), codecs);
    deepStrictEqual(parseAcceptEncoding('gzip ; q=0.4, deflate\t; q=0.8'), []);
    deepStrictEqual(parseAcceptEncoding('*;q=0.5, br;q=0, gzip;q=0'), []);
    deepStrictEqual(parseAcceptEncoding('gzip;q=0.3'), []);
    deepStrictEqual(parseAcceptEncoding('gzip;q=0.3, identity;q=0'), ['gzip']);
    deepStrictEqual(parseAcceptEncoding('gzip;q=0.3, identity;q=0.8'), []);
    deepStrictEqual(parseAcceptEncoding('gzip;q=0.3, identity;q=0.2, identity;q=0.8'), []);
    deepStrictEqual(parseAcceptEncoding('gzip;q=0.3, gzip;q=0.8, identity;q=0.5'), ['gzip']);
    deepStrictEqual(parseAcceptEncoding('*;q=0'), []);
    deepStrictEqual(parseAcceptEncoding('*;q=0, identity;q=0.8'), []);
    deepStrictEqual(parseAcceptEncoding('deflate;q=0.3, identity;q=0.7, gzip;q=0.8'), ['gzip']);
    deepStrictEqual(parseAcceptEncoding('gzip;q=1.01, deflate;q=0.1234, br;q=NaN, zstd;q=-1'), []);
    deepStrictEqual(parseAcceptEncoding('gzip;q=0, deflate;q=0'), []);
    strictEqual(pickEncoding(parseAcceptEncoding('gzip;q=0.8, deflate;q=0.9')), null);
    strictEqual(pickEncoding(parseAcceptEncoding('deflate, gzip')), 'gzip');
    strictEqual(pickEncoding([]), null);
    for (const coding of ['br', 'zstd', 'unknown']) {
        if (codecs.includes(coding)) continue;
        strictEqual(createCompressor(coding), null);
        strictEqual(createDecompressor(coding), null);
        const encoder = new StreamingCompressor(coding);
        const decoder = new StreamingDecompressor(coding);
        const unsupported = { code: 'ERR_UNSUPPORTED_CONTENT_ENCODING', message: /not supported by this build/ };
        strictEqual(encoder.isActive, false);
        strictEqual(decoder.isActive, false);
        for (const input of [enc('payload'), new Uint8Array(0)]) {
            throws(() => encoder.compress(input), unsupported);
            throws(() => decoder.decompress(input), unsupported);
        }
        throws(() => encoder.finish(), unsupported);
        throws(() => decoder.finish(), unsupported);
        encoder.close();
        decoder.close();
        const parser = new HttpResponseParser();
        parser.feed(enc(`HTTP/1.1 200 OK\r\nContent-Encoding: ${coding}\r\nContent-Length: 7\r\n\r\npayload`));
        strictEqual(dec(concat(parser.getBodyChunks())), 'payload');
        strictEqual(parser.isCompleted, true);
    }
});

Deno.test('http zlib: compression predicates cover text and structured types', () => {
    strictEqual(shouldCompress('text/html; charset=utf-8'), true);
    strictEqual(shouldCompress('application/json'), true);
    strictEqual(shouldCompress('application/ld+json'), true);
    strictEqual(shouldCompress('application/octet-stream'), false);
    strictEqual(shouldCompress(null), false);
});

Deno.test('http: streaming and one-shot content codings share output limit and completion semantics', () => {
    for (const coding of codecs) {
        const stream = new StreamingCompressor(coding);
        const wire = concat([stream.compress(enc('pay')), stream.compress(enc('load')), stream.finish()]);
        const decode = createDecompressor(coding, 7)!;
        strictEqual(dec(decode(wire)), 'payload', coding);
        throws(() => decode(wire), /exceeds/);
        const exact = new StreamingDecompressor(coding, 7);
        strictEqual(dec(concat([exact.decompress(wire.subarray(0, -2)),
            exact.decompress(wire.subarray(-2)), exact.finish()])), 'payload', coding);
        if (coding === 'br') {
            const complete = new StreamingDecompressor(coding, 7);
            strictEqual(dec(complete.decompress(wire)), 'payload');
            throws(() => complete.decompress(enc('trailing')), /Brotli decompress stream already finished/);
            strictEqual(complete.isActive, false);
        }
        if (coding === 'deflate' || coding === 'br') {
            const trailing = concat([wire, new Uint8Array([0xff])]);
            const sameChunk = new StreamingDecompressor(coding, 7);
            throws(() => sameChunk.decompress(trailing), /(?:Deflate|Brotli).*trailing/);
            const split = new StreamingDecompressor(coding, 7);
            split.decompress(wire);
            throws(() => split.decompress(new Uint8Array([0xff])), /(?:Deflate|Brotli).*already finished/);
            throws(() => createDecompressor(coding, 7)!(trailing), /(?:Deflate|Brotli).*trailing/);
        }
        const reader = new StreamingDecompressor(coding, 6);
        throws(() => {
            reader.decompress(wire.subarray(0, -2));
            reader.decompress(wire.subarray(-2));
            reader.finish();
        }, /exceeds/);
        strictEqual(reader.isActive, false);
        const empty = new StreamingCompressor(coding).finish();
        strictEqual(decode(empty).length, 0);
        strictEqual(createDecompressor(coding, 0)!(empty).length, 0);
        throws(() => createDecompressor(coding, 0)!(wire), /exceeds/);
        throws(() => createDecompressor(coding)!(wire.subarray(0, -1)));
    }

    const raw = import.meta.use('zlib').deflateRaw(enc('payload'));
    const reader = new StreamingDecompressor('deflate');
    const decoded = concat([reader.decompress(raw.subarray(0, 1)), reader.decompress(raw.subarray(1)), reader.finish()]);
    strictEqual(dec(decoded), 'payload');
    strictEqual(dec(createDecompressor('deflate')!(raw)), 'payload');
});

Deno.test('http gzip: concatenated members decode across every split boundary', () => {
    const first = createCompressor('gzip')!(enc('first member'));
    const second = createCompressor('gzip')!(enc('second member'));
    const wire = concat([first, second]);
    const expected = 'first membersecond member';
    strictEqual(dec(createDecompressor('gzip', expected.length)!(wire)), expected);
    throws(() => createDecompressor('gzip', expected.length - 1)!(wire), /exceeds/);

    for (let split = 0; split <= wire.byteLength; split++) {
        const decoder = new StreamingDecompressor('gzip', expected.length);
        const decoded = concat([
            decoder.decompress(wire.subarray(0, split)),
            decoder.decompress(wire.subarray(split)),
            decoder.finish(),
        ]);
        strictEqual(dec(decoded), expected, `split ${split}`);
    }

    const trailing = new Uint8Array(first.byteLength + 3);
    trailing.set(first);
    trailing.set([1, 2, 3], first.byteLength);
    strictEqual(dec(createDecompressor('gzip')!(trailing)), 'first member');
    const trailingDecoder = new StreamingDecompressor('gzip');
    strictEqual(dec(concat([
        trailingDecoder.decompress(first),
        trailingDecoder.decompress(trailing.subarray(first.byteLength)),
        trailingDecoder.finish(),
    ])), 'first member');

    for (const suffix of [[0x1f], [0x1f, 0x8b]]) {
        const partial = concat([first, new Uint8Array(suffix)]);
        throws(() => createDecompressor('gzip')!(partial), Error);
        const decoder = new StreamingDecompressor('gzip');
        decoder.decompress(first);
        for (const byte of suffix) decoder.decompress(new Uint8Array([byte]));
        throws(() => decoder.finish(), Error);
    }

    const parser = new HttpResponseParser();
    parser.feed(concat([
        enc(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${wire.byteLength}\r\n\r\n`),
        wire,
    ]));
    strictEqual(dec(concat(parser.getBodyChunks())), expected);
});

Deno.test('http protocol: ALPN helpers map supported protocol versions', () => {
    strictEqual(alpnToProtocol(ALPN.HTTP11), HttpVersion.HTTP11);
    strictEqual(alpnToProtocol(ALPN.HTTP2), HttpVersion.HTTP2);
    strictEqual(alpnToProtocol('unknown'), null);
    deepStrictEqual(defaultAlpnProtocols([HttpVersion.HTTP2, HttpVersion.HTTP11, HttpVersion.HTTP10]), [
        ALPN.HTTP2,
        ALPN.HTTP11,
        ALPN.HTTP10,
    ]);
});

Deno.test('http dns-cache: literal addresses resolve without touching cache', async () => {
    clearDnsCache();
    try {
        deepStrictEqual(await dnsCache.resolve('127.0.0.1'), [{ ip: '127.0.0.1', family: 4 }]);
        deepStrictEqual(dnsCache.resolveSync('::1'), [{ ip: '::1', family: 6 }]);
        deepStrictEqual(dnsCache.resolveSync('::ffff:192.0.2.128'), [{ ip: '::ffff:192.0.2.128', family: 6 }]);
        strictEqual(dnsCache.getStats().size, 0, 'literals must not be cached');

        for (const invalid of ['::::', '1::2::3', '1:::2', '192.0.2.1::']) {
            let resolved: ReturnType<typeof dnsCache.resolveSync>;
            try {
                resolved = dnsCache.resolveSync(invalid);
            } catch {
                // A resolver rejection is also proof that the value was not accepted as a literal.
                continue;
            }
            ok(!resolved.some((entry) => entry.ip === invalid), `${invalid} must not be treated as a literal`);
        }
        // The cache rejects padded IPv4 text as a literal, but libc may either
        // resolve or reject it. Check only the cache side effect, not the
        // platform's returned spelling.
        clearDnsCache();
        let paddedResolved = false;
        try {
            dnsCache.resolveSync('001.2.3.4');
            paddedResolved = true;
        } catch {
            // musl and other resolvers may reject the padded form.
        }
        strictEqual(dnsCache.getStats().size, paddedResolved ? 1 : 0);
    } finally {
        clearDnsCache();
    }
});
