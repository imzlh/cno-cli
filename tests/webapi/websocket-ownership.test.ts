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

for (const outcome of ['peer-close', 'local-close', 'close-before-open', 'write-error', 'read-error', 'stalled-write'] as const) {
    Deno.test({ name: 'WebSocket server: close completion preserves ' + outcome, timeout: 5000 }, async () => {
        const opened = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<CloseEvent>();
        const writing = Promise.withResolvers<void>();
        const write = Promise.withResolvers<void>();
        const reading = Promise.withResolvers<void>();
        const payload = new Uint8Array([0x0b, 0xb9, 0x64, 0x6f, 0x6e, 0x65]);
        const writes: number[][] = [];
        const events: string[] = [];
        let openFired = false;
        let transportCloses = 0;
        let receive!: Parameters<ServerWebSocketConnection['socket']['onReadable']>[0];
        let readError: Parameters<ServerWebSocketConnection['socket']['onReadable']>[1];
        const transport: ServerWebSocketConnection['socket'] = {
            onReadable(callback, error) { receive = callback; readError = error; reading.resolve(); },
            stopReading() {},
            write(data) { writes.push([...data]); writing.resolve(); return write.promise; },
            close() { transportCloses++; },
        };
        const socket = createWebSocketFromConnection(Promise.resolve({ socket: transport }));
        socket.onopen = () => { openFired = true; opened.resolve(); };
        socket.onerror = () => { events.push('error'); };
        socket.onclose = event => { events.push('close'); closed.resolve(event); };
        try {
            await (outcome === 'close-before-open' ? reading.promise : opened.promise);
            if (outcome === 'close-before-open') {
                strictEqual(socket.readyState, WebSocket.OPEN);
                strictEqual(openFired, false);
            }
            if (outcome === 'local-close') {
                socket.close(3001, 'done');
                await writing.promise;
            }
            receive(maskedFrame(8, payload));
            if (outcome === 'read-error') {
                await writing.promise;
                readError!(new Error('controlled read failure'));
            } else if (outcome === 'write-error') {
                receive(null);
                await writing.promise;
                write.reject(new Error('controlled write failure'));
            } else {
                receive(null);
                if (outcome !== 'stalled-write') write.resolve();
            }
            const event = await closed.promise;
            const clean = outcome === 'peer-close' || outcome === 'local-close' || outcome === 'close-before-open';
            strictEqual(event.code, clean ? 3001 : 1006);
            strictEqual(event.reason, clean ? 'done' : '');
            strictEqual(event.wasClean, clean);
            deepStrictEqual(events, clean ? ['close'] : ['error', 'close']);
            deepStrictEqual(writes, [[0x88, payload.length, ...payload]]);
            strictEqual(socket.readyState, WebSocket.CLOSED);
            strictEqual(transportCloses, 1);
        } finally {
            write.resolve();
            receive?.(null);
        }
    });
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
