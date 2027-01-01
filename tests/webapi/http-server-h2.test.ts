/** Shared @cnojs/http Server HTTP/2 requests and feature-disabled behavior. */
import { deepStrictEqual, rejects, strictEqual, ok, throws } from 'node:assert';
import { createServer } from '@cnojs/http/server';
import { HttpVersion } from '@cnojs/http/protocol';
import { h2Available, tryLoadH2, type H2Settings } from '@cnojs/http/h2-native';
import { connect as connectNet } from 'node:net';
import * as http2 from 'node:http2';
import { h2, H2Connection } from '../../http/src/h2.ts';
import { Server as SourceServer } from '../../http/src/server.ts';
import { TcpSocket } from '../../http/src/socket.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const ssl = import.meta.use('ssl');
const streams = import.meta.use('streams');

Deno.test('http h2: max concurrent streams validates the uint32 setting range', () => {
    const create = (maxConcurrentStreams: number) => new SourceServer(async () => {}, {
        hostname: '127.0.0.1',
        port: 0,
        protocols: [HttpVersion.HTTP2],
        maxConcurrentStreams,
    });
    for (const value of [-1, 1.5, NaN, Infinity, 0x1_0000_0000]) {
        throws(() => create(value), RangeError);
    }
    strictEqual(create(0).config.maxConcurrentStreams, 0);
    strictEqual(create(0xffff_ffff).config.maxConcurrentStreams, 0xffff_ffff);
});

Deno.test({
    name: 'http h2: invalid initial settings fail before listening',
    ignore: !h2Available(),
}, () => {
    const create = (http2Settings: H2Settings) =>
        createServer(() => {}, { port: 0, protocols: [HttpVersion.HTTP2], http2Settings });
    for (const settings of [
        { headerTableSize: 1.5 }, { maxConcurrentStreams: -1 }, { maxHeaderListSize: 2 ** 32 },
        { initialWindowSize: 2 ** 31 }, { maxFrameSize: 16383 }, { maxFrameSize: 2 ** 24 }, { enablePush: true },
    ]) throws(() => create(settings), RangeError);
    throws(() => create({ customSettings: { 3: 1 } }), TypeError);
    throws(() => create({ customSettings: { 42: -1 } }), TypeError);
});

Deno.test({
    name: 'http h2: initial SETTINGS preserve defaults and prefer nested limits',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const customSettings = { 61441: 41 };
    for (const http2Settings of [undefined, {
        headerTableSize: 8192,
        enablePush: false,
        enableConnectProtocol: true,
        maxConcurrentStreams: 11,
        initialWindowSize: 1 << 20,
        maxFrameSize: 32768,
        maxHeaderListSize: 32768,
        customSettings,
    }]) {
        const server = createServer((_request, response) => response.end('ok'), {
            hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2],
            maxConcurrentStreams: 7, http2Settings,
        });
        if (http2Settings) customSettings[61441] = 42;
        let session: ReturnType<typeof http2.connect> | undefined;
        try {
            server.listen();
            await server.acceptLoop();
            session = http2.connect(`http://127.0.0.1:${server.config.port}`);
            await withTimeout(once(session, 'remoteSettings'), 2000, 'server SETTINGS');
            const settings = session.remoteSettings;
            strictEqual(settings.maxConcurrentStreams, http2Settings ? 11 : 7);
            strictEqual(settings.maxHeaderListSize, http2Settings ? 32768 : 65535);
            if (http2Settings) {
                strictEqual(settings.headerTableSize, 8192);
                strictEqual(settings.enablePush, false);
                strictEqual(settings.enableConnectProtocol, true);
                strictEqual(settings.initialWindowSize, 1 << 20);
                strictEqual(settings.maxFrameSize, 32768);
                strictEqual(settings.customSettings?.[61441], 41);
            }
        } finally {
            session?.destroy();
            await server.shutdown();
        }
    }
});

