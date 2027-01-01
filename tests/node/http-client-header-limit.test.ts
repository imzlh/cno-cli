import { ok, strictEqual } from 'node:assert';
import * as http from 'node:http';
import * as net from 'node:net';
import { close as tcpClose } from '../_helpers/network';
import { withTimeout } from '../_helpers/timeout';

async function listen(server: net.Server): Promise<number> {
    return await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
}

async function responseFromWire(wire: string, maxHeaderSize: number, splitAt?: number): Promise<{ status?: number; error?: Error & { code?: string } }> {
    const peer = net.createServer(socket => {
        socket.once('data', () => {
            if (splitAt === undefined) {
                socket.end(wire);
                return;
            }
            socket.write(wire.slice(0, splitAt));
            setTimeout(() => socket.end(wire.slice(splitAt)), 5);
        });
    });
    const port = await listen(peer);
    try {
        return await withTimeout(new Promise(resolve => {
            const request = http.request({ host: '127.0.0.1', port, agent: false, maxHeaderSize }, response => {
                response.resume();
                response.once('end', () => resolve({ status: response.statusCode }));
            });
            request.once('error', error => resolve({ error }));
            request.end();
        }), 3000, 'response header boundary');
    } finally {
        await tcpClose(peer);
    }
}

async function connectResponseFromWire(
    wire: string,
    maxHeaderSize: number,
    endAfterWrite = false,
    splitAt?: number,
): Promise<{ status?: number; largeHeader?: string; head?: string; error?: Error & { code?: string } }> {
    let peerSocket: net.Socket | undefined;
    const peer = net.createServer(socket => {
        peerSocket = socket;
        socket.once('data', () => {
            if (splitAt === undefined) {
                socket.write(wire);
                if (endAfterWrite) socket.end();
            } else {
                socket.write(wire.slice(0, splitAt));
                setTimeout(() => {
                    socket.write(wire.slice(splitAt));
                    if (endAfterWrite) socket.end();
                }, 5);
            }
        });
    });
    const port = await listen(peer);
    try {
        return await withTimeout(new Promise(resolve => {
            const request = http.request({
                host: '127.0.0.1',
                port,
                method: 'CONNECT',
                path: 'target.example:443',
                agent: false,
                maxHeaderSize,
            });
            request.once('connect', (response, socket, head) => {
                const result = {
                    status: response.statusCode,
                    largeHeader: response.headers['x-large'],
                    head: head.toString(),
                };
                socket.destroy();
                resolve(result);
            });
            request.once('error', error => resolve({ error }));
            request.end();
        }), 3000, 'CONNECT response header boundary');
    } finally {
        peerSocket?.destroy();
        await tcpClose(peer);
    }
}

