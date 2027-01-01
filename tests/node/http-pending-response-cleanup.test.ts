import { ok, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { close, listen, readUntil, writeAll } from '../_helpers/http-connection';
import { withTimeout } from '../_helpers/timeout';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const encode = (value: string) => new TextEncoder().encode(value);

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('HTTP connection cleanup timeout');
        await delay(5);
    }
}

function retainedConnections(server: Server): number {
    const core = Reflect.get(server, '_httpServer');
    return core.connectionCount;
}

function connectionCount(server: Server): Promise<number> {
    let returned = false;
    const count = new Promise<number>((resolve, reject) => server.getConnections((error, value) => {
        if (error) { reject(error); return; }
        try { strictEqual(returned, true, 'connection count callback must be asynchronous'); }
        catch (error) { reject(error); return; }
        resolve(value);
    }));
    returned = true;
    return count;
}

for (const cleanup of ['idle', 'all', 'socket'] as const) {
    Deno.test({ name: `http: ${cleanup} cleanup closes a keep-alive connection after its response detached`, timeout: 10000 }, async () => {
        let accepted: import('node:net').Socket | undefined;
        const server = createServer((request, response) => {
            accepted = request.socket;
            response.end('ready');
        });
        const port = await listen(server);
        const conn = await Deno.connect({ hostname: '127.0.0.1', port });
        try {
            await writeAll(conn, encode('GET / HTTP/1.1\r\nHost: local\r\n\r\n'));
            await readUntil(conn, 'ready');
            const core = Reflect.get(server, '_httpServer');
            await waitFor(() => [...core.connections].every(connection => connection.isIdle));
            ok(accepted);
            strictEqual(accepted.destroyed, false);
            if (cleanup === 'idle') server.closeIdleConnections();
            else if (cleanup === 'all') server.closeAllConnections();
            else accepted.destroy();
            strictEqual(await conn.read(new Uint8Array(1024)), null);
            await waitFor(() => accepted!.destroyed && retainedConnections(server) === 0);
        } finally {
            try { conn.close(); } catch { /* Already closed. */ }
            await close(server);
        }
    });
}

Deno.test({ name: 'http: request timeouts follow the active exchange and survive partial headers', timeout: 10000 }, async () => {
    const events: string[] = [];
    let accepted: import('node:net').Socket | undefined;
    const server = createServer({ keepAliveTimeout: 2500, keepAliveTimeoutBuffer: 75 }, (request, response) => {
        accepted = request.socket;
        events.push(`${request.url}:${request.socket.timeout}`);
        if (request.url === '/first') {
            response.setTimeout(10000, () => events.push('stale'));
            response.end('FIRST');
        } else {
            request.setTimeout(10000, () => events.push('request'));
            response.setTimeout(10000, () => events.push('response'));
            request.socket.emit('timeout');
            request.resume();
            request.once('end', () => response.end('SECOND'));
        }
    });
    server.setTimeout(5000, () => events.push('server'));
    const port = await listen(server);
    const conn = await Deno.connect({ hostname: '127.0.0.1', port });
    try {
        await writeAll(conn, encode('GET /first HTTP/1.1\r\nHost: local\r\n\r\n'));
        ok(/keep-alive: timeout=2\r\n/i.test(await readUntil(conn, 'FIRST')));
        const [connection] = Reflect.get(server, '_httpServer').connections;
        await waitFor(() => connection.isIdle);
        strictEqual(accepted?.timeout, 2575);
        await writeAll(conn, encode('POST /second HTTP/1.1\r\nHost: local'));
        await waitFor(() => !connection.isIdle);
        strictEqual(accepted?.timeout, 5000);
        server.closeIdleConnections();
        await writeAll(conn, encode('\r\nContent-Length: 2\r\n\r\nok'));
        await withTimeout(readUntil(conn, 'SECOND'), 2000);
        strictEqual(events.join(','), '/first:5000,/second:5000,request,response,server');
    } finally {
        conn.close();
        await close(server);
    }
});