Deno.test({
    name: 'http h2: bodyless responses end in HEADERS and length errors reset only the affected streams',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const errors: string[] = [];
    const server = new SourceServer(async (request, response) => {
        if (request.url === '/next') {
            await Promise.all([response.write('one'), response.write('two'), response.end('three')]);
            return;
        }
        await response.writeHead(request.url === '/cached' ? 304 : 200, '', [
            ['Content-Length', '4'], ['X-Private', 'hidden'],
            ['Connection', 'keep-alive, x-private'], ['Keep-Alive', 'timeout=5'],
        ]);
        await response.write('bo');
        await response.end(request.url === '/short' ? 'd' : request.url === '/long' ? 'dyy' : 'dy');
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    server.onRequestError = error => errors.push(error.message);
    const tcp = new streams.TCP();
    let client: H2Connection | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        await tcp.connect({ ip: '127.0.0.1', port: address.port });
        const session = new H2Connection(new TcpSocket(tcp), false, false);
        client = session;
        const endedInHeaders = new Set<number>();
        session.onClientHeaders = (stream, _headers, ended) => {
            if (ended) endedInHeaders.add(stream.id);
        };
        session.start();
        const request = (path: string, method = 'GET') => session.request([
            [':method', method], [':path', path], [':scheme', 'http'], [':authority', 'localhost'],
        ], true);
        const reset = { code: 'ERR_HTTP2_STREAM_ERROR', errno: http2.constants.NGHTTP2_INTERNAL_ERROR };
        const headStream = request('/', 'HEAD');
        const cachedStream = request('/cached');
        const [head, cached] = await Promise.all([
            headStream.readMessage(), cachedStream.readMessage(),
            rejects(request('/short').readMessage(), reset), rejects(request('/long').readMessage(), reset),
        ]);
        deepStrictEqual(endedInHeaders, new Set([headStream.id, cachedStream.id]));
        for (const [message, status] of [[head, 200], [cached, 304]] as const) {
            ok('status' in message);
            strictEqual(message.status, status);
            strictEqual(message.body, null);
            deepStrictEqual(message.headers, [['content-length', '4']]);
        }
        const valid = await request('/next').readMessage();
        ok('status' in valid && valid.body);
        strictEqual(new TextDecoder().decode(valid.body), 'onetwothree');
        deepStrictEqual(errors.sort(), ['response body does not match Content-Length', 'response body exceeds Content-Length']);
    } finally {
        if (client) client.destroy();
        else tcp.close();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: trailing headers follow all DATA in both directions, including empty bodies',
    ignore: !h2Available(),
    timeout: 15000,
}, async () => {
    const payload = Buffer.alloc((1 << 20) + 13, 0x61);
    payload[0] = 0x62;
    const server = new SourceServer(async (request, response) => {
        const trailers = request.trailers!;
        deepStrictEqual(trailers, []);
        let received = 0;
        while (request.body) {
            const chunk = await request.body();
            if (!chunk) break;
            received += chunk.byteLength;
        }
        await response.writeHead(103, '', [['link', '</hint>']]);
        await response.writeHead(200, '', [['x-meta', 'response']]);
        const endHeaders: [string, string][] = [...trailers, ['X-Bytes', String(received)]];
        if (!received) return response.end(undefined, endHeaders);
        await Promise.all([response.write(payload.subarray(0, 1)), response.end(payload.subarray(1), endHeaders)]);
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    const tcp = new streams.TCP();
    let client: H2Connection | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        await tcp.connect({ ip: '127.0.0.1', port: server.config.port });
        client = new H2Connection(new TcpSocket(tcp), false, false);
        client.start();
        for (const body of [null, payload]) {
            let pending = body;
            const response = await h2.client.request(client, {
                method: 'POST', url: '/', httpVersion: '2.0',
                headers: [['host', 'local'], ['x-meta', 'request']],
                trailers: [['X-Meta', 'first'], ['x-meta', 'second']],
                body: body && (async () => { const chunk = pending; pending = null; return chunk; }),
            });
            strictEqual(response.status, 200);
            deepStrictEqual(response.headers, [['x-meta', 'response']]);
            if (body) ok(response.body && body.equals(response.body));
            else strictEqual(response.body, null);
            deepStrictEqual(response.trailers, [
                ['x-meta', 'first'], ['x-meta', 'second'], ['x-bytes', String(body?.byteLength ?? 0)],
            ]);
        }
        const stream = client.request([
            [':method', 'POST'], [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
        ]);
        await Promise.all([
            stream.writeData(payload), stream.end(undefined, [['x-last', 'yes']]),
            rejects(stream.writeData(payload), /already ended/),
        ]);
        strictEqual(stream.localEnded, true);
        const message = await stream.readMessage();
        deepStrictEqual(message.trailers, [['x-last', 'yes'], ['x-bytes', String(payload.byteLength)]]);
    } finally {
        if (client) client.destroy();
        else tcp.close();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: unread upload is flow-controlled without blocking sibling streams',
    ignore: !h2Available(),
    timeout: 30000,
}, async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const payload = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61);
    const server = new SourceServer(async (request, response) => {
        if (request.url === '/slow') {
            started.resolve();
            await release.promise;
            let received = 0;
            while (request.body) {
                const chunk = await request.body();
                if (chunk === null) break;
                received += chunk.byteLength;
            }
            await response.end(String(received));
            return;
        }
        let received = 0;
        while (request.body) {
            const chunk = await request.body();
            if (chunk === null) break;
            received += chunk.byteLength;
        }
        await response.end(String(received));
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = http2.connect(`http://127.0.0.1:${address.port}`);
        session = activeSession;
        await once(activeSession, 'connect');

        const collect = (stream: ReturnType<typeof activeSession.request>) => new Promise<string>((resolve, reject) => {
            const chunks: Buffer[] = [];
            stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
            stream.once('end', () => resolve(Buffer.concat(chunks).toString()));
            stream.once('error', reject);
        });
        const upload = activeSession.request({ ':method': 'POST', ':path': '/slow' });
        const uploaded = collect(upload);
        let sendingFinished = false;
        const sending = (async () => {
            for (let offset = 0; offset < payload.byteLength; offset += 64 * 1024) {
                if (!upload.write(payload.subarray(offset, Math.min(offset + 64 * 1024, payload.byteLength)))) {
                    await once(upload, 'drain');
                }
            }
            upload.end();
            sendingFinished = true;
        })();
        await started.promise;
        await new Promise(resolve => setTimeout(resolve, 50));
        strictEqual(sendingFinished, false, 'unread upload must exhaust its stream window');

        const sibling = activeSession.request({ ':method': 'POST', ':path': '/sibling' });
        const siblingBody = collect(sibling);
        const siblingPayload = Buffer.alloc(128 * 1024, 0x62);
        sibling.end(siblingPayload);
        strictEqual(await withTimeout(siblingBody, 3000, 'sibling upload while another body is paused'), String(siblingPayload.byteLength));

        release.resolve();
        await sending;
        strictEqual(await uploaded, String(payload.byteLength));
    } finally {
        release.resolve();
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: large response crosses the bounded DATA queue in order',
    ignore: !h2Available(),
    timeout: 15000,
}, async () => {
    const payload = new Uint8Array((2 << 20) + 257).fill(0x5a);
    const server = new SourceServer(async (_request, response) => {
        await response.end(payload);
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = http2.connect(`http://127.0.0.1:${address.port}`);
        session = activeSession;
        await once(activeSession, 'connect');

        const response = await new Promise<Buffer>((resolve, reject) => {
            const request = activeSession.request({ ':method': 'GET', ':path': '/large' });
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.once('end', () => resolve(Buffer.concat(chunks)));
            request.once('error', reject);
            request.end();
        });
        strictEqual(response.byteLength, payload.byteLength);
        deepStrictEqual(response, Buffer.from(payload));
    } finally {
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: completed unread uploads recycle the connection window',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const payload = Buffer.alloc(32 * 1024, 0x62);
    const server = new SourceServer(async (_request, response) => {
        await response.end('ok');
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = session = http2.connect(`http://127.0.0.1:${address.port}`);
        await once(activeSession, 'connect');

        const collect = (stream: ReturnType<typeof activeSession.request>) => new Promise<string>((resolve, reject) => {
            const chunks: Buffer[] = [];
            stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
            stream.once('end', () => resolve(Buffer.concat(chunks).toString()));
            stream.once('error', reject);
        });
        for (let index = 0; index < 4; index++) {
            const request = activeSession.request({ ':method': 'POST', ':path': `/unread-${index}` });
            const body = collect(request);
            request.end(payload);
            strictEqual(await body, 'ok');
        }
    } finally {
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: an early response drains an unread upload without starving sibling bodies',
    ignore: !h2Available(),
    timeout: 15000,
}, async () => {
    const server = new SourceServer(async (request, response) => {
        if (request.url === '/early') {
            await response.end('early');
            return;
        }
        let body = '';
        while (request.body) {
            const chunk = await request.body();
            if (chunk === null) break;
            body += new TextDecoder().decode(chunk);
        }
        await response.end(body);
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = session = http2.connect(`http://127.0.0.1:${address.port}`);
        await once(activeSession, 'connect');

        const ignored = activeSession.request({ ':method': 'POST', ':path': '/early' });
        ignored.on('error', () => {});
        ignored.write(Buffer.alloc(4 * 1024 * 1024, 0x61));
        const ignoredFinished = once(ignored, 'finish');
        ignored.end();
        const earlyResponse = new Promise<Record<string, string | string[]>>((resolve, reject) => {
            ignored.on('data', () => {});
            ignored.once('response', headers => resolve(headers));
            ignored.once('error', reject);
        });
        const earlyHeaders = await withTimeout(earlyResponse, 2000, 'early response headers');
        strictEqual(String(earlyHeaders[':status']), '200');

        const sibling = activeSession.request({ ':method': 'POST', ':path': '/sibling' });
        const siblingResponse = new Promise<string>((resolve, reject) => {
            let body = '';
            sibling.on('data', chunk => { body += chunk.toString(); });
            sibling.once('end', () => resolve(body));
            sibling.once('error', reject);
        });
        sibling.end('sibling-body');
        strictEqual(await withTimeout(siblingResponse, 2000, 'sibling body after cancelled upload'), 'sibling-body');
        await withTimeout(ignoredFinished, 5000, 'discarded upload completion');
    } finally {
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: request timeout cancels only the stalled stream',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const started = Promise.withResolvers<void>();
    const requestErrors: Error[] = [];
    const server = new SourceServer(async (request, response) => {
        if (request.url === '/stall') {
            started.resolve();
            await request.body!();
            return;
        }
        await response.end('sibling');
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2], requestTimeout: 100 });
    server.onRequestError = error => requestErrors.push(error);
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = session = http2.connect(`http://127.0.0.1:${address.port}`);
        await once(activeSession, 'connect');

        const stalled = activeSession.request({ ':method': 'POST', ':path': '/stall' });
        let resetError: Error | undefined;
        stalled.once('error', error => { resetError = error; });
        const stalledClosed = once(stalled, 'close');
        await started.promise;
        await withTimeout(stalledClosed, 2000, 'timed-out stream reset');
        ok(resetError);
        strictEqual(Reflect.get(resetError, 'errno'), 8);
        strictEqual(requestErrors.length, 0, 'an expected timeout reset is not a request-handler error');

        const sibling = activeSession.request({ ':method': 'GET', ':path': '/sibling' });
        const body = new Promise<string>((resolve, reject) => {
            let value = '';
            sibling.on('data', chunk => { value += chunk.toString(); });
            sibling.once('end', () => resolve(value));
            sibling.once('error', reject);
        });
        strictEqual(await withTimeout(body, 2000, 'sibling stream'), 'sibling');
    } finally {
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: request timeout stops at remote END_STREAM and zero disables it',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const responseStarted = Promise.withResolvers<void>();
    const server = new SourceServer(async (request, response) => {
        if (request.url === '/slow-response') {
            responseStarted.resolve();
            await new Promise(resolve => setTimeout(resolve, 180));
        } else {
            while (request.body) {
                if (await request.body() === null) break;
            }
        }
        await response.end('complete');
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2], requestTimeout: 80 });
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = session = http2.connect(`http://127.0.0.1:${address.port}`);
        await once(activeSession, 'connect');

        const slowResponse = activeSession.request({ ':method': 'POST', ':path': '/slow-response' });
        const collect = (stream: ReturnType<typeof activeSession.request>) => new Promise<string>((resolve, reject) => {
            let value = '';
            stream.on('data', chunk => { value += chunk.toString(); });
            stream.once('end', () => resolve(value));
            stream.once('error', reject);
        });
        const slowBody = collect(slowResponse);
        slowResponse.end('upload');
        await responseStarted.promise;
        strictEqual(await withTimeout(slowBody, 2000, 'response after request timeout window'), 'complete');

        const noTimeout = new SourceServer(async (request, response) => {
            while (request.body) {
                if (await request.body() === null) break;
            }
            await response.end('complete');
        }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2], requestTimeout: 0 });
        let noTimeoutSession: ReturnType<typeof http2.connect> | undefined;
        try {
            noTimeout.listen();
            await noTimeout.acceptLoop();
            const noTimeoutAddress = noTimeout.address();
            ok(noTimeoutAddress && 'port' in noTimeoutAddress);
            const activeNoTimeoutSession = noTimeoutSession = http2.connect(`http://127.0.0.1:${noTimeoutAddress.port}`);
            await once(activeNoTimeoutSession, 'connect');
            const request = activeNoTimeoutSession.request({ ':method': 'POST', ':path': '/slow' });
            const completed = collect(request);
            let closed = false;
            request.once('close', () => { closed = true; });
            await new Promise(resolve => setTimeout(resolve, 160));
            strictEqual(closed, false, 'zero disables the request deadline');
            request.end('upload');
            strictEqual(await withTimeout(completed, 2000, 'request with disabled timeout'), 'complete');
        } finally {
            noTimeoutSession?.destroy();
            await noTimeout.shutdown();
        }
    } finally {
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: request timeout covers an incomplete initial HEADERS frame',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    let handled = false;
    const server = new SourceServer(async () => { handled = true; }, {
        hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2], requestTimeout: 80,
    });
    let client: ReturnType<typeof connectNet> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const socket = client = connectNet(address.port, '127.0.0.1');
        socket.on('error', () => {});
        await new Promise<void>((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
        });
        socket.write(Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'));
        socket.write(Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]));
        for (let attempt = 0; attempt < 200 && server.connectionCount === 0; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        strictEqual(server.connectionCount, 1, 'server accepted the HTTP/2 connection');
        const closed = server.whenConnectionsClosed();
        socket.write(Buffer.from([0, 0, 12, 1, 4, 0, 0, 0, 1]));
        await withTimeout(closed, 2000, 'incomplete HEADERS timeout');
        strictEqual(handled, false);
    } finally {
        client?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: header timeout closes a connection with an incomplete header block',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    let handled = false;
    const server = new SourceServer(async (_request, response) => {
        handled = true;
        await response.end('unexpected');
    }, {
        hostname: '127.0.0.1',
        port: 0,
        protocols: [HttpVersion.HTTP2],
        headersTimeout: 120,
        requestTimeout: 1500,
    });
    let client: ReturnType<typeof connectNet> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const socket = client = connectNet(address.port, '127.0.0.1');
        socket.on('error', () => {});
        await new Promise<void>((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
        });
        const frame = (type: number, flags: number, streamId: number, payload: Buffer) => {
            const result = Buffer.alloc(9 + payload.byteLength);
            result.writeUIntBE(payload.byteLength, 0, 3);
            result[3] = type;
            result[4] = flags;
            result.writeUInt32BE(streamId, 5);
            payload.copy(result, 9);
            return result;
        };

        const preface = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
        const settings = frame(4, 0, 0, Buffer.alloc(0));
        const headers = Buffer.from([0x82, 0x86, 0x84, 0x01, 0x05, ...Buffer.from('local')]);
        const partialHeaders = Buffer.alloc(11);
        partialHeaders.writeUIntBE(headers.byteLength, 0, 3);
        partialHeaders[3] = 1;
        partialHeaders[4] = 0;
        partialHeaders.writeUInt32BE(1, 5);
        headers.copy(partialHeaders, 9, 0, 2);
        socket.write(Buffer.concat([preface, settings]));
        for (let attempt = 0; attempt < 200 && server.connectionCount === 0; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        strictEqual(server.connectionCount, 1, 'server accepted the HTTP/2 connection');
        const closed = server.whenConnectionsClosed();
        socket.write(partialHeaders);
        await withTimeout(closed, 1200, 'incomplete HEADERS connection timeout');
        strictEqual(handled, false);
    } finally {
        client?.destroy();
        server.close();
    }
});

Deno.test({
    name: 'http h2: header timeout clears after the head while request timeout covers the body',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const requestStarted = Promise.withResolvers<void>();
    const server = new SourceServer(async (request, response) => {
        requestStarted.resolve();
        while (request.body && await request.body() !== null) {}
        await response.end('complete');
    }, {
        hostname: '127.0.0.1',
        port: 0,
        protocols: [HttpVersion.HTTP2],
        headersTimeout: 120,
        requestTimeout: 1500,
    });
    let session: ReturnType<typeof http2.connect> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = session = http2.connect(`http://127.0.0.1:${address.port}`);
        await once(activeSession, 'connect');

        const request = activeSession.request({ ':method': 'POST', ':path': '/delayed-body' });
        const response = new Promise<string>((resolve, reject) => {
            let body = '';
            request.on('data', chunk => { body += chunk.toString(); });
            request.once('end', () => resolve(body));
            request.once('error', reject);
        });
        await withTimeout(requestStarted.promise, 1000, 'completed initial HTTP/2 HEADERS');
        await new Promise(resolve => setTimeout(resolve, 180));
        request.end('body-after-headers');
        strictEqual(await withTimeout(response, 1200, 'HTTP/2 response after delayed body'), 'complete');
    } finally {
        session?.destroy();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: ignored HEADERS on closed streams do not restart request deadlines',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    for (const timeouts of [
        { headersTimeout: 100, requestTimeout: 0 },
        { headersTimeout: 0, requestTimeout: 100 },
    ]) {
        const server = new SourceServer(async (request, response) => {
            if (request.url === '/delayed') await new Promise(resolve => setTimeout(resolve, 220));
            await response.end('complete');
        }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2], ...timeouts });
        const tcp = new streams.TCP();
        let client: H2Connection | undefined;
        try {
            server.listen();
            await server.acceptLoop();
            const address = server.address();
            ok(address && 'port' in address);
            await tcp.connect({ ip: '127.0.0.1', port: address.port });
            const socket = new TcpSocket(tcp);
            const session = client = new H2Connection(socket, false, false);
            session.start();
            const request = (path: string) => session.request([
                [':method', 'GET'], [':path', path], [':scheme', 'http'], [':authority', 'local'],
            ], true);
            const first = request('/');
            await withTimeout(first.readMessage(), 1000, 'initial HTTP/2 request');
            await withTimeout(new Promise<void>(resolve => { first.whenClosed(resolve); }), 1000, 'initial stream close');

            const headers = Buffer.from([0x82, 0x86, 0x84, 0x01, 0x05, ...Buffer.from('local')]);
            const repeated = Buffer.alloc(9 + headers.byteLength);
            repeated.writeUIntBE(headers.byteLength, 0, 3);
            repeated[3] = 1;
            repeated[4] = 5;
            repeated.writeUInt32BE(first.id, 5);
            headers.copy(repeated, 9);
            await socket.write(repeated);

            const sibling = await withTimeout(request('/delayed').readMessage(), 1500, 'sibling after ignored closed-stream HEADERS');
            ok('status' in sibling);
            strictEqual(sibling.status, 200);
            ok(sibling.body);
            strictEqual(new TextDecoder().decode(sibling.body), 'complete');
            strictEqual(server.connectionCount, 1, 'ignored old streams must not leave connection-closing deadlines');
            const next = await withTimeout(request('/').readMessage(), 1000, 'request after deadline window');
            ok('status' in next);
            strictEqual(next.status, 200);
        } finally {
            if (client) client.destroy();
            else tcp.close();
            await server.shutdown();
        }
    }
});

Deno.test({
    name: 'http h2: keep-alive expiry waits for every active exchange and closes with GOAWAY',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const slowStarted = Promise.withResolvers<void>();
    const uploadStarted = Promise.withResolvers<void>();
    const releaseSlow = Promise.withResolvers<void>();
    const server = new SourceServer(async (request, response) => {
        if (request.url === '/slow') {
            slowStarted.resolve();
            await releaseSlow.promise;
            await response.end('slow-complete');
            return;
        }
        if (request.url === '/upload') {
            uploadStarted.resolve();
            let received = 0;
            while (request.body) {
                const chunk = await request.body();
                if (chunk === null) break;
                received += chunk.byteLength;
            }
            await response.end(String(received));
            return;
        }
        await response.end('ready');
    }, {
        hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2],
        keepAliveTimeout: 100, requestTimeout: 0,
    });
    const tcp = new streams.TCP();
    const goaway: number[] = [];
    const clientClosed = Promise.withResolvers<void>();
    let client: H2Connection | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        await tcp.connect({ ip: '127.0.0.1', port: server.config.port });
        const session = client = new H2Connection(new TcpSocket(tcp), false, false);
        session.on({
            onGoaway: (_lastStreamId, errorCode) => { goaway.push(errorCode); },
            onClose: clientClosed.resolve,
        });
        session.start();
        const request = (path: string, endStream = true) => session.request([
            [':method', endStream ? 'GET' : 'POST'], [':path', path],
            [':scheme', 'http'], [':authority', 'local'],
        ], endStream);
        await new Promise(resolve => setTimeout(resolve, 240));
        strictEqual(server.connectionCount, 1, 'keep-alive does not replace the first-request policy');
        const initial = await withTimeout(request('/').readMessage(), 1000, 'first request');
        ok('status' in initial && initial.body);
        strictEqual(new TextDecoder().decode(initial.body), 'ready');

        const slow = request('/slow');
        const upload = request('/upload', false);
        await upload.writeData(new Uint8Array([1]));
        await withTimeout(Promise.all([slowStarted.promise, uploadStarted.promise]), 1000, 'active requests');
        await new Promise(resolve => setTimeout(resolve, 240));
        strictEqual(server.connectionCount, 1, 'slow response and upload are not idle');
        deepStrictEqual(goaway, []);

        releaseSlow.resolve();
        const completedSlow = await withTimeout(slow.readMessage(), 1000, 'slow response');
        ok('status' in completedSlow && completedSlow.body);
        strictEqual(new TextDecoder().decode(completedSlow.body), 'slow-complete');
        await new Promise(resolve => setTimeout(resolve, 240));
        strictEqual(server.connectionCount, 1, 'the remaining upload still owns its connection');
        deepStrictEqual(goaway, []);

        const [, completedUpload] = await withTimeout(Promise.all([
            upload.end(new Uint8Array([2])), upload.readMessage(),
        ]), 1000, 'upload response');
        ok('status' in completedUpload && completedUpload.body);
        strictEqual(new TextDecoder().decode(completedUpload.body), '2');
        await withTimeout(Promise.all([server.whenConnectionsClosed(), clientClosed.promise]), 1500, 'idle HTTP/2 connection');
        deepStrictEqual(goaway, [0]);
        strictEqual(server.connectionCount, 0);
    } finally {
        releaseSlow.resolve();
        if (client) client.destroy();
        else tcp.close();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: new HEADERS suspend keep-alive expiry before the header block completes',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    let handled = 0;
    const server = new SourceServer((_request, response) => {
        handled++;
        return response.end('complete');
    }, {
        hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2],
        keepAliveTimeout: 150, headersTimeout: 1500, requestTimeout: 0,
    });
    const partialSent = Promise.withResolvers<void>();
    const releaseHeaders = Promise.withResolvers<void>();
    const tcp = new streams.TCP();
    let client: H2Connection | undefined;
    let delayedHead: Uint8Array<ArrayBuffer> | undefined;
    let splitHeaders = false;
    try {
        server.listen();
        await server.acceptLoop();
        await tcp.connect({ ip: '127.0.0.1', port: server.config.port });
        const socket = new TcpSocket(tcp);
        const write = socket.write.bind(socket);
        socket.write = async bytes => {
            if (splitHeaders && bytes[3] === 1) {
                splitHeaders = false;
                delayedHead = bytes.slice(11);
                await write(bytes.subarray(0, 11));
                partialSent.resolve();
                await releaseHeaders.promise;
                return;
            }
            await write(bytes);
        };
        const session = client = new H2Connection(socket, false, false);
        session.start();
        const request = () => session.request([
            [':method', 'GET'], [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
        ], true);
        await withTimeout(request().readMessage(), 1000, 'initial HTTP/2 response');
        await new Promise(resolve => setTimeout(resolve, 40));
        splitHeaders = true;
        const second = request();
        await withTimeout(partialSent.promise, 1000, 'partial initial HEADERS');
        ok(delayedHead?.byteLength);
        await new Promise(resolve => setTimeout(resolve, 360));
        strictEqual(handled, 1, 'partial headers do not dispatch a request');
        strictEqual(server.connectionCount, 1, 'partial HEADERS use the header deadline instead of keep-alive');
        await write(delayedHead);
        releaseHeaders.resolve();
        const response = await withTimeout(second.readMessage(), 1000, 'completed partial HEADERS');
        ok('status' in response && response.body);
        strictEqual(new TextDecoder().decode(response.body), 'complete');
        strictEqual(handled, 2);
        await withTimeout(server.whenConnectionsClosed(), 1500, 'idle after the completed partial HEADERS');
    } finally {
        releaseHeaders.resolve();
        if (client) client.destroy();
        else tcp.close();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: zero keep-alive timeout preserves an idle connection for reuse',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const server = new SourceServer((_request, response) => response.end('reused'), {
        hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2], keepAliveTimeout: 0,
    });
    const tcp = new streams.TCP();
    let client: H2Connection | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        await tcp.connect({ ip: '127.0.0.1', port: server.config.port });
        const session = client = new H2Connection(new TcpSocket(tcp), false, false);
        session.start();
        for (let index = 0; index < 2; index++) {
            if (index) await new Promise(resolve => setTimeout(resolve, 240));
            const request = session.request([
                [':method', 'GET'], [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
            ], true);
            const response = await withTimeout(request.readMessage(), 1000, 'request with disabled keep-alive timeout');
            ok('status' in response && response.body);
            strictEqual(new TextDecoder().decode(response.body), 'reused');
            strictEqual(server.connectionCount, 1);
        }
    } finally {
        if (client) client.destroy();
        else tcp.close();
        await server.shutdown();
    }
});

