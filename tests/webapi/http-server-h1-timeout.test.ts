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
