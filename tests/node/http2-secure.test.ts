/**
 * HTTP/2 over TLS (ALPN h2): createSecureServer + connect(https).
 */
import { strictEqual, ok, throws } from 'node:assert';
import * as http2 from 'node:http2';
import * as tls from 'node:tls';
import { h2Available, __forceH2Unavailable } from '@cnojs/http/h2-native';
import { withTimeout } from '../_helpers/timeout.ts';
import { closeServer, once } from './http2-fixture.ts';

const ssl = import.meta.use('ssl');

Deno.test({
    name: 'http2: createSecureServer TLS+ALPN h2 GET round-trip',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = http2.createSecureServer({ cert, key, ALPNProtocols: ['h2'] });

    const got = once<[
        {
            on(e: string, fn: (...a: unknown[]) => void): void;
            respond(h: Record<string, unknown>, o?: { endStream?: boolean }): void;
            end(d?: string): void;
        },
        Record<string, string | string[]>,
    ]>(server, 'stream');

    await new Promise<void>((resolve, reject) => {
        server.listen(0, '127.0.0.1', () => resolve());
        server.on('error', reject);
    });

    const addr = server.address();
    ok(addr && typeof addr === 'object' && 'port' in addr, 'server has port');
    const port = (addr as { port: number }).port;

    const streamPromise = got.then(([stream, headers]) => {
        strictEqual(headers[':method'], 'GET');
        const path = headers[':path'];
        ok(path === '/secure-h2' || (Array.isArray(path) && path[0] === '/secure-h2'), String(path));
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        stream.end('tls-h2-pong');
    });

    const session = http2.connect(`https://127.0.0.1:${port}`, {
        rejectUnauthorized: false,
        ALPNProtocols: ['h2'],
    });
    await once(session, 'connect');

    const req = session.request({
        ':method': 'GET',
        ':path': '/secure-h2',
        ':scheme': 'https',
        ':authority': `127.0.0.1:${port}`,
    });

    const chunks: Buffer[] = [];
    const responseHeaders = await new Promise<Record<string, string | string[]>>((resolve, reject) => {
        req.on('response', (h: Record<string, string | string[]>) => resolve(h));
        req.on('error', reject);
        req.on('data', (c: Buffer) => chunks.push(c));
    });

    await new Promise<void>((resolve, reject) => {
        req.on('end', () => resolve());
        req.on('error', reject);
        req.on('close', () => resolve());
    });

    await streamPromise;

    strictEqual(String(responseHeaders[':status']), '200');
    strictEqual(Buffer.concat(chunks).toString(), 'tls-h2-pong');

    session.close();
    await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()));
    });
});

Deno.test({
    name: 'http2: destroying an attached TLS socket closes both sessions',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = http2.createSecureServer({ cert, key, ALPNProtocols: ['h2'] });
    let client: http2.ClientHttp2Session | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        ok(address && typeof address === 'object' && 'port' in address);
        for (const owner of ['server', 'client'] as const) {
            const accepted = once<[http2.ServerHttp2Session]>(server, 'session');
            client = http2.connect('https://127.0.0.1:' + (address as { port: number }).port, {
                rejectUnauthorized: false,
                ALPNProtocols: ['h2'],
            });
            client.on('error', () => {});
            await once(client, 'connect');
            const [serverSession] = await accepted;
            const serverClosed = once<[]>(serverSession, 'close');
            const clientClosed = once<[]>(client, 'close');
            if (owner === 'server') serverSession.socket.destroy();
            else client.socket.destroy();
            await Promise.all([serverClosed, clientClosed]);
            strictEqual(serverSession.closed, true);
            strictEqual(client.closed, true);
            client = undefined;
        }
    } finally {
        client?.destroy();
        await closeServer(server);
    }
});

Deno.test({
    name: 'http2: custom TLS connection attaches after secureConnect has already fired',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = http2.createSecureServer({ cert, key, ALPNProtocols: ['h2'] });
    server.on('stream', stream => {
        stream.respond({ ':status': 200 });
        stream.end('preconnected');
    });

    let socket: tls.TLSSocket | undefined;
    let session: http2.ClientHttp2Session | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        ok(address && typeof address === 'object' && 'port' in address);

        socket = tls.connect({
            host: '127.0.0.1',
            port: (address as { port: number }).port,
            rejectUnauthorized: false,
            ALPNProtocols: ['h2'],
        });
        await once(socket, 'secureConnect');
        strictEqual(socket.alpnProtocol, 'h2');

        // A custom TLS implementation may expose negotiated ALPN without the
        // private completion flag used by this runtime's own TLSSocket.
        Reflect.set(socket, '_handshakeComplete', false);
        const activeSession = http2.connect(`https://127.0.0.1:${(address as { port: number }).port}`, {
            createConnection: () => socket,
        });
        session = activeSession;
        await once(activeSession, 'connect');

        const request = activeSession.request({ ':path': '/' });
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        await new Promise<void>((resolve, reject) => {
            request.once('end', resolve);
            request.once('error', reject);
        });
        strictEqual(Buffer.concat(chunks).toString(), 'preconnected');
    } finally {
        session?.destroy();
        socket?.destroy();
        await closeServer(server);
    }
});

