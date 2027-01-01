import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { promiseHooks } from 'node:v8';
import { Server } from '../../http/src/server.ts';
import { TcpSocket } from '../../http/src/socket.ts';
import type { SocketTransport } from '../../http/src/socket.ts';
import { h1, H1ServerConnection } from '../../http/src/h1.ts';
import { ALPN, HttpVersion, type ProtocolConnection } from '../../http/src/protocol.ts';
import { H2Connection, H2Stream } from '../../http/src/h2.ts';
import { h2Available, requireH2 } from '../../http/src/h2-native.ts';
import { concatBytes } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const nativeError = import.meta.use('error');

Deno.test('http server: failed startup releases its listener and preserves retry ownership', () => {
    const blocker = new Server(() => {}, { hostname: '127.0.0.1', port: 0 });
    const server = new Server(() => {}, { hostname: '127.0.0.1', port: 0 });
    blocker.listen();
    const tcpPrototype = Object.getPrototypeOf(Reflect.get(blocker, 'listener'));
    const originalBind = tcpPrototype.bind;
    let candidate: CModuleStreams.TCP | undefined;
    try {
        server.config.port = blocker.config.port;
        tcpPrototype.bind = function (this: CModuleStreams.TCP, address: { ip: string; port: number }, flags?: number) {
            candidate = this;
            return originalBind.call(this, address, flags);
        };
        throws(() => server.listen(), { name: 'IOError', code: nativeError.errno.EADDRINUSE });
        strictEqual(Reflect.get(server, 'listener'), null);
        strictEqual(Reflect.get(server, 'listening'), false);
        const failed = candidate;
        ok(failed);
        throws(() => failed.fileno);

        server.config.port = 0;
        server.listen();
        const active = Reflect.get(server, 'listener');
        ok(active);
        ok(server.config.port > 0);
        const descriptor = active.fileno;
        throws(() => server.listen(), /already listening/);
        strictEqual(Reflect.get(server, 'listener'), active);
        strictEqual(active.fileno, descriptor);
    } finally {
        tcpPrototype.bind = originalBind;
        server.close();
        blocker.close();
    }
});

Deno.test('http server: accepts an already-owned transport without listening', async () => {
    const request = new TextEncoder().encode('GET /owned HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n');
    const output: Uint8Array[] = [];
    let delivered = false;
    const transport = {
        onread() {},
        startRead() {},
        stopRead() {},
        async read(buffer: Uint8Array) {
            if (delivered) return 0;
            delivered = true;
            buffer.set(request);
            return request.byteLength;
        },
        async write(buffer: Uint8Array) { output.push(buffer.slice()); return buffer.byteLength; },
        close() {},
    } as unknown as SocketTransport;
    const server = new Server(async (_req, res) => { await res.end('owned-ok'); }, {
        port: 0, protocols: [HttpVersion.HTTP11],
    });
    try {
        await server.acceptTransport(new TcpSocket(transport));
        const wireBytes = new Uint8Array(output.reduce((size, chunk) => size + chunk.byteLength, 0));
        let offset = 0;
        for (const chunk of output) {
            wireBytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        const wire = new TextDecoder().decode(wireBytes);
        ok(wire.startsWith('HTTP/1.1 200'), wire);
        ok(wire.includes('\r\n8\r\nowned-ok\r\n'), wire);
        strictEqual(server.connectionCount, 0);
    } finally {
        server.close();
    }
});

Deno.test('http server: external transports honor maxConnections before protocol setup', async () => {
    let closed = 0;
    let dropped = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        async read() { return 0; },
        async write() { return 0; },
        close() { closed++; },
    } as unknown as SocketTransport;
    const server = new Server(() => {}, { port: 0, maxConnections: 0 });
    server.onConnectionDrop = () => { dropped++; };
    try {
        await server.acceptTransport(new TcpSocket(transport));
        strictEqual(closed, 1);
        strictEqual(dropped, 1);
        strictEqual(server.connectionCount, 0);
    } finally {
        server.close();
    }
});

Deno.test('http server: shared configuration controls H1 pipelining', async () => {
    for (const configured of [undefined, false] as const) {
        const request = new TextEncoder().encode('GET /pipeline HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n');
        let delivered = false;
        let enabled: boolean | undefined;
        const transport = {
            onread() {}, startRead() {}, stopRead() {},
            async read(buffer: Uint8Array) {
                if (delivered) return 0;
                delivered = true;
                buffer.set(request);
                return request.byteLength;
            },
            async write() { return 0; },
            close() {},
        } as unknown as SocketTransport;
        const server = new Server(async (_request, response) => { await response.end('ok'); }, {
            port: 0,
            protocols: [HttpVersion.HTTP11],
            ...(configured === undefined ? {} : { pipelining: configured }),
        });
        server.onH1Connection = connection => { enabled = connection.pipelining; };
        try {
            await server.acceptTransport(new TcpSocket(transport));
            strictEqual(enabled, configured ?? true);
        } finally {
            server.close();
        }
    }
});

