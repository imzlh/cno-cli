import { ok, strictEqual, throws } from 'node:assert';
import { createServer } from '@cnojs/http/server';
import { Server as SourceServer } from '../../http/src/server.ts';
import { HttpVersion } from '@cnojs/http/protocol';
import { withTimeout } from '../_helpers/timeout.ts';

const hostname = '127.0.0.1';

Deno.test('http server: backlog validates the native int range', () => {
    const create = (backlog: number) => new SourceServer(async () => {}, {
        hostname, port: 0, protocols: [HttpVersion.HTTP11], backlog,
    });
    for (const value of [-1, 1.5, NaN, Infinity, 0x8000_0000]) {
        throws(() => create(value), RangeError);
    }
    strictEqual(create(0).config.backlog, 0);
    strictEqual(create(0x7fff_ffff).config.backlog, 0x7fff_ffff);
});

Deno.test('http h1: maxHeaderSize counts request-line and field delimiters', async () => {
    let handled = false;
    const server = new SourceServer(async (_request, response) => {
        handled = true;
        await response.end('unexpected');
    }, { hostname, port: 0, protocols: [HttpVersion.HTTP11], maxHeaderSize: 32 });
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        connection = await Deno.connect({ hostname, port: address.port });
        const response = readToClose(connection);
        await connection.write(new TextEncoder().encode(
            'GET / HTTP/1.1\r\nHost: a\r\nX: b\r\n\r\n',
        ));
        const raw = await withTimeout(response, 1000, 'maxHeaderSize response');
        ok(raw.startsWith('HTTP/1.1 431'), raw);
        strictEqual(handled, false);
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test('http h1: maxHeaderSize counts exact field whitespace at the boundary', async () => {
    for (const [head, chunks, expectedHeader] of [
        ['GET / HTTP/1.1\r\nHost:a\r\n\r\n', ['GET / HTTP/1.1\r\nHost:a\r\n\r\n'], ['host', 'a']],
        ['GET / HTTP/1.1\r\nHost:   a\r\n\r\n', ['GET / HTTP/1.1\r\nHost: ', '  a\r\n\r\n'], ['host', 'a']],
        ['GET / HTTP/1.1\r\nHost:   a  \t\r\n\r\n', ['GET / HTTP/1.1\r\nHost: ', '  a  \t\r\n\r\n'], ['host', 'a  \t']],
        ['GET / HTTP/1.1\r\nX:\r\n\r\n', ['GET / HTTP/1.1\r\nX:', '\r\n\r\n'], ['x', '']],
        ['GET / HTTP/1.1\r\nX:   \r\n\r\n', ['GET / HTTP/1.1\r\nX:', '   \r\n\r\n'], ['x', '']],
        ['\r\n\r\nGET / HTTP/1.1\r\nHost:a\r\n\r\n', ['\r\n\r\n', 'GET / HTTP/1.1\r\nHost:a\r\n\r\n'], ['host', 'a']],
    ] as const) {
        const request = async (maxHeaderSize: number) => {
            let handled = false;
            let header: string | null = null;
            const server = new SourceServer(async (_request, response) => {
                handled = true;
                const [name] = expectedHeader;
                header = _request.headers.find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
                await response.end('ok');
            }, {
                hostname,
                port: 0,
                protocols: [HttpVersion.HTTP11],
                maxHeaderSize,
                maxRequestsPerConnection: 1,
            });
            let connection: Deno.TcpConn | undefined;
            try {
                server.listen();
                await server.acceptLoop();
                const address = server.address();
                ok(address && 'port' in address);
                connection = await Deno.connect({ hostname, port: address.port });
                const response = readToClose(connection);
                for (const chunk of chunks) await connection.write(new TextEncoder().encode(chunk));
                const raw = await withTimeout(response, 1000, 'header-size boundary response');
                return { raw, handled, header };
            } finally {
                connection?.close();
                await server.shutdown();
            }
        };

        const allowed = await request(new TextEncoder().encode(head).byteLength);
        ok(allowed.raw.startsWith('HTTP/1.1 200'), allowed.raw);
        strictEqual(allowed.handled, true);
        strictEqual(allowed.header, expectedHeader[1]);

        const rejected = await request(new TextEncoder().encode(head).byteLength - 1);
        ok(rejected.raw.startsWith('HTTP/1.1 431'), rejected.raw);
        strictEqual(rejected.handled, false);
    }
});

Deno.test('http h1: maxHeaderSize rejects an oversized incomplete head', async () => {
    let handled = false;
    const server = new SourceServer(async () => { handled = true; }, {
        hostname,
        port: 0,
        protocols: [HttpVersion.HTTP11],
        maxHeaderSize: 16,
    });
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        connection = await Deno.connect({ hostname, port: address.port });
        const response = readToClose(connection);
        await connection.write(new TextEncoder().encode('GET / HTTP/1.1\r\nX:'));
        const raw = await withTimeout(response, 1000, 'incomplete oversized request head');
        ok(raw.startsWith('HTTP/1.1 431'), raw);
        strictEqual(handled, false);
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test('http h1: split extension methods count and preserve their wire bytes', async () => {
    const head = 'M-SEARCH / HTTP/1.1\r\nHost:a\r\n\r\n';
    const wireBytes = new TextEncoder().encode(head).byteLength;
    const chunks = ['M-', 'SEAR', 'CH / HTTP/1.1\r\nHost:a\r\n\r\n'];
    const request = async (maxHeaderSize: number) => {
        let method = '';
        let handled = false;
        const server = new SourceServer(async (request, response) => {
            method = request.method;
            handled = true;
            await response.end('ok');
        }, {
            hostname,
            port: 0,
            protocols: [HttpVersion.HTTP11],
            maxHeaderSize,
            maxRequestsPerConnection: 1,
        });
        let connection: Deno.TcpConn | undefined;
        try {
            server.listen();
            await server.acceptLoop();
            const address = server.address();
            ok(address && 'port' in address);
            connection = await Deno.connect({ hostname, port: address.port });
            const response = readToClose(connection);
            for (const chunk of chunks) await connection.write(new TextEncoder().encode(chunk));
            const raw = await withTimeout(response, 1000, 'extension method response');
            return { raw, method, handled };
        } finally {
            connection?.close();
            await server.shutdown();
        }
    };

    const allowed = await request(wireBytes);
    ok(allowed.raw.startsWith('HTTP/1.1 200'), allowed.raw);
    strictEqual(allowed.method, 'M-SEARCH');
    strictEqual(allowed.handled, true);

    const rejected = await request(wireBytes - 1);
    ok(rejected.raw.startsWith('HTTP/1.1 431'), rejected.raw);
    strictEqual(rejected.handled, false);
});

async function readToClose(connection: Deno.TcpConn): Promise<string> {
    const decoder = new TextDecoder();
    const buffer = new Uint8Array(4096);
    let result = '';
    for (;;) {
        const length = await connection.read(buffer);
        if (length === null) return result;
        result += decoder.decode(buffer.subarray(0, length), { stream: true });
    }
}

Deno.test({ name: 'http h1: headersTimeout closes an incomplete request head', timeout: 10000 }, async () => {
    let handled = false;
    const server = createServer(async () => { handled = true; }, {
        hostname,
        port: 0,
        headersTimeout: 120,
        requestTimeout: 1500,
    });
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        connection = await Deno.connect({ hostname, port: address.port });
        const response = readToClose(connection);
        await connection.write(new TextEncoder().encode('GET / HTTP/1.1\r\nHost:'));
        const raw = await withTimeout(response, 1000, 'incomplete request head');
        ok(raw.startsWith('HTTP/1.1 408 Request Timeout'), raw);
        ok(raw.toLowerCase().includes('content-length: 0'), raw);
        strictEqual(handled, false);
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test({ name: 'http h1: headersTimeout does not restart during a delayed body', timeout: 10000 }, async () => {
    const server = createServer(async (request, response) => {
        while (request.body && await request.body() !== null) {}
        await response.end('complete');
    }, {
        hostname,
        port: 0,
        headersTimeout: 120,
        requestTimeout: 1500,
    });
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        connection = await Deno.connect({ hostname, port: address.port });
        const response = readToClose(connection);
        await connection.write(new TextEncoder().encode(
            'POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\nConnection: close\r\n\r\n',
        ));
        await new Promise(resolve => setTimeout(resolve, 220));
        await connection.write(new TextEncoder().encode('d'));
        await new Promise(resolve => setTimeout(resolve, 220));
        await connection.write(new TextEncoder().encode('ata'));
        ok((await withTimeout(response, 2000, 'request body after headers timeout window')).startsWith('HTTP/1.1 200'));
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test({ name: 'http h1: requestTimeout returns 408 for an incomplete body', timeout: 10000 }, async () => {
    let handled = false;
    const server = createServer(async request => {
        handled = true;
        while (request.body && await request.body() !== null) {}
    }, {
        hostname,
        port: 0,
        headersTimeout: 1000,
        requestTimeout: 120,
    });
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        connection = await Deno.connect({ hostname, port: address.port });
        const response = readToClose(connection);
        await connection.write(new TextEncoder().encode(
            'POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhe',
        ));
        const raw = await withTimeout(response, 1000, 'incomplete request body');
        ok(raw.startsWith('HTTP/1.1 408 Request Timeout'), raw);
        ok(raw.toLowerCase().includes('content-length: 0'), raw);
        strictEqual(handled, true);
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test({ name: 'http h1: a complete pipelined Upgrade stops its request deadline while waiting for output', timeout: 10000 }, async () => {
    const events: string[] = [];
    const server = createServer(async (request, response) => {
        if (request.url === '/first') {
            await new Promise(resolve => setTimeout(resolve, 250));
            await response.writeHead(200, 'OK', [['Content-Length', '5']]);
            await response.end('first');
            events.push('finished');
            return;
        }
        events.push(request.url);
        await response.writeHead(101, 'Switching Protocols', [['Connection', 'Upgrade'], ['Upgrade', 'echo']]);
        response.upgrade().close();
    }, { hostname, port: 0, requestTimeout: 120 });
    server.onH1Connection = connection => { connection.pipelining = true; };
    server.onH1Timeout = (_connection, kind) => { events.push(kind); return false; };
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        connection = await Deno.connect({ hostname, port: server.config.port });
        await connection.write(new TextEncoder().encode(
            'GET /first HTTP/1.1\r\nHost: local\r\n\r\n' +
            'GET /echo HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n',
        ));
        const raw = await withTimeout(readToClose(connection), 2000, 'pipelined Upgrade');
        strictEqual(events.join(','), 'finished,/echo');
        ok(raw.startsWith('HTTP/1.1 200 OK\r\n'), raw);
        ok(raw.includes('\r\n\r\nfirstHTTP/1.1 101 Switching Protocols\r\n'), raw);
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test({ name: 'http h1: the final allowed pipelined request survives a fragmented head', timeout: 10000 }, async () => {
    const secondStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const requests: string[] = [];
    const server = new SourceServer(async (request, response) => {
        requests.push(request.url);
        if (request.url === '/first') await releaseFirst.promise;
        await response.writeHead(200, 'OK', [['Content-Length', '5']]);
        await response.end(request.url.slice(1));
    }, { hostname, port: 0, maxRequestsPerConnection: 2 });
    server.onH1Connection = connection => {
        connection.pipelining = true;
        const handleRequest = connection.handleRequest.bind(connection);
        let started = 0;
        connection.handleRequest = (handler, onStart, onBodyComplete) => handleRequest(handler, () => {
            onStart?.();
            if (++started === 2) secondStarted.resolve();
        }, onBodyComplete);
    };
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        connection = await Deno.connect({ hostname, port: server.config.port });
        const encoder = new TextEncoder();
        await connection.write(encoder.encode(
            'GET /first HTTP/1.1\r\nHost: local\r\n\r\n' +
            'GET /final HTTP/1.1\r\nHost: loc',
        ));
        await withTimeout(secondStarted.promise, 1000, 'fragmented final request start');
        releaseFirst.resolve();
        const buffer = new Uint8Array(4096);
        const decoder = new TextDecoder();
        let first = '';
        while (!first.endsWith('\r\n\r\nfirst')) {
            const length = await withTimeout(connection.read(buffer), 1000, 'first pipelined response');
            ok(length !== null, first);
            first += decoder.decode(buffer.subarray(0, length));
        }
        ok(first.startsWith('HTTP/1.1 200 OK\r\n'), first);
        strictEqual(first.toLowerCase().includes('connection: close'), false, first);
        strictEqual(requests.join(','), '/first');
        await connection.write(encoder.encode('al\r\n\r\n'));
        const last = await withTimeout(readToClose(connection), 1000, 'final pipelined response');
        ok(last.startsWith('HTTP/1.1 200 OK\r\n'), last);
        ok(last.toLowerCase().includes('connection: close\r\n'), last);
        ok(last.endsWith('\r\n\r\nfinal'), last);
        strictEqual(requests.join(','), '/first,/final');
    } finally {
        releaseFirst.resolve();
        connection?.close();
        await server.shutdown();
    }
});

Deno.test({ name: 'http h1: upload timeout releases backpressure to observe EOF behind stalled output', timeout: 10000 }, async () => {
    const release = Promise.withResolvers<void>();
    const timedOut = Promise.withResolvers<{ kind: string; blocked: boolean }>();
    const requests: string[] = [];
    const server = new SourceServer(async request => {
        requests.push(request.url);
        if (request.body) await request.body();
        await release.promise;
    }, { hostname, port: 0, requestTimeout: 500 });
    server.onH1Connection = connection => { connection.pipelining = true; };
    server.onH1Timeout = (connection, kind) => {
        timedOut.resolve({ kind, blocked: !!Reflect.get(connection, 'requestBody')?.drain });
        return false;
    };
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        connection = await Deno.connect({ hostname, port: server.config.port });
        await connection.write(new TextEncoder().encode(
            'GET /first HTTP/1.1\r\nHost: local\r\n\r\n' +
            'POST /upload HTTP/1.1\r\nHost: local\r\nContent-Length: 2100000\r\n\r\n',
        ));
        const body = new Uint8Array((1 << 20) + 65536);
        for (let sent = 0; sent < body.byteLength;) sent += await connection.write(body.subarray(sent));
        const timeout = await withTimeout(timedOut.promise, 2000, 'backpressured upload timeout');
        strictEqual(timeout.kind, 'request');
        strictEqual(timeout.blocked, true, 'the upload must reach its body high-water mark before timing out');
        strictEqual(requests.join(','), '/first,/upload');
        strictEqual(server.connectionCount, 1, 'the timeout response is still ordered behind the first handler');
        connection.close();
        connection = undefined;
        await withTimeout(server.whenConnectionsClosed(), 1000, 'backpressured upload disconnect');
        strictEqual(server.connectionCount, 0);
    } finally {
        connection?.close();
        await server.shutdown();
        release.resolve();
    }
});

Deno.test({ name: 'http h1: keep-alive timeout closes without a second response', timeout: 10000 }, async () => {
    const server = createServer(async (_request, response) => {
        await response.end('complete');
    }, { hostname, port: 0, keepAliveTimeout: 120, requestTimeout: 1500 });
    let connection: Deno.TcpConn | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        connection = await Deno.connect({ hostname, port: address.port });
        const response = readToClose(connection);
        await connection.write(new TextEncoder().encode('GET / HTTP/1.1\r\nHost: local\r\n\r\n'));
        const raw = await withTimeout(response, 1000, 'keep-alive idle close');
        ok(raw.startsWith('HTTP/1.1 200'), raw);
        strictEqual(raw.split('HTTP/1.1 ').length - 1, 1, raw);
        ok(raw.includes('complete'), raw);
    } finally {
        connection?.close();
        await server.shutdown();
    }
});