Deno.test({
    name: 'http h2: force shutdown does not wait for a pending handler',
    ignore: !h2Available(),
    timeout: 10000,
}, async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let handlerReleased = false;
    const requestErrors: Error[] = [];
    const server = new SourceServer(async () => {
        started.resolve();
        await release.promise;
        handlerReleased = true;
    }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
    server.onRequestError = error => requestErrors.push(error);
    let session: ReturnType<typeof http2.connect> | undefined;
    let shutdown: Promise<void> | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        const activeSession = session = http2.connect(`http://127.0.0.1:${address.port}`);
        await once(activeSession, 'connect');
        const request = activeSession.request({ ':method': 'GET', ':path': '/pending' });
        request.on('error', () => {});
        request.end();
        await started.promise;

        shutdown = server.shutdown();
        await withTimeout(shutdown, 1000, 'force shutdown');
        strictEqual(handlerReleased, false);
    } finally {
        release.resolve();
        session?.destroy();
        if (shutdown) await shutdown.catch(() => {});
        else await server.shutdown();
    }
    strictEqual(handlerReleased, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    strictEqual(requestErrors.length, 0, 'forced transport closure is not a request-handler error');
});

for (const cancelUpload of [false, true]) {
    Deno.test({ name: `http h2: graceful shutdown preserves the last response (${cancelUpload ? 'cancelled upload' : 'GET'})`, ignore: !h2Available(), timeout: 10000 }, async () => {
        const payload = 'tail-response'.repeat(16384);
        const shutdown = Promise.withResolvers<void>();
        const server = new SourceServer(async (request, response) => {
            if (cancelUpload) request.cancelBody();
            await response.end(payload);
            void server.closeGracefully().then(shutdown.resolve, shutdown.reject);
        }, { hostname: '127.0.0.1', port: 0, protocols: [HttpVersion.HTTP2] });
        let session: ReturnType<typeof http2.connect> | undefined;
        try {
            server.listen();
            await server.acceptLoop();
            const addr = server.address();
            ok(addr && 'port' in addr);
            session = http2.connect(`http://127.0.0.1:${addr.port}`);
            await once(session, 'connect');
            const request = session.request({ ':method': cancelUpload ? 'POST' : 'GET', ':path': '/' });
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(chunk));
            const done = new Promise<void>((resolve, reject) => {
                request.once('end', resolve);
                request.once('error', reject);
            });
            if (cancelUpload) request.write('partial');
            await done;
            strictEqual(Buffer.concat(chunks).toString(), payload);
            await shutdown.promise;
        } finally {
            session?.destroy();
            await server.shutdown();
        }
    });
}