Deno.test('http server: listener protocol negotiation uses its startup snapshot', () => {
    const protocols = [HttpVersion.HTTP11];
    const server = new Server(() => {}, { hostname: '127.0.0.1', port: 0, protocols });
    try {
        server.listen();
        protocols.push(HttpVersion.HTTP2);
        server.config.protocols.splice(0, 1, HttpVersion.HTTP2);
        const negotiate = Reflect.get(server, 'negotiateProtocol') as
            (alpn: string | undefined, secure: boolean) => HttpVersion | null;
        strictEqual(negotiate.call(server, ALPN.HTTP11, false), HttpVersion.HTTP11);
        strictEqual(negotiate.call(server, ALPN.HTTP2, false), null);
        deepStrictEqual(server.effectiveProtocols, [HttpVersion.HTTP11]);
    } finally {
        server.close();
    }
});

Deno.test('http server: graceful drain closes partial H1 heads independently of pipelining', async () => {
    for (const pipelining of [false, true]) {
        const request = new TextEncoder().encode('GET /partial HTTP/1.1\r\nHost:');
        const reading = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<number>();
        let delivered = false;
        let transportCloses = 0;
        let dispatched = 0;
        const transport = {
            onread() {}, startRead() {}, stopRead() {},
            async read(buffer: Uint8Array) {
                if (delivered) {
                    reading.resolve();
                    return closed.promise;
                }
                delivered = true;
                buffer.set(request);
                return request.byteLength;
            },
            async write() { return 0; },
            close() { transportCloses++; closed.resolve(0); },
        } as unknown as SocketTransport;
        const server = new Server(() => { dispatched++; }, {
            port: 0, protocols: [HttpVersion.HTTP11], pipelining,
            requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0,
        });
        const serving = server.acceptTransport(new TcpSocket(transport));
        try {
            await withTimeout(reading.promise, 1000, 'incomplete H1 request read');
            const connectionsClosed = server.whenConnectionsClosed();
            await withTimeout(server.closeGracefully(), 1000, `H1 drain with pipelining=${pipelining}`);
            await Promise.all([serving, connectionsClosed]);
            strictEqual(dispatched, 0);
            strictEqual(transportCloses, 1);
            strictEqual(server.connectionCount, 0);
        } finally {
            await server.shutdown();
            await serving;
        }
    }
});

Deno.test('http server: observer exceptions close rejected connections and release drain waiters', async () => {
    const failure = new Error('connection observer failed');
    let transportCloses = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        async read() { return 0; },
        async write() { return 0; },
        close() { transportCloses++; },
    } as unknown as SocketTransport;
    const server = new Server(() => {}, { port: 0, protocols: [HttpVersion.HTTP11] });
    let drained: Promise<void> | undefined;
    server.onConnectionChange = count => {
        if (count === 1) {
            drained = server.whenConnectionsClosed();
            throw failure;
        }
    };
    try {
        await rejects(server.acceptTransport(new TcpSocket(transport), true), error => error === failure);
        ok(drained);
        await withTimeout(drained, 1000, 'observer-failed transport cleanup');
        strictEqual(transportCloses, 1);
        strictEqual(server.connectionCount, 0);
    } finally {
        server.close();
    }
});

Deno.test('http server: observer exception after protocol acceptance destroys that connection', async () => {
    const failure = new Error('active observer failed');
    let transportCloses = 0;
    let changes = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        async read() { return 0; },
        async write() { return 0; },
        close() { transportCloses++; },
    } as unknown as SocketTransport;
    const server = new Server(() => {}, { port: 0, protocols: [HttpVersion.HTTP11] });
    server.onConnectionChange = () => {
        changes++;
        if (changes === 2) throw failure;
    };
    try {
        await rejects(server.acceptTransport(new TcpSocket(transport), true), error => error === failure);
        strictEqual(changes, 3);
        strictEqual(transportCloses, 1);
        strictEqual(server.connectionCount, 0);
    } finally {
        server.close();
    }
});

Deno.test('http server: connection-drop observer exceptions stay on the returned promise', async () => {
    const failure = new Error('connection-drop observer failed');
    let transportCloses = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        async read() { return 0; },
        async write() { return 0; },
        close() { transportCloses++; },
    } as unknown as SocketTransport;
    const server = new Server(() => {}, { port: 0, maxConnections: 0 });
    server.onConnectionDrop = () => { throw failure; };
    try {
        await rejects(server.acceptTransport(new TcpSocket(transport)), error => error === failure);
        strictEqual(transportCloses, 1);
        strictEqual(server.connectionCount, 0);
    } finally {
        server.close();
    }
});