Deno.test({
    name: 'http2: secure server close drains an active response',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const body = 'secure-h2-drain-' + 'x'.repeat(256 * 1024);
    const server = http2.createSecureServer({ cert, key, ALPNProtocols: ['h2'] });
    const streamReady = once<[{
        respond(headers: Record<string, unknown>): void;
        end(data?: string): void;
    }]>(server, 'stream');
    let session: http2.ClientHttp2Session | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        ok(address && typeof address === 'object' && 'port' in address);
        const port = (address as { port: number }).port;
        session = http2.connect(`https://127.0.0.1:${port}`, {
            rejectUnauthorized: false,
            ALPNProtocols: ['h2'],
        });
        await once(session, 'connect');

        const request = session.request({
            ':method': 'GET',
            ':path': '/drain',
            ':scheme': 'https',
            ':authority': `127.0.0.1:${port}`,
        });
        const chunks: Buffer[] = [];
        let responseHeaders = false;
        const ended = new Promise<void>((resolve, reject) => {
            request.once('response', () => { responseHeaders = true; });
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.once('end', resolve);
            request.once('error', reject);
        });

        const [stream] = await streamReady;
        stream.respond({ ':status': 200, 'content-length': String(Buffer.byteLength(body)) });
        await new Promise<void>(resolve => queueMicrotask(resolve));
        const goaway = once<[number, number, Buffer | null]>(session, 'goaway');
        const closeDone = new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
        const [code, lastStreamId, data] = await withTimeout(goaway, 3000, 'TLS GOAWAY delivery');
        strictEqual(code, 0);
        strictEqual(lastStreamId, request.id);
        strictEqual(data, null);
        strictEqual(session.goawayCode, code);
        strictEqual(session.goawayLastStreamID, lastStreamId);
        strictEqual(session.closed, true);
        strictEqual(session.destroyed, false);
        stream.end(body);

        await ended;
        strictEqual(responseHeaders, true);
        strictEqual(Buffer.concat(chunks).toString(), body);
        await closeDone;
    } finally {
        session?.destroy();
        await closeServer(server);
    }
});

Deno.test({
    name: 'http2: secure server updateSettings applies to future sessions only',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let optionReads = 0;
    let initialReads = 0;
    let updateReads = 0;
    const server = http2.createSecureServer({ cert, key, ALPNProtocols: ['h2'],
        get settings() {
            optionReads++;
            return { get maxConcurrentStreams() { return ++initialReads === 1 ? 7 : 70; } };
        },
    });
    strictEqual(optionReads, 1);
    strictEqual(initialReads, 1);
    let original: http2.ClientHttp2Session | undefined;
    let next: http2.ClientHttp2Session | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        ok(address && typeof address === 'object' && 'port' in address);
        const authority = `https://127.0.0.1:${address.port}`;
        const options = { rejectUnauthorized: false, ALPNProtocols: ['h2'] };
        original = http2.connect(authority, options);
        await once(original, 'remoteSettings');
        strictEqual(original.remoteSettings.maxConcurrentStreams, 7);
        server.updateSettings({ get maxConcurrentStreams() { return ++updateReads === 1 ? 13 : 130; } });
        strictEqual(updateReads, 1);
        next = http2.connect(authority, options);
        await once(next, 'remoteSettings');
        const ack = Promise.withResolvers<void>();
        original.ping(Buffer.alloc(8), error => error ? ack.reject(error) : ack.resolve());
        await ack.promise;
        strictEqual(original.remoteSettings.maxConcurrentStreams, 7);
        strictEqual(next.remoteSettings.maxConcurrentStreams, 13);
    } finally {
        original?.destroy();
        next?.destroy();
        await closeServer(server);
    }
});

Deno.test({
    name: 'http2: createSecureServer without key/cert fails closed',
    ignore: !h2Available(),
}, () => {
    throws(() => http2.createSecureServer({ key: 'only-key' }), /key and cert/i);
});

Deno.test({
    name: 'http2: createSecureServer fails closed when H2 gate forced missing',
}, () => {
    __forceH2Unavailable(true);
    try {
        ok(h2Available() === false);
        throws(() => http2.createSecureServer({ key: 'k', cert: 'c' }), /HTTP\/2|CNO_EMBED_EXT_H2|not available/i);
        throws(() => http2.connect('https://127.0.0.1:1', { rejectUnauthorized: false }), /HTTP\/2|CNO_EMBED_EXT_H2|not available/i);
    } finally {
        __forceH2Unavailable(false);
    }
});
