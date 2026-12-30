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