Deno.test('http server: batch shutdown finishes sibling cleanup before reporting its first failure', async () => {
    for (const operation of ['close', 'shutdown', 'drain', 'escalate', 'close-all', 'close-idle'] as const) {
        for (const failure of [undefined, new Error('first close failure')]) {
            const secondary = new Error('later close failure');
            const release = Promise.withResolvers<void>();
            const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
            const escalating = operation === 'escalate';
            let dispatched = 0;
            let transportCloses = 0;
            let listenerCloses = 0;
            let graceful: Promise<void> | undefined;
            const server = new Server(async () => {
                ready[dispatched++]!.resolve();
                await release.promise;
            }, { port: 0, protocols: [HttpVersion.HTTP11], requestTimeout: 0, keepAliveTimeout: 0 });
            const serving = ready.map((signal, index) => {
                const closed = Promise.withResolvers<number>();
                let delivered = false;
                const transport = {
                    onread() {}, startRead() {}, stopRead() {},
                    async read(buffer: Uint8Array) {
                        if (escalating && !delivered) {
                            delivered = true;
                            const request = new TextEncoder().encode(`GET /${index} HTTP/1.1\r\nHost: local\r\n\r\n`);
                            buffer.set(request);
                            return request.byteLength;
                        }
                        if (!escalating) signal.resolve();
                        return closed.promise;
                    },
                    async write(buffer: Uint8Array) { return buffer.byteLength; },
                    close() { transportCloses++; closed.resolve(0); },
                } as unknown as SocketTransport;
                return server.acceptTransport(new TcpSocket(transport));
            });
            const listener = { close() {
                listenerCloses++;
                if (!escalating) throw failure;
            } };
            try {
                await withTimeout(Promise.all(ready.map(signal => signal.promise)), 1000, `${operation} connections ready`);
                Reflect.set(server, 'listener', listener);
                Reflect.set(server, 'listening', true);
                const connectionsClosed = server.whenConnectionsClosed();
                server.onConnectionChange = count => { throw count === 1 ? failure : secondary; };
                if (escalating) graceful = server.closeGracefully();
                let threw = false;
                let observed: unknown;
                try {
                    if (operation === 'close') server.close();
                    else if (operation === 'drain') await server.closeGracefully();
                    else if (operation === 'close-all') server.closeAllConnections();
                    else if (operation === 'close-idle') server.closeIdleConnections();
                    else await server.shutdown();
                } catch (error) {
                    threw = true;
                    observed = error;
                }
                strictEqual(threw, true, operation);
                strictEqual(observed, failure, operation);
                await withTimeout(Promise.all([...serving, connectionsClosed, graceful]), 1000, `${operation} cleanup`);
                strictEqual(server.connectionCount, 0, operation);
                strictEqual(transportCloses, 2, operation);
                const stopped = operation !== 'close-all' && operation !== 'close-idle';
                strictEqual(listenerCloses, stopped ? 1 : 0, operation);
                strictEqual(Reflect.get(server, 'listener'), stopped ? null : listener, operation);
                strictEqual(Reflect.get(server, 'listening'), !stopped, operation);
            } finally {
                server.onConnectionChange = undefined;
                Reflect.set(server, 'listener', null);
                release.resolve();
                await server.shutdown();
                await Promise.all(serving);
            }
        }
    }
});

Deno.test({
    name: 'http server: H2 close observer failures cannot strand accepted transport completion',
    ignore: !h2Available(),
    timeout: 5000,
}, async () => {
    for (const failure of [undefined, new Error('H2 close observer failed')]) {
        const ready = Promise.withResolvers<void>();
        let transportCloses = 0;
        const transport = {
            onread() {},
            startRead() { ready.resolve(); },
            stopRead() {},
            async read() { return 0; },
            async write(bytes: Uint8Array) { return bytes.byteLength; },
            close() { transportCloses++; },
        } as unknown as SocketTransport;
        const server = new Server(() => {}, { port: 0, protocols: [HttpVersion.HTTP2] });
        const serving = server.acceptTransport(new TcpSocket(transport));
        try {
            await withTimeout(ready.promise, 1000, 'accepted H2 transport ready');
            const [connection] = Reflect.get(server, 'connections') as Set<H2Connection>;
            ok(connection instanceof H2Connection);
            const connectionsClosed = server.whenConnectionsClosed();
            server.onConnectionChange = count => {
                strictEqual(count, 0);
                throw failure;
            };
            let threw = false;
            let observed: unknown;
            try {
                connection.destroy();
            } catch (error) {
                threw = true;
                observed = error;
            }
            strictEqual(threw, true);
            strictEqual(observed, failure);
            await withTimeout(Promise.all([serving, connectionsClosed]), 1000, 'accepted H2 transport completion');
            strictEqual(connection.isClosed(), true);
            strictEqual(server.connectionCount, 0);
            strictEqual(transportCloses, 1);
        } finally {
            server.onConnectionChange = undefined;
            await server.shutdown();
        }
    }
});