function once<T extends unknown[]>(
    emitter: { once(event: string, fn: (...args: T) => void): void },
    event: string,
): Promise<T> {
    return new Promise(resolve => {
        emitter.once(event, (...args: T) => resolve(args));
    });
}

Deno.test({
    name: '@cnojs/http Server: TLS h2 handler GET',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = createServer(async (req, res) => {
        strictEqual(req.httpVersion, '2.0');
        strictEqual(req.method, 'GET');
        ok(req.url === '/core-h2' || req.url.startsWith('/core-h2'), req.url);
        await res.writeHead(200, 'OK', [['content-type', 'text/plain']]);
        await res.end('core-h2-ok');
    }, {
        hostname: '127.0.0.1',
        port: 0,
        cert,
        key,
    });

    server.listen();
    await server.acceptLoop();
    const addr = server.address();
    ok(addr && 'port' in addr, 'has port');
    const port = (addr as { port: number }).port;

    try {
        const session = http2.connect(`https://127.0.0.1:${port}`, {
            rejectUnauthorized: false,
            ALPNProtocols: ['h2'],
        });
        await once(session, 'connect');

        const req = session.request({
            ':method': 'GET',
            ':path': '/core-h2',
            ':scheme': 'https',
            ':authority': `127.0.0.1:${port}`,
        });

        const chunks: Buffer[] = [];
        const headers = await new Promise<Record<string, string | string[]>>((resolve, reject) => {
            req.on('response', (h: Record<string, string | string[]>) => resolve(h));
            req.on('error', reject);
            req.on('data', (c: Buffer) => chunks.push(c));
        });
        await new Promise<void>((resolve, reject) => {
            req.on('end', () => resolve());
            req.on('error', reject);
            req.on('close', () => resolve());
        });

        strictEqual(String(headers[':status']), '200');
        strictEqual(Buffer.concat(chunks).toString(), 'core-h2-ok');
        session.close();
    } finally {
        await server.shutdown();
    }
});

