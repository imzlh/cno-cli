import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import { h1 } from '../../http/src/h1.ts';
import { TcpSocket } from '../../http/src/socket.ts';

const engine = import.meta.use('engine');

Deno.test('http h1: close-delimited response EOF closes the client connection', async () => {
    const response = new Uint8Array(engine.encodeString('HTTP/1.0 200 OK\r\n\r\nbody'));
    const writes: Uint8Array[] = [];
    let responseRead = false;
    let closed = false;
    const socket = {
        async write(bytes: Uint8Array) {
            if (closed) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
            writes.push(bytes.slice());
        },
        async read() {
            if (responseRead) return null;
            responseRead = true;
            return response;
        },
        close() { closed = true; },
    } as unknown as TcpSocket;
    const connection = await h1.client.connect(socket, { hostname: 'example.test', port: 80, secure: false });
    try {
        const result = await h1.client.request(connection, {
            method: 'GET', url: '/', httpVersion: '1.1', headers: [['host', 'example.test']], body: null,
        });
        strictEqual(result.status, 200);
        deepStrictEqual([...result.body!], [...new Uint8Array(engine.encodeString('body'))]);
        strictEqual(closed, true);
        strictEqual(writes.length, 1);

        await rejects(h1.client.request(connection, {
            method: 'GET', url: '/next', httpVersion: '1.1', headers: [['host', 'example.test']], body: null,
        }), { code: 'ECONNRESET' });
        strictEqual(writes.length, 1);
    } finally {
        connection.close();
    }
});