Deno.test('http server: secure accepted transports skip the core handshake', async () => {
    const request = new TextEncoder().encode('GET /secure-owned HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n');
    const output: Uint8Array[] = [];
    let delivered = false;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        async read(buffer: Uint8Array) {
            if (delivered) return 0;
            delivered = true;
            buffer.set(request);
            return request.byteLength;
        },
        async write(buffer: Uint8Array) { output.push(buffer.slice()); return buffer.byteLength; },
        close() {},
    } as unknown as SocketTransport;
    const socket = new TcpSocket(transport);
    Object.defineProperty(socket, 'alpnProtocol', { value: 'http/1.1' });
    let mappedAddress: string | undefined;
    const server = new Server(async (req, res) => {
        mappedAddress = 'ip' in req.connection.remoteAddress ? req.connection.remoteAddress.ip : undefined;
        await res.end('secure-owned-ok');
    }, {
        port: 0, protocols: [HttpVersion.HTTP11],
    });
    server.onRequestConnection = (_socket, _connection, fallback) => ({
        ...fallback,
        remoteAddress: { ip: 'mapped', port: 443 },
    });
    try {
        await server.acceptTransport(socket, true);
        const wireBytes = new Uint8Array(output.reduce((size, chunk) => size + chunk.byteLength, 0));
        let offset = 0;
        for (const chunk of output) {
            wireBytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        const wire = new TextDecoder().decode(wireBytes);
        ok(wire.startsWith('HTTP/1.1 200'), wire);
        ok(wire.includes('secure-owned-ok'), wire);
        strictEqual(mappedAddress, 'mapped');
    } finally {
        server.close();
    }
});

Deno.test('http h1: timeout observer can take ownership of timeout handling', async () => {
    let closed = 0;
    let observed: string | undefined;
    const socket = {
        onReadable() {}, stopReading() {},
        async read() { return null; },
        async write() {},
        close() { closed++; },
    } as unknown as TcpSocket;
    const connection = new H1ServerConnection(socket, false);
    connection.setTimeoutObserver(kind => { observed = kind; return true; });
    await connection.timeoutRequest('headers');
    strictEqual(observed, 'headers');
    strictEqual(closed, 0);
    connection.close();
});

Deno.test({ name: 'http h2: owners receive buffered TLS and synchronous transport input exactly once', ignore: !h2Available() }, async () => {
    for (const secure of [false, true]) {
        const native = requireH2();
        const client = new native.Session(false);
        const input: Uint8Array[] = [];
        const output: Uint8Array[] = [];
        client.onsend = bytes => input.push(bytes.slice());
        client.request([
            [':method', 'GET'], [':path', '/buffered'], [':scheme', secure ? 'https' : 'http'], [':authority', 'local'],
        ], true);
        let pending: Uint8Array | null = concatBytes(input);
        let readStarts = 0;
        let transportCloses = 0;
        let requests = 0;
        let path = '';
        const transport = {
            onread: null as unknown as SocketTransport['onread'],
            startRead() {
                readStarts++;
                if (!secure && pending) {
                    const bytes = pending;
                    pending = null;
                    this.onread(bytes, undefined);
                }
            },
            stopRead() {},
            read: async () => 0,
            async write(bytes: Uint8Array) { output.push(bytes.slice()); return bytes.byteLength; },
            close() { transportCloses++; },
        } as SocketTransport;
        const socket = new TcpSocket(transport);
        if (secure) {
            let encrypted: ArrayBuffer | null = null;
            socket.sslPipe = {
                alpnProtocol: 'h2',
                read() {
                    const bytes = pending;
                    pending = null;
                    return bytes?.buffer ?? null;
                },
                write(bytes: Uint8Array) { encrypted = bytes.slice().buffer; return bytes.byteLength; },
                getOutput() { const bytes = encrypted; encrypted = null; return bytes; },
                shutdown() {},
            } as unknown as CModuleSSL.Pipe;
        }
        const handled = Promise.withResolvers<void>();
        const server = new Server(async (request, response) => {
            requests++;
            path = request.url;
            await response.end('first-response');
            handled.resolve();
        }, { port: 0, protocols: [HttpVersion.HTTP2] });
        const serving = server.acceptTransport(socket, secure);
        try {
            await withTimeout(handled.promise, 1000, secure ? 'buffered TLS request' : 'synchronous request');
            const [connection] = Reflect.get(server, 'connections') as Set<H2Connection>;
            connection.start();
            connection.start();
            strictEqual(requests, 1);
            strictEqual(path, '/buffered');
            strictEqual(readStarts, 1);
            strictEqual(server.connectionCount, 1);
            const complete = Promise.withResolvers<void>();
            let status = '';
            let body = '';
            client.onsend = () => {};
            client.onstream = (_id, headers) => { status = headers.find(([name]) => name === ':status')?.[1] ?? ''; };
            client.ondata = (_id, bytes) => { body += new TextDecoder().decode(bytes); };
            client.onframe = (type, streamId, flags) => {
                if (streamId === 1 && (type === native.constants.DATA || type === native.constants.HEADERS) && (flags & 1)) complete.resolve();
            };
            for (const bytes of output) client.receive(bytes);
            await withTimeout(complete.promise, 1000, 'first response completion');
            strictEqual(status, '200');
            strictEqual(body, 'first-response');
            strictEqual(requests, 1);
        } finally {
            server.close();
            await withTimeout(serving, 1000, 'accepted H2 transport cleanup');
            client.destroy();
        }
        strictEqual(server.connectionCount, 0);
        strictEqual(transportCloses, 1);
    }
});