Deno.test({ name: 'http: Upgrade and CONNECT transfer buffered bytes to head exactly once', timeout: 10000 }, async () => {
    const server = createServer();
    const port = await listen(server);
    try {
        for (const [event, request] of [
            ['upgrade', 'GET / HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: echo'],
            ['connect', 'CONNECT local:443 HTTP/1.1'],
        ]) {
            const client = await Deno.connect({ hostname: '127.0.0.1', port });
            const accepted = once(server, event);
            try {
                await writeAll(client, encode(request + '\r\nHost: local\r\n\r\n\0first'));
                const [, socket, head] = await withTimeout(accepted, 2000, event);
                try {
                    ok(Buffer.isBuffer(head));
                    strictEqual(head.toString(), '\0first');
                    const next = once(socket, 'data');
                    await writeAll(client, encode('second'));
                    strictEqual(String((await withTimeout(next, 2000, event))[0]), 'second');
                } finally {
                    socket.destroy();
                }
            } finally {
                client.close();
            }
        }
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'http: force cleanup owns partial requests before and after close while preserving upgrades', timeout: 10000 }, async () => {
    let upgradedSocket: import('node:net').Socket | undefined;
    let requests = 0;
    const server = createServer(() => { requests++; });
    server.on('upgrade', (_request, socket) => {
        upgradedSocket = socket;
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
        socket.pipe(socket);
    });
    const port = await listen(server);
    let upgraded: Deno.TcpConn | undefined;
    let partial: Deno.TcpConn | undefined;
    let closing: Promise<void> | undefined;
    try {
        upgraded = await Deno.connect({ hostname: '127.0.0.1', port });
        await writeAll(upgraded, encode('GET / HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n'));
        await readUntil(upgraded, '\r\n\r\n');
        for (const closeListener of [false, true]) {
            const core = Reflect.get(server, '_httpServer');
            partial = await Deno.connect({ hostname: '127.0.0.1', port });
            await writeAll(partial, encode('GET /unfinished HTTP/1.1\r\nHost: local'));
            await waitFor(() => [...core.connections].some(connection =>
                !connection.isUpgraded && connection.requestInProgress));
            strictEqual(await connectionCount(server), 2, 'partial requests and upgrades both count');
            if (closeListener) {
                closing = new Promise<void>((resolve, reject) => {
                    server.close(error => error ? reject(error) : resolve());
                });
            }
            server.closeAllConnections();
            await waitFor(() => core.connectionCount === 1);
            strictEqual(await connectionCount(server), 1, 'the upgrade remains owned after force cleanup');
            strictEqual(await partial.read(new Uint8Array(1024)), null);
            partial.close();
            partial = undefined;
            strictEqual(server.listening, !closeListener);
            ok(upgradedSocket);
            strictEqual(upgradedSocket.destroyed, false);
            const message = closeListener ? 'after-close' : 'still-listening';
            await writeAll(upgraded, encode(message));
            strictEqual(await readUntil(upgraded, message), message);
        }
        const reopened = await listen(server);
        partial = await Deno.connect({ hostname: '127.0.0.1', port: reopened });
        await writeAll(partial, encode('GET /reopened HTTP/1.1\r\nHost: local'));
        const current = Reflect.get(server, '_httpServer');
        await waitFor(() => [...current.connections].some(connection => connection.requestInProgress));
        strictEqual(await connectionCount(server), 2, 'relisten counts current and draining connections once');
        server.closeAllConnections();
        await waitFor(() => current.connectionCount === 0);
        strictEqual(await connectionCount(server), 1);
        strictEqual(requests, 0, 'incomplete headers must never dispatch a request');
    } finally {
        try { partial?.close(); } catch { /* already closed */ }
        try { upgraded?.close(); } catch { /* already closed */ }
        upgradedSocket?.destroy();
        if (server.listening) await close(server);
        await closing;
    }
});

Deno.test({ name: 'http: maxConnections includes upgraded sockets from a draining listener', timeout: 10000 }, async () => {
    const server = createServer();
    server.maxConnections = 1;
    let upgradedSocket: import('node:net').Socket | undefined;
    server.on('upgrade', (_request, socket) => {
        upgradedSocket = socket;
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
        socket.pipe(socket);
    });
    await listen(server);
    let upgraded: Deno.TcpConn | undefined;
    let excess: Deno.TcpConn | undefined;
    let admitted: Deno.TcpConn | undefined;
    let updatedLimitExcess: Deno.TcpConn | undefined;
    try {
        upgraded = await Deno.connect({ hostname: '127.0.0.1', port: server.address()!.port });
        await writeAll(upgraded, encode('GET / HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n'));
        await readUntil(upgraded, '\r\n\r\n');
        strictEqual(server.connections, 1);

        server.close();
        const port = await listen(server);
        const dropped = once(server, 'drop');
        excess = await Deno.connect({ hostname: '127.0.0.1', port });
        const buffer = new Uint8Array(1);
        const [[info], read] = await withTimeout(Promise.all([dropped, excess.read(buffer)]), 2000, 'relisten connection cap');
        ok(info.localPort === port);
        strictEqual(read, null);
        strictEqual(server.connections, 1);

        server.maxConnections = 2;
        admitted = await Deno.connect({ hostname: '127.0.0.1', port });
        await writeAll(admitted, encode('GET /active HTTP/1.1\r\nHost: local'));
        const current = Reflect.get(server, '_httpServer');
        await waitFor(() => current.connectionCount === 1);
        strictEqual(server.connections, 2);
        const updatedLimitDrop = once(server, 'drop');
        updatedLimitExcess = await Deno.connect({ hostname: '127.0.0.1', port });
        const updatedLimitBuffer = new Uint8Array(1);
        const [[updatedInfo], updatedRead] = await withTimeout(
            Promise.all([updatedLimitDrop, updatedLimitExcess.read(updatedLimitBuffer)]),
            2000,
            'updated relisten connection cap',
        );
        ok(updatedInfo.localPort === port);
        strictEqual(updatedRead, null);
        strictEqual(server.connections, 2);
    } finally {
        try { updatedLimitExcess?.close(); } catch { /* already closed */ }
        try { admitted?.close(); } catch { /* already closed */ }
        try { excess?.close(); } catch { /* already closed */ }
        try { upgraded?.close(); } catch { /* already closed */ }
        upgradedSocket?.destroy();
        if (server.listening) await close(server);
    }
});

for (const mode of ['GET', 'POST', 'SSE'] as const) {
    Deno.test({ name: `http: disconnect releases an idle ${mode} response`, timeout: 10000 }, async () => {
        let ready = false;
        let responseClosed = false;
        const server = createServer({ requestTimeout: 100, keepAliveTimeout: 100 }, (req, res) => {
            res.once('close', () => { responseClosed = true; });
            if (mode === 'POST') {
                req.resume();
                req.once('end', () => { ready = true; });
            } else if (mode === 'SSE') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('data: ready\n\n');
                ready = true;
            } else {
                ready = true;
            }
        });
        const port = await listen(server);
        const conn = await Deno.connect({ hostname: '127.0.0.1', port });
        try {
            const request = mode === 'POST'
                ? 'POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\n\r\nbody'
                : 'GET / HTTP/1.1\r\nHost: local\r\n\r\n';
            await writeAll(conn, encode(request));
            await waitFor(() => ready);
            if (mode === 'SSE') await readUntil(conn, 'data: ready\n\n');
            // The response remains valid after the upload deadline expires.
            await delay(150);
            strictEqual(responseClosed, false);
            conn.close();
            await waitFor(() => responseClosed && retainedConnections(server) === 0);
        } finally {
            try { conn.close(); } catch { /* already closed */ }
            await close(server);
        }
    });
}

