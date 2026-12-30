/** Shared @cnojs/http Server HTTP/2 requests and feature-disabled behavior. */
import { deepStrictEqual, rejects, strictEqual, ok } from 'node:assert';
import { createServer } from '@cnojs/http/server';
import { HttpVersion } from '@cnojs/http/protocol';
import { h2Available, tryLoadH2 } from '@cnojs/http/h2-native';
import * as http2 from 'node:http2';
import { H2Connection } from '../../http/src/h2.ts';
import { Server as SourceServer } from '../../http/src/server.ts';
import { TcpSocket } from '../../http/src/socket.ts';

const ssl = import.meta.use('ssl');
const streams = import.meta.use('streams');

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
        await response.end('sibling');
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

        const sibling = activeSession.request({ ':method': 'GET', ':path': '/sibling' });
        const siblingBody = collect(sibling);
        sibling.end();
        strictEqual(await siblingBody, 'sibling');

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