Deno.test({ name: 'http h2: input activation cannot restart a closed connection or retain a failed reader', ignore: !h2Available() }, () => {
    for (const fails of [false, true]) {
        const fault = new Error('reader startup failed');
        let starts = 0;
        let transportCloses = 0;
        let connectionCloses = 0;
        let failures = 0;
        const transport = {
            onread: null as unknown as SocketTransport['onread'],
            startRead() { starts++; throw fault; },
            stopRead() {},
            read: async () => 0,
            write: async () => 0,
            close() { transportCloses++; },
        } as SocketTransport;
        const socket = new TcpSocket(transport);
        const connection = new H2Connection(socket, true, false);
        connection.on({
            onError(error) { strictEqual(error, fault); failures++; },
            onClose() { connectionCloses++; },
        });
        try {
            strictEqual(starts, 0);
            if (fails) throws(() => connection.start(), error => error === fault);
            else connection.destroy();
            connection.start();
            connection.start();
            strictEqual(connection.isClosed(), true);
            strictEqual(socket.closed, true);
            strictEqual(transport.onread, null);
            strictEqual(starts, fails ? 1 : 0);
            strictEqual(failures, fails ? 1 : 0);
            strictEqual(transportCloses, 1);
            strictEqual(connectionCloses, 1);
        } finally {
            connection.destroy();
        }
    }
});

Deno.test('http server: relisten after a completed drain resets acceptance state', async () => {
    const server = new Server(() => {}, { hostname: '127.0.0.1', port: 0 });
    try {
        server.listen();
        await server.closeGracefully();
        strictEqual(Reflect.get(server, 'draining'), false);

        server.listen();
        strictEqual(server.address()?.ip, '127.0.0.1');
    } finally {
        server.close();
    }
});