Deno.test({ name: 'http: disconnect releases core tracking despite an unresolved async handler', timeout: 10000 }, async () => {
    let ready = false;
    const server = createServer(() => {
        ready = true;
        return new Promise<void>(() => {});
    });
    const port = await listen(server);
    const conn = await Deno.connect({ hostname: '127.0.0.1', port });
    try {
        await writeAll(conn, encode('GET / HTTP/1.1\r\nHost: local\r\n\r\n'));
        await waitFor(() => ready);
        conn.close();
        await waitFor(() => retainedConnections(server) === 0);
    } finally {
        try { conn.close(); } catch { /* already closed */ }
        await close(server);
    }
});

Deno.test({ name: 'http: response read-ahead preserves a pipelined upload with bounded buffering', timeout: 10000 }, async () => {
    let releaseFirst: (() => void) | undefined;
    let secondRequestStarted: (() => void) | undefined;
    const started = new Promise<void>(resolve => { secondRequestStarted = resolve; });
    let uploaded = 0;
    let sum = 0;
    const server = createServer((req, res) => {
        if (req.url === '/first') {
            releaseFirst = () => res.end('FIRST');
            return;
        }
        secondRequestStarted?.();
        req.on('data', (data: Uint8Array) => {
            uploaded += data.byteLength;
            for (const byte of data) sum += byte;
        });
        req.once('end', () => res.end('SECOND'));
    });
    const port = await listen(server);
    const conn = await Deno.connect({ hostname: '127.0.0.1', port });
    let send: Promise<void> | undefined;
    try {
        await writeAll(conn, encode('GET /first HTTP/1.1\r\nHost: local\r\n\r\n'));
        await waitFor(() => !!releaseFirst);
        const size = 2 * 1024 * 1024;
        await writeAll(conn, encode(`POST /second HTTP/1.1\r\nHost: local\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`));
        send = writeAll(conn, new Uint8Array(size).fill(65));
        send.catch(() => {});
        await withTimeout(started, 1000, 'pipelined request dispatch');
        strictEqual(uploaded <= size, true, 'the pipelined upload must not overrun its framing');
        releaseFirst!();
        await send;
        const received = await readUntil(conn, 'SECOND');
        ok(received.includes('FIRST'), received);
        strictEqual(uploaded, size);
        strictEqual(sum, size * 65);
    } finally {
        try { conn.close(); } catch { /* already closed */ }
        await send?.catch(() => {});
        await close(server);
    }
});