Deno.test({ name: 'http client: maxHeaderSize limits response headers and can be raised', timeout: 10000 }, async () => {
    const peer = net.createServer(socket => {
        let replied = false;
        socket.on('data', () => {
            if (replied) return;
            replied = true;
            socket.end(`HTTP/1.1 200 OK\r\nX-Large: ${'x'.repeat(20_000)}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
        });
    });
    const port = await listen(peer);
    try {
        const requestResponse = (maxHeaderSize?: number) => new Promise<{ status?: number; error?: Error & { code?: string } }>(resolve => {
            const request = http.request({
                host: '127.0.0.1',
                port,
                agent: false,
                ...(maxHeaderSize === undefined ? {} : { maxHeaderSize }),
            }, response => {
                response.resume();
                response.once('end', () => resolve({ status: response.statusCode }));
            });
            request.once('error', error => resolve({ error }));
            request.end();
        });

        const limited = await withTimeout(requestResponse(), 3000, 'default response header limit');
        strictEqual(limited.error?.code, 'HPE_HEADER_OVERFLOW');
        ok(!limited.status, 'oversized response must not reach the response callback');

        const raised = await withTimeout(requestResponse(65_536), 3000, 'raised response header limit');
        strictEqual(raised.status, 200);
        strictEqual(raised.error, undefined);
    } finally {
        await tcpClose(peer);
    }
});

Deno.test({ name: 'http client: maxHeaderSize counts exact response wire bytes across chunks', timeout: 15000 }, async () => {
    for (const [statusLine, field] of [
        ['HTTP/1.1 200 OK', 'X:'],
        ['HTTP/1.1 200 OK', 'X:   '],
        ['HTTP/1.1 200 OK', 'X:a'],
        ['HTTP/1.1 200 OK', 'X:   alpha  '],
        ['HTTP/1.1 200', 'X:a'],
        ['\r\n\r\nHTTP/1.1 200 OK', 'X:a'],
    ]) {
        const head = `${statusLine}\r\n${field}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n`;
        const wire = `${head}ok`;
        const exactSize = Buffer.byteLength(head);
        const splitAt = head.indexOf(':') + 1;

        const accepted = await responseFromWire(wire, exactSize, splitAt);
        strictEqual(accepted.status, 200, `${JSON.stringify(field)} at exact wire size ${exactSize}`);
        strictEqual(accepted.error, undefined);

        const rejected = await responseFromWire(wire, exactSize - 1, splitAt);
        strictEqual(rejected.error?.code, 'HPE_HEADER_OVERFLOW', `${JSON.stringify(field)} one byte over limit`);
        strictEqual(rejected.status, undefined);
    }
});

Deno.test({ name: 'http client: informational response header budgets reset before final response', timeout: 10000 }, async () => {
    const informational = `HTTP/1.1 103 Early Hints\r\nX-Hint:   ${'w'.repeat(64)}  \r\n\r\n`;
    const final = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n';
    const wire = `${informational}${final}ok`;
    const maxHeaderSize = Buffer.byteLength(informational);
    const peer = net.createServer(socket => {
        socket.once('data', () => socket.end(wire));
    });
    const port = await listen(peer);
    try {
        const result = await withTimeout(new Promise<{ status?: number; error?: Error & { code?: string } }>(resolve => {
            const request = http.request({ host: '127.0.0.1', port, agent: false, maxHeaderSize }, response => {
                response.resume();
                response.once('end', () => resolve({ status: response.statusCode }));
            });
            request.on('information', () => {});
            request.once('error', error => resolve({ error }));
            request.end();
        }), 3000, 'final response after informational headers');
        strictEqual(result.status, 200);
        strictEqual(result.error, undefined);
    } finally {
        await tcpClose(peer);
    }
});

Deno.test({ name: 'http client: maxHeaderSize counts trailer wire bytes and final delimiter', timeout: 10000 }, async () => {
    const head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n';
    const trailer = `0\r\nX:   ${'a'.repeat(56)}\r\n\r\n`;
    strictEqual(Buffer.byteLength(trailer) - Buffer.byteLength('0\r\n'), 65);
    const accepted = await responseFromWire(head + trailer, 65);
    strictEqual(accepted.status, 200);
    strictEqual(accepted.error, undefined);
    const result = await responseFromWire(head + trailer, 64);
    strictEqual(result.error?.code, 'HPE_HEADER_OVERFLOW');
    strictEqual(result.status, undefined);

    const emptyTrailer = await responseFromWire(`${head}0\r\nX:\r\n\r\n`, 5);
    strictEqual(emptyTrailer.error?.code, 'HPE_HEADER_OVERFLOW');
    strictEqual(emptyTrailer.status, undefined);
});

Deno.test({ name: 'http client: CONNECT response limits include the delimiter and preserve tunnel bytes', timeout: 10000 }, async () => {
    for (const prefix of ['', '\r\n\r\n']) {
        const header = `${prefix}HTTP/1.1 200 Connection Established\r\nX-Tunnel: ready\r\n\r\n`;
        const exactSize = Buffer.byteLength(header);
        for (const splitAt of [undefined, header.length - 1]) {
            const accepted = await connectResponseFromWire(`${header}TUNNEL`, exactSize, true, splitAt);
            strictEqual(accepted.status, 200);
            strictEqual(accepted.error, undefined);
            strictEqual(accepted.head, 'TUNNEL');

            const rejected = await connectResponseFromWire(`${header}TUNNEL`, exactSize - 1, true, splitAt);
            strictEqual(rejected.error?.code, 'HPE_HEADER_OVERFLOW');
            strictEqual(rejected.status, undefined);
        }
    }
});

Deno.test({ name: 'http client: CONNECT response limit rejects oversized unterminated heads and raised limits pass', timeout: 10000 }, async () => {
    const unterminated = `HTTP/1.1 200 Connection Established\r\nX-Large: ${'x'.repeat(20_000)}`;
    const overflow = await connectResponseFromWire(unterminated, 1024);
    strictEqual(overflow.error?.code, 'HPE_HEADER_OVERFLOW');
    strictEqual(overflow.status, undefined);

    const raisedHead = `HTTP/1.1 200 Connection Established\r\nX-Large: ${'x'.repeat(20_000)}\r\n\r\n`;
    const raised = await connectResponseFromWire(`${raisedHead}TUNNEL`, 65_536, true);
    strictEqual(raised.status, 200);
    strictEqual(raised.error, undefined);
    strictEqual(raised.largeHeader, 'x'.repeat(20_000));
    strictEqual(raised.head, 'TUNNEL');
});
