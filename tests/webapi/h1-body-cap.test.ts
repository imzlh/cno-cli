import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, type HttpRequest, type RequestHandler } from '@cnojs/http/server';
import { concatBytes, encodeUtf8 } from '../_helpers/bytes.ts';
import { readUntil, writeAll } from '../_helpers/http-connection.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const hostname = '127.0.0.1';
const MiB = 1024 * 1024;
const limit = 16 * MiB;
const payload = new Uint8Array(64 * 1024).fill(0x61);
const frame = concatBytes([encodeUtf8(payload.length.toString(16) + '\r\n'), payload, encodeUtf8('\r\n')]);

async function exchange(handler: RequestHandler, run: (connection: Deno.TcpConn) => Promise<void>): Promise<void> {
    const server = createServer(handler, { hostname, port: 0 });
    server.listen();
    try {
        await server.acceptLoop();
        const address = server.address();
        if (!address || !('port' in address)) throw new Error('missing server address');
        const connection = await Deno.connect({ hostname, port: address.port });
        try {
            await withTimeout(run(connection), 15000, 'HTTP/1 upload');
        } finally {
            connection.close();
        }
    } finally {
        await withTimeout(server.shutdown(), 3000, 'server shutdown');
    }
}

async function upload(connection: Deno.TcpConn, total: number, chunked = false): Promise<void> {
    const framing = chunked ? 'Transfer-Encoding: chunked' : 'Content-Length: ' + total;
    await writeAll(connection, encodeUtf8('POST / HTTP/1.1\r\nHost: local\r\n' + framing + '\r\n\r\n'));
    for (let sent = 0; sent < total; sent += payload.length) {
        await writeAll(connection, chunked ? frame : payload);
    }
    if (chunked) await writeAll(connection, encodeUtf8('0\r\n\r\n'));
}

async function drain(request: HttpRequest, slow = false): Promise<number> {
    let received = 0;
    let nextPause = 2 * MiB;
    for (;;) {
        const chunk = await request.body!();
        if (chunk === null) return received;
        received += chunk.byteLength;
        if (slow && received >= nextPause) {
            await delay(10);
            nextPause += 2 * MiB;
        }
    }
}

for (const chunked of [false, true]) {
    const framing = chunked ? 'chunked' : 'Content-Length';
    Deno.test({ name: 'h1 body cap: ignored ' + framing + ' upload closes and rejects late reads', timeout: 25000 }, async () => {
        let ignored: HttpRequest | undefined;
        await exchange(async (request, response) => {
            ignored = request;
            await response.end('IGNORED');
        }, async connection => {
            const before = Deno.memoryUsage().rss;
            await rejects(upload(connection, 96 * MiB, chunked), error =>
                error instanceof Deno.errors.ConnectionReset || error instanceof Deno.errors.BrokenPipe
                || error instanceof Deno.errors.ConnectionAborted || error instanceof Deno.errors.NotConnected,
                'server must close before accepting 96 MiB of unread data');
            ok(ignored?.body);
            await rejects(ignored.body(), {
                code: 'ERR_HTTP_REQUEST_BODY_TOO_LARGE',
                message: 'request body exceeds ' + limit + ' buffered bytes',
            });
            const growth = Deno.memoryUsage().rss - before;
            if (before > 0) ok(growth < 56 * MiB, 'RSS grew by ' + growth + ' bytes');
        });
    });
}

for (const slow of [false, true]) {
    const consumer = slow ? 'slow' : 'draining';
    Deno.test({ name: 'h1 body cap: ' + consumer + ' consumer streams past the cap', timeout: 25000 }, async () => {
        const total = slow ? 24 * MiB : 48 * MiB;
        await exchange(async (request, response) => {
            const received = await drain(request, slow);
            await response.end('bytes=' + received + '!');
        }, async connection => {
            await upload(connection, total);
            await readUntil(connection, 'bytes=' + total + '!');
        });
    });
}

Deno.test({ name: 'h1 body cap: a full unread budget does not carry over to the next request', timeout: 25000 }, async () => {
    const requests: HttpRequest[] = [];
    await exchange(async (request, response) => {
        requests.push(request);
        await response.end('accepted=' + requests.length);
    }, async connection => {
        await upload(connection, limit);
        await readUntil(connection, 'accepted=1');
        await upload(connection, payload.length);
        await readUntil(connection, 'accepted=2');
        strictEqual(requests.length, 2);
        deepStrictEqual(await Promise.all(requests.map(request => drain(request))), [limit, payload.length]);
    });
});