for (const fail of [false, true]) {
    Deno.test({ name: `http h2: output ${fail ? 'failure rejects completion after native close' : 'completion and graceful drain wait for transport writes'}`, ignore: !h2Available() }, async () => {
        const gate = Promise.withResolvers<void>();
        const submitted = Promise.withResolvers<void>();
        const written: Uint8Array[] = [];
        const fault = Object.assign(new Error('transport write failed'), { code: 'EPIPE' });
        let closed = false;
        let terminal = 0;
        let settled = false;
        let output: Promise<void> | undefined;
        const transport = {
            onReadable() {},
            async write(bytes: Uint8Array) {
                await gate.promise;
                if (fail) throw fault;
                ok(!closed, 'graceful close must preserve queued writes');
                written.push(bytes.slice());
            },
            close() { closed = true; },
            destroy() { closed = true; },
        } as unknown as TcpSocket;
        const connection = new H2Connection(transport, true, false);
        const client = new (requireH2().Session)(false);
        client.onsend = bytes => connection.receive(bytes);
        connection.onStreamOpen = stream => {
            stream.whenClosed(() => { if (!stream.localComplete) terminal++; });
            stream.respond([[':status', '200']]);
            const data = stream.sendData(new TextEncoder().encode('tail-response'), true);
            void data.catch(() => {});
            output = stream.waitForLocalEnd();
            void output.then(() => { settled = true; }, () => { settled = true; });
            submitted.resolve();
        };
        connection.start();
        try {
            client.request([
                [':method', 'GET'], [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
            ], true);
            await submitted.promise;
            connection.beginDrain();
            await Promise.resolve();
            await Promise.resolve();
            strictEqual(settled, false);
            strictEqual(closed, false);
            gate.resolve();
            if (fail) {
                await rejects(output!, error => error === fault);
                strictEqual(terminal, 1, 'write failure must still reach a natively closed stream');
            } else {
                await output;
                for (let turn = 0; turn < 100 && !closed; turn++) await Promise.resolve();
                strictEqual(closed, true, 'drain must finish after writes settle');
                strictEqual(terminal, 0);
                let body = '';
                let ended = false;
                client.ondata = (_id, bytes, end) => { body += new TextDecoder().decode(bytes); ended ||= end; };
                client.onsend = () => {};
                for (const bytes of written) client.receive(bytes);
                strictEqual(body, 'tail-response');
                strictEqual(ended, true);
            }
        } finally {
            gate.resolve();
            connection.destroy();
            client.destroy();
        }
    });
}

Deno.test({ name: 'http h2: bodyless client HEADERS completion survives synchronous native flush', ignore: !h2Available() }, async () => {
    const gate = Promise.withResolvers<void>();
    const socket = { onReadable() {}, write: () => gate.promise, close() {}, destroy() {} } as unknown as TcpSocket;
    const connection = new H2Connection(socket, false, false);
    connection.start();
    try {
        const stream = connection.request([
            [':method', 'GET'], [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
        ], true);
        strictEqual(stream.localEnded, true);
        strictEqual(stream.localComplete, false);
        const complete = stream.waitForLocalEnd();
        gate.resolve();
        await complete;
        strictEqual(stream.localComplete, true);
    } finally {
        gate.resolve();
        connection.destroy();
    }
});

Deno.test({ name: 'http h2: reentrant header conversion preserves native stream identities', ignore: !h2Available() }, () => {
    const transport = {
        onReadable() {},
        async write() {},
        close() {},
        destroy() {},
    } as unknown as TcpSocket;
    const connection = new H2Connection(transport, false, false);
    connection.start();
    let nested: H2Stream | undefined;
    let entered = false;
    const path = [':path', '/outer'] as unknown as [string, string];
    Object.defineProperty(path, 1, {
        get() {
            if (!entered) {
                entered = true;
                nested = connection.request([
                    [':method', 'GET'], [':path', '/nested'], [':scheme', 'http'], [':authority', 'local'],
                ], true);
            }
            return '/outer';
        },
    });
    try {
        const outer = connection.request([
            [':method', 'GET'], path, [':scheme', 'http'], [':authority', 'local'],
        ], true);
        strictEqual(nested?.id, 1);
        strictEqual(outer.id, 3);
        strictEqual(connection.getStream(1), nested);
        strictEqual(connection.getStream(3), outer);
    } finally {
        connection.destroy();
    }
});

Deno.test({ name: 'http h2: destroying during header conversion does not return a stream', ignore: !h2Available() }, () => {
    const transport = {
        onReadable() {},
        async write() {},
        close() {},
        destroy() {},
    } as unknown as TcpSocket;
    const connection = new H2Connection(transport, false, false);
    connection.start();
    const method: [string, string] = [':method', 'GET'];
    Object.defineProperty(method, 1, {
        get() {
            connection.destroy();
            return 'GET';
        },
    });
    try {
        throws(() => connection.request([
            method, [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
        ], true), { code: 'ERR_HTTP2_INVALID_SESSION' });
        strictEqual(connection.isClosed(), true);
    } finally {
        connection.destroy();
    }
});

Deno.test({ name: 'http h2: fatal protocol input still closes a connection during drain', ignore: !h2Available() }, async () => {
    const native = requireH2();
    const transportCloses = { count: 0 };
    const client = new native.Session(false);
    const transport = {
        onReadable() {},
        async write(bytes: Uint8Array) { client.receive(bytes); },
        close() { transportCloses.count++; },
        destroy() { transportCloses.count++; },
    } as unknown as TcpSocket;
    const connection = new H2Connection(transport, true, false);
    const opened = Promise.withResolvers<H2Stream>();
    connection.onStreamOpen = stream => opened.resolve(stream);
    client.onsend = bytes => connection.receive(bytes);
    connection.start();
    const errors: Error[] = [];
    connection.on({ onError: error => errors.push(error) });
    try {
        client.request([
            [':method', 'GET'], [':path', '/'], [':scheme', 'http'], [':authority', 'local'],
        ], false);
        const stream = await withTimeout(opened.promise, 1000, 'H2 active stream before drain');
        connection.beginDrain();
        connection.receive(new Uint8Array([0, 0, 0, native.constants.DATA, 0, 0, 0, 0, 3]));
        strictEqual(connection.isClosed(), true);
        strictEqual(transportCloses.count, 1);
        strictEqual(errors.length, 1);
        strictEqual(errors[0]?.code, 'ERR_HTTP2_SESSION_ERROR');
        await rejects(stream.readMessage(), { code: 'ERR_HTTP2_SESSION_ERROR' });
    } finally {
        connection.destroy();
        client.destroy();
    }
});

for (const mode of ['close', 'shutdown', 'escalate', 'shutdown-before-inflight'] as const) {
    Deno.test(`http server: ${mode} closes a transport still in its handshake`, async () => {
        const server = new Server(() => {}, { port: 0 });
        let listenerClosed = false;
        const listener = {
            onconnection: null as unknown as CModuleStreams.Stream['onconnection'],
            close() { listenerClosed = true; },
        };
        Reflect.set(server, 'listener', listener);
        Reflect.set(server, 'listening', true);
        Reflect.set(server, 'sslContext', {});
        await server.acceptLoop();

        let resolveRead: (size: number) => void = () => {};
        let readStarted = false;
        let transportCloses = 0;
        const transport = {
            onread() {},
            startRead() {},
            stopRead() {},
            read: () => new Promise<number>(resolve => { resolveRead = resolve; readStarted = true; }),
            write: async () => 0,
            close() { transportCloses++; resolveRead(0); },
        } as SocketTransport;

        const originalHandshake = TcpSocket.prototype.serverHandshake;
        let handshake: Promise<void> | undefined;
        TcpSocket.prototype.serverHandshake = function () {
            return handshake = this.read().then(() => {
                throw Object.assign(new Error('handshake closed'), { code: 'ECONNRESET' });
            });
        };
        let connectionDone: Promise<void> | undefined;
        let reentrantDrain: Promise<void> | undefined;
        let stopInit: (() => void) | undefined;
        if (mode === 'shutdown-before-inflight') {
            stopInit = promiseHooks.onInit(() => {
                if (!readStarted) return;
                stopInit!();
                strictEqual(server.connectionCount, 1);
                strictEqual(handshake, undefined);
                connectionDone = server.whenConnectionsClosed();
                reentrantDrain = server.shutdown();
            });
        }
        try {
            listener.onconnection(undefined, transport as CModuleStreams.Stream);
            if (mode === 'shutdown-before-inflight') {
                ok(reentrantDrain, 'shutdown must run before the handshake returns its promise');
                strictEqual(transportCloses, 1, 'force shutdown must close the pending read immediately');
                await reentrantDrain;
            } else {
                strictEqual(transportCloses, 0);
                strictEqual(server.connectionCount, 1);
                let connectionsClosed = false;
                connectionDone = server.whenConnectionsClosed().then(() => { connectionsClosed = true; });
                await Promise.resolve();
                strictEqual(connectionsClosed, false);
                if (mode === 'close') server.close();
                else {
                    const graceful = mode === 'escalate' ? server.closeGracefully() : undefined;
                    const drained = server.shutdown();
                    strictEqual(transportCloses, 1, 'force shutdown must close the pending read immediately');
                    await drained;
                    if (graceful) await graceful;
                }
            }
            strictEqual(listenerClosed, true);
            strictEqual(transportCloses, 1);
            ok(connectionDone);
            await connectionDone;
            strictEqual(server.connectionCount, 0);
            await rejects(handshake!, { code: 'ECONNRESET' });
        } finally {
            stopInit?.();
            TcpSocket.prototype.serverHandshake = originalHandshake;
            transport.close();
            server.close();
        }
    });
}

Deno.test('http server: a late accept after close releases its transport', async () => {
    const server = new Server(() => {}, { port: 0 });
    const listener = {
        onconnection: null as unknown as CModuleStreams.Stream['onconnection'],
        close() {},
    };
    Reflect.set(server, 'listener', listener);
    Reflect.set(server, 'listening', true);
    await server.acceptLoop();
    server.close();

    let closed = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        read: async () => 0, write: async () => 0,
        close() { closed++; },
    } as unknown as CModuleStreams.Stream;
    listener.onconnection(undefined, transport);
    strictEqual(closed, 1);
});

Deno.test('http server: maxConnections includes transports in protocol handshake', async () => {
    const server = new Server(() => {}, { port: 0, maxConnections: 1 });
    const listener = {
        onconnection: null as unknown as CModuleStreams.Stream['onconnection'],
        close() {},
    };
    Reflect.set(server, 'listener', listener);
    Reflect.set(server, 'listening', true);
    Reflect.set(server, 'sslContext', {});
    await server.acceptLoop();

    let rejectHandshake: ((error: Error) => void) | undefined;
    let firstClosed = 0;
    const first = {
        onread() {}, startRead() {}, stopRead() {},
        read: async () => 0,
        write: async () => 0,
        close() {
            firstClosed++;
            rejectHandshake?.(Object.assign(new Error('handshake closed'), { code: 'ECONNRESET' }));
        },
    } as unknown as CModuleStreams.Stream;
    let secondClosed = 0;
    const second = {
        onread() {}, startRead() {}, stopRead() {},
        read: async () => 0, write: async () => 0,
        close() { secondClosed++; },
    } as unknown as CModuleStreams.Stream;

    const originalHandshake = TcpSocket.prototype.serverHandshake;
    TcpSocket.prototype.serverHandshake = function () {
        return new Promise<void>((_resolve, reject) => { rejectHandshake = reject; });
    };
    try {
        listener.onconnection(undefined, first);
        strictEqual(Reflect.get(server, 'pendingConnections').size, 1);
        server.closeAllConnections();
        strictEqual(server.connectionCount, 1);
        listener.onconnection(undefined, second);
        strictEqual(secondClosed, 1);
    } finally {
        TcpSocket.prototype.serverHandshake = originalHandshake;
        server.close();
        strictEqual(firstClosed, 1);
    }
});

Deno.test('http server: graceful drain waits for an unresolved handshake', async () => {
    const server = new Server(() => {}, { port: 0 });
    const listener = {
        onconnection: null as unknown as CModuleStreams.Stream['onconnection'],
        close() {},
    };
    Reflect.set(server, 'listener', listener);
    Reflect.set(server, 'listening', true);
    Reflect.set(server, 'sslContext', {});
    await server.acceptLoop();

    const handshake = Promise.withResolvers<void>();
    let transportClosed = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        read: async () => 0, write: async () => 0,
        close() { transportClosed++; },
    } as unknown as CModuleStreams.Stream;
    const originalHandshake = TcpSocket.prototype.serverHandshake;
    TcpSocket.prototype.serverHandshake = function () { return handshake.promise; };
    try {
        listener.onconnection(undefined, transport);
        strictEqual(server.connectionCount, 1);
        const closed = server.whenConnectionsClosed();
        const drained = server.closeGracefully();
        let closedEarly = false;
        let drainedEarly = false;
        void closed.then(() => { closedEarly = true; });
        void drained.then(() => { drainedEarly = true; });
        await Promise.resolve();
        strictEqual(closedEarly, false);
        strictEqual(drainedEarly, false);
        strictEqual(transportClosed, 1);
        strictEqual(server.hasConnections, true);
        strictEqual(server.connectionCount, 1);
        handshake.resolve();
        await Promise.all([closed, drained]);
        strictEqual(server.connectionCount, 0);
    } finally {
        TcpSocket.prototype.serverHandshake = originalHandshake;
        server.close();
    }
});

Deno.test('http server: a protocol accepted during close is released before serving requests', async () => {
    const server = new Server(() => { throw new Error('closed server cannot serve requests'); }, { port: 0 });
    const listener = {
        onconnection: null as unknown as CModuleStreams.Stream['onconnection'],
        close() {},
    };
    Reflect.set(server, 'listener', listener);
    Reflect.set(server, 'listening', true);
    await server.acceptLoop();

    const originalAccept = h1.server.accept;
    let accept: (connection: ProtocolConnection) => void = () => {};
    h1.server.accept = () => new Promise(resolve => { accept = resolve; });
    let protocolCloses = 0;
    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
    const connection = {
        close() { protocolCloses++; resolveClosed(); },
    } as unknown as ProtocolConnection;
    const transport = {
        onread() {}, startRead() {}, stopRead() {}, close() {},
        read: async () => 0, write: async () => 0,
    } as unknown as CModuleStreams.Stream;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        listener.onconnection(undefined, transport);
        server.close();
        accept(connection);
        await Promise.race([
            closed,
            new Promise<void>((_, reject) => {
                timer = setTimeout(() => reject(new Error('protocol connection was retained after close')), 1000);
            }),
        ]);
        strictEqual(protocolCloses, 1);
    } finally {
        clearTimeout(timer);
        h1.server.accept = originalAccept;
        server.close();
    }
});