/* ── GATE: runs in EVERY build configuration ────────────────────────────────
 * Without this test the file reported PASS while executing zero tests whenever
 * CNO_EMBED_EXT_H2=OFF. It drives the real Server accept path with a
 * prior-knowledge h2c preface and asserts the *outcome* differs correctly by
 * build, so it is meaningful with or without the extension.
 * Never add an `ignore:` to it. */

type ReadOutcome =
    | { kind: 'bytes'; bytes: Uint8Array }
    | { kind: 'eof' }
    | { kind: 'reset'; message: string }
    | { kind: 'timeout' };

/** One bounded read. Never hangs, and distinguishes a reset from a clean EOF. */
async function readOnce(conn: Deno.Conn, ms: number): Promise<ReadOutcome> {
    const buf = new Uint8Array(4096);
    let timer: number | undefined;
    const timeout = new Promise<ReadOutcome>(resolve => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), ms);
    });
    const read = (async (): Promise<ReadOutcome> => {
        try {
            const n = await conn.read(buf);
            if (n === null || n === 0) return { kind: 'eof' };
            return { kind: 'bytes', bytes: buf.subarray(0, n) };
        } catch (e) {
            return { kind: 'reset', message: e instanceof Error ? e.message : String(e) };
        }
    })();
    try {
        return await Promise.race([read, timeout]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

Deno.test({
    name: '@cnojs/http Server GATE: h2c-only server fails closed when the native is absent',
    timeout: 20000,
}, async () => {
    // The gate must not contradict itself before anything else is claimed.
    strictEqual(h2Available(), tryLoadH2() !== null);

    let handlerRan = false;
    // Cleartext + protocols:[HTTP2] only. negotiateProtocol() picks HTTP2 for a
    // no-ALPN cleartext socket, so the accept path is forced through the h2
    // protocol module with no HTTP/1 fallback available to mask a failure.
    const server = createServer(async (_req, res) => {
        handlerRan = true;
        await res.writeHead(200, 'OK', [['content-type', 'text/plain']]);
        await res.end('h2c-ok');
    }, {
        hostname: '127.0.0.1',
        port: 0,
        protocols: [HttpVersion.HTTP2],
    });

    server.listen();
    await server.acceptLoop();
    const addr = server.address();
    ok(addr && 'port' in addr, 'has port');
    const port = (addr as { port: number }).port;

    let conn: Deno.Conn | null = null;
    try {
        conn = await Deno.connect({ hostname: '127.0.0.1', port });
        // RFC 9113 client connection preface (prior-knowledge h2c).
        await conn.write(new TextEncoder().encode('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'));
        const outcome = await readOnce(conn, 5000);

        if (h2Available()) {
            // With the native linked the server must actually speak h2: the first
            // thing back is its own SETTINGS frame (type 0x04 at byte offset 3).
            strictEqual(outcome.kind, 'bytes', `expected h2 SETTINGS, got ${outcome.kind}`);
            const bytes = (outcome as { bytes: Uint8Array }).bytes;
            ok(bytes.byteLength >= 9, `short frame: ${bytes.byteLength}`);
            strictEqual(bytes[3], 0x04, 'first frame must be SETTINGS');
        } else {
            // Fail closed: the connection is dropped. Anything else would mean the
            // server accepted an h2 connection it cannot serve.
            ok(
                outcome.kind === 'reset' || outcome.kind === 'eof',
                `expected the connection to be dropped, got ${outcome.kind}`,
            );
            strictEqual(handlerRan, false, 'the request handler must never run');
            // Specifically it must NOT silently downgrade to HTTP/1 — a status line
            // here would be a protocol-confusion bug, not a graceful fallback.
            if (outcome.kind === 'bytes') {
                const text = new TextDecoder().decode((outcome as { bytes: Uint8Array }).bytes);
                ok(!/^HTTP\/1\.[01] /.test(text), `silent H1 downgrade: ${text.slice(0, 40)}`);
            }
        }
    } finally {
        try {
            conn?.close();
        } catch {
            /* already reset by the peer */
        }
        await server.shutdown();
    }
});
