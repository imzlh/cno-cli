import { deepStrictEqual, strictEqual } from 'node:assert';
import { createWebSocketFromConnection, type ServerWebSocketConnection } from '../../cno/src/webapi/websocket.ts';

Deno.test('WebSocket server: rejected connection handoff closes instead of staying CONNECTING', async () => {
    const connection = Promise.withResolvers<ServerWebSocketConnection>();
    const socket = createWebSocketFromConnection(connection.promise);
    const events: string[] = [];
    const closed = new Promise<void>(resolve => {
        socket.onerror = () => { events.push('error'); };
        socket.onclose = () => { events.push('close'); resolve(); };
    });
    connection.reject(new Error('upgrade failed'));
    await closed;
    strictEqual(socket.readyState, WebSocket.CLOSED);
    deepStrictEqual(events, ['error', 'close']);
});

function maskedFrame(opcode: number, payload: Uint8Array, fin = true): Uint8Array {
    const mask = [1, 2, 3, 4];
    const frame = new Uint8Array(6 + payload.length);
    frame[0] = (fin ? 0x80 : 0) | opcode;
    frame[1] = 0x80 | payload.length;
    frame.set(mask, 2);
    for (let index = 0; index < payload.length; index++) {
        frame[6 + index] = payload[index]! ^ mask[index & 3]!;
    }
    return frame;
}

for (const failure of ['eof', 'close-timeout', 'read-error', 'read-error-before-open'] as const) {
    Deno.test({ name: `WebSocket server: ${failure} releases pending receive data`, timeout: 5000 }, async () => {
        const reader = Promise.withResolvers<Parameters<ServerWebSocketConnection['socket']['onReadable']>[0]>();
        const opened = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<CloseEvent>();
        const writes: number[] = [];
        let transportCloses = 0;
        let readError: Parameters<ServerWebSocketConnection['socket']['onReadable']>[1];
        const transport: ServerWebSocketConnection['socket'] = {
            onReadable(callback, error) { readError = error; reader.resolve(callback); },
            stopReading() {},
            write(data) { writes.push(data[0]! & 0x0f); return Promise.resolve(); },
            close() { transportCloses++; },
        };
        const socket = createWebSocketFromConnection(Promise.resolve({ socket: transport }));
        const events: string[] = [];
        socket.onopen = () => { events.push('open'); opened.resolve(); };
        socket.onmessage = (event) => { events.push(`message:${event.data}`); };
        socket.onerror = () => { events.push('error'); };
        socket.onclose = (event) => { events.push('close'); closed.resolve(event); };
        const receive = await reader.promise;
        if (failure !== 'read-error-before-open') await opened.promise;
        else deepStrictEqual(events, []);
        try {
            receive(maskedFrame(1, new Uint8Array([0x6f, 0x6b])));
            receive(maskedFrame(2, new Uint8Array(16).fill(0x61), false));
            const continuation = maskedFrame(0, new Uint8Array(64).fill(0x62));
            const partial = continuation.subarray(0, continuation.length - 8);
            receive(partial);
            if (failure === 'read-error-before-open') {
                strictEqual(Reflect.get(socket, '_rxChunks').length, 3);
            } else {
                strictEqual(Reflect.get(socket, '_rxTotal'), partial.length);
                strictEqual(Reflect.get(socket, 'fragments').length, 1);
                strictEqual(Reflect.get(socket, '_fragmentBytes'), 16);
            }

            if (failure === 'eof') receive(null);
            else if (failure === 'close-timeout') socket.close(3001, 'requested');
            else {
                strictEqual(typeof readError, 'function', 'read failures must reach the WebSocket');
                const error = new Error('controlled read failure');
                readError!(error);
                if (failure === 'read-error-before-open') {
                    strictEqual(socket.readyState, WebSocket.OPEN);
                    strictEqual(Reflect.get(socket, '_deferredReadFailure'), error);
                    deepStrictEqual(events, []);
                }
            }
            const event = await closed.promise;

            strictEqual(socket.readyState, WebSocket.CLOSED);
            strictEqual(event.code, 1006);
            strictEqual(event.reason, '');
            strictEqual(event.wasClean, false);
            deepStrictEqual(events, ['open', 'message:ok', 'error', 'close']);
            deepStrictEqual(writes, failure === 'close-timeout' ? [8] : []);
            strictEqual(transportCloses, 1);
            deepStrictEqual(Reflect.get(socket, '_rxChunks'), []);
            strictEqual(Reflect.get(socket, '_rxTotal'), 0);
            deepStrictEqual(Reflect.get(socket, 'fragments'), []);
            strictEqual(Reflect.get(socket, 'fragmentOpcode'), null);
            strictEqual(Reflect.get(socket, '_fragmentBytes'), 0);
            strictEqual(Reflect.get(socket, '_deferredReadFailure'), null);

            receive(partial);
            receive(null);
            readError?.(new Error('late read failure'));
            deepStrictEqual(Reflect.get(socket, '_rxChunks'), []);
            strictEqual(Reflect.get(socket, '_rxTotal'), 0);
            strictEqual(transportCloses, 1);
            deepStrictEqual(events, ['open', 'message:ok', 'error', 'close']);
        } finally {
            receive(null);
        }
    });
}