Deno.test({ name: 'http server: H2 shutdown before loop listeners releases connection and resources', ignore: !h2Available() }, async () => {
    const server = new Server(() => { throw new Error('closed server cannot serve requests'); }, {
        port: 0, protocols: [HttpVersion.HTTP2],
    });
    const listener = {
        onconnection: null as unknown as CModuleStreams.Stream['onconnection'],
        close() {},
    };
    Reflect.set(server, 'listener', listener);
    Reflect.set(server, 'listening', true);
    await server.acceptLoop();

    let transportCloses = 0;
    const transport = {
        onread() {}, startRead() {}, stopRead() {},
        read: async () => 0, write: async () => 0,
        close() { transportCloses++; },
    } as unknown as CModuleStreams.Stream;
    const completed = Promise.withResolvers<void>();
    let connection: H2Connection | undefined;
    let beforeLoop = false;
    let countAfterShutdown = -1;
    const stopInit = promiseHooks.onInit(() => {
        if (server.connectionCount !== 1 || Reflect.get(server, 'pendingConnections').size !== 0) return;
        stopInit();
        connection = [...Reflect.get(server, 'connections')][0];
        beforeLoop = connection!.onStreamOpen === null;
        const closed = server.whenConnectionsClosed();
        const drained = server.shutdown();
        countAfterShutdown = server.connectionCount;
        void Promise.all([closed, drained]).then(() => completed.resolve(), completed.reject);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        listener.onconnection(undefined, transport);
        await Promise.race([
            completed.promise,
            new Promise<void>((_, reject) => {
                timer = setTimeout(() => reject(new Error('H2 shutdown retained connection or resources')), 1000);
            }),
        ]);
        ok(connection instanceof H2Connection);
        strictEqual(beforeLoop, true);
        strictEqual(countAfterShutdown, 0);
        strictEqual(server.connectionCount, 0);
        strictEqual(connection.isClosed(), true);
        strictEqual(transportCloses, 1);
    } finally {
        stopInit();
        clearTimeout(timer);
        server.close();
    }
});
