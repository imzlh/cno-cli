import { deepStrictEqual, strictEqual } from 'node:assert';
import { createServer } from 'node:http';
import { createServer as createRawServer } from '@cnojs/http/server';
import { encodeUtf8 } from '../_helpers/bytes.ts';
import { close, listen, readUntil, writeAll } from '../_helpers/http-connection.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const hostname = '127.0.0.1';
const lengthHead = 'POST / HTTP/1.1\r\nHost: local\r\nContent-Length: ';
const chunkedHead = 'POST / HTTP/1.1\r\nHost: local\r\nTransfer-Encoding: chunked\r\n\r\n1a\r\n';
const shortBody = lengthHead + '1000\r\n\r\n' + 'x'.repeat(400);
const missingTerminator = chunkedHead + 'y'.repeat(26) + '\r\n';
const fullBody = lengthHead + '400\r\n\r\n' + 'x'.repeat(400);

async function exchange<Result>(port: number, wire: string, complete: boolean, done: Promise<Result>): Promise<Result> {
    const connection = await Deno.connect({ hostname, port });
    try {
        await writeAll(connection, encodeUtf8(wire));
        const operation = complete ? readUntil(connection, '\r\n\r\n') : connection.closeWrite();
        const [response, result] = await withTimeout(Promise.all([operation, done]), 3000, 'HTTP exchange');
        if (complete) strictEqual(response?.split('\r\n', 1)[0], 'HTTP/1.1 200 OK');
        return result;
    } finally {
        connection.close();
    }
}

async function observeNode(wire: string, complete: boolean, listenForError = true) {
    const events: string[] = [];
    const closed = Promise.withResolvers<{
        complete: boolean; aborted: boolean; readableEnded: boolean; errored: boolean;
    }>();
    let bytes = 0;
    let errorCode: string | undefined;
    const server = createServer((request, response) => {
        request.on('data', (chunk: Uint8Array) => { bytes += chunk.byteLength; });
        request.on('end', () => {
            events.push('end');
            if (complete) response.end('ok');
        });
        request.on('aborted', () => events.push('aborted'));
        if (listenForError) {
            request.on('error', (error: NodeJS.ErrnoException) => {
                events.push('error');
                errorCode = error.code;
            });
        }
        request.on('close', () => {
            events.push('close');
            closed.resolve({
                complete: request.complete, aborted: request.aborted,
                readableEnded: request.readableEnded, errored: !!request.errored,
            });
        });
    });
    server.on('clientError', (_error, socket) => socket.destroy());
    const port = await listen(server);
    try {
        const state = await exchange(port, wire, complete, closed.promise);
        deepStrictEqual(state, { complete, aborted: !complete, readableEnded: complete, errored: !complete });
        return { bytes, events, errorCode };
    } finally {
        await close(server);
    }
}

for (const [name, wire, bytes, complete] of [
    ['short Content-Length', shortBody, 400, false],
    ['missing chunk terminator', missingTerminator, 26, false],
    ['partial chunk', chunkedHead + 'y'.repeat(10), 10, false],
    ['complete Content-Length', fullBody, 400, true],
    ['complete chunked', missingTerminator + '0\r\n\r\n', 26, true],
    ['bodyless GET', 'GET / HTTP/1.1\r\nHost: local\r\n\r\n', 0, true],
    ['empty POST', lengthHead + '0\r\n\r\n', 0, true],
] as const) {
    Deno.test('h1 truncation: node:http ' + name, async () => {
        deepStrictEqual(await observeNode(wire, complete), {
            bytes,
            events: complete ? ['end', 'close'] : ['aborted', 'error', 'close'],
            errorCode: complete ? undefined : 'ECONNRESET',
        });
    });
}

Deno.test('h1 truncation: no error listener still records the abort', async () => {
    deepStrictEqual(await observeNode(shortBody, false, false), {
        bytes: 400, events: ['aborted', 'close'], errorCode: undefined,
    });
});

for (const [name, wire, bytes, complete] of [
    ['short Content-Length', shortBody, 400, false],
    ['missing chunk terminator', missingTerminator, 26, false],
    ['complete Content-Length', fullBody, 400, true],
] as const) {
    Deno.test('h1 truncation: raw body ' + name, async () => {
        let received = 0;
        let errorCode: string | undefined;
        const finished = Promise.withResolvers<void>();
        const server = createRawServer(async (request, response) => {
            try {
                for (;;) {
                    const chunk = await request.body!();
                    if (chunk === null) break;
                    received += chunk.byteLength;
                }
            } catch (error) {
                errorCode = (error as NodeJS.ErrnoException).code ?? 'NO_CODE';
            }
            finished.resolve();
            if (complete) await response.end('ok');
        }, { hostname, port: 0 });
        server.listen();
        try {
            await server.acceptLoop();
            const address = server.address();
            if (!address || !('port' in address)) throw new Error('missing server address');
            await exchange(address.port, wire, complete, finished.promise);
            strictEqual(received, bytes);
            strictEqual(errorCode, complete ? undefined : 'ECONNRESET');
        } finally {
            await withTimeout(server.shutdown(), 3000, 'server shutdown');
        }
    });
}
