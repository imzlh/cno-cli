import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { Buffer } from 'node:buffer';
import { withTimeout } from '../_helpers/timeout.ts';
import { closed, opened, readShortFrames, withWebSocketServer } from '../_helpers/websocket.ts';
import {
    createWebSocketFromConnection,
    WebSocket as SourceWebSocket,
    type ServerWebSocketConnection,
} from '../../cno/src/webapi/websocket.ts';

const wireLimit = 8 * 1024 * 1024;
const maskedHeaderSize = 14;
const maxPayload = wireLimit - maskedHeaderSize;

for (const opcode of [1, 2] as const) {
    const name = opcode === 1 ? 'text' : 'binary';
    const payload = (length: number) => opcode === 1 ? 'a'.repeat(length) : new Uint8Array(length).fill(0x61);

    Deno.test({ name: 'WebSocket client: ' + name + ' wire limit includes the mask', timeout: 15000 }, async () => {
        const received = Promise.withResolvers<void>();
        const disconnected = Promise.withResolvers<void>();
        const header = Buffer.alloc(maskedHeaderSize);
        let wireBytes = 0;
        await withWebSocketServer({
            onUpgrade(peer) {
                peer.once('close', () => disconnected.resolve());
                peer.on('data', (data: Buffer) => {
                    if (wireBytes < header.length) data.copy(header, wireBytes, 0, header.length - wireBytes);
                    wireBytes += data.length;
                    if (wireBytes >= wireLimit) received.resolve();
                });
            },
        }, async url => {
            const socket = new SourceWebSocket(url);
            await opened(socket);
            socket.send(payload(maxPayload));
            await received.promise;
            strictEqual(header[0], 0x80 | opcode);
            strictEqual(header[1], 0xff);
            strictEqual(header.readBigUInt64BE(2), BigInt(maxPayload));
            const closing = closed(socket);
            socket.send(payload(maxPayload + 1));
            const [event] = await Promise.all([closing, disconnected.promise]);
            strictEqual(event.code, 1006);
            strictEqual(wireBytes, wireLimit, 'over-limit data reached the peer');
        });
    });

    Deno.test({ name: 'WebSocket server: ' + name + ' limit accounts for both fragments', timeout: 15000 }, async () => {
        for (const extra of [0, 1]) {
            const writes: Array<{ first: number; marker: number; length: number; wire: number }> = [];
            let receive!: Parameters<ServerWebSocketConnection['socket']['onReadable']>[0];
            const transport: ServerWebSocketConnection['socket'] = {
                onReadable(callback) { receive = callback; },
                stopReading() {},
                close() {},
                async write(data) {
                    const bytes = Buffer.from(data.buffer, data.byteOffset, data.length);
                    const marker = bytes[1]!;
                    const length = marker === 127 ? Number(bytes.readBigUInt64BE(2)) : marker;
                    writes.push({ first: bytes[0]!, marker, length, wire: bytes.length });
                    if (bytes[0] === 0x88) receive(new Uint8Array([0x88, 0x82, 0, 0, 0, 0, 3, 232]));
                },
            };
            const socket = createWebSocketFromConnection(Promise.resolve({ socket: transport }));
            await withTimeout(opened(socket));
            const closing = closed(socket);
            socket.send(payload(wireLimit - 12 + extra));
            if (!extra) socket.close(1000);
            const event = await withTimeout(closing);
            strictEqual(event.code, extra ? 1006 : 1000);
            strictEqual(event.wasClean, !extra);
            deepStrictEqual(writes, extra ? [] : [
                { first: opcode, marker: 127, length: maxPayload, wire: wireLimit - 4 },
                { first: 0x80, marker: 2, length: 2, wire: 4 },
                { first: 0x88, marker: 2, length: 2, wire: 4 },
            ]);
        }
    });
}

function binaryFrame(payload: Uint8Array): Buffer {
    const length = payload.length;
    const header = Buffer.alloc(length < 126 ? 2 : length <= 65535 ? 4 : 10);
    header[0] = 0x82;
    header[1] = length < 126 ? length : length <= 65535 ? 126 : 127;
    if (header[1] === 126) header.writeUInt16BE(length, 2);
    if (header[1] === 127) header.writeBigUInt64BE(BigInt(length), 2);
    return Buffer.concat([header, payload]);
}

Deno.test('WebSocket: split extended headers and coalesced frames preserve boundary payloads', async () => {
    const expected = [126, 65536, 0, 1, 125, 65535].map(length =>
        Uint8Array.from({ length }, (_, index) => index * 37 + (index >>> 8) + 3));
    const [short, long, ...rest] = expected.map(binaryFrame);
    const messages: unknown[] = [];
    const closeThenText = Buffer.from([0x88, 2, 3, 232, 0x81, 4, ...Buffer.from('late')]);
    await withWebSocketServer({
        initial: short.subarray(0, 3),
        onUpgrade(peer) {
            readShortFrames(peer, frame => {
                if (frame[0] !== 0x81) return;
                if (frame.toString('utf8', 2) === 'ready') {
                    peer.write(Buffer.concat([short.subarray(3), long.subarray(0, 5)]));
                } else {
                    peer.write(Buffer.concat([long.subarray(5), ...rest, closeThenText]));
                }
            });
        },
    }, async url => {
        const socket = new WebSocket(url);
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => socket.send('ready');
        socket.onmessage = event => {
            messages.push(event.data);
            if (messages.length === 1) socket.send('more');
        };
        const event = await closed(socket);
        strictEqual(event.code, 1000);
        strictEqual(event.wasClean, true);
        deepStrictEqual(messages, expected.map(bytes => bytes.buffer));
    });
});

for (const [name, bytes, expectedCode] of [
    ['non-minimal 16-bit length', [0x82, 126, 0, 1, 1], 1002],
    ['non-minimal 64-bit length', [0x82, 127, 0, 0, 0, 0, 0, 0, 0, 1, 1], 1002],
    ['masked server frame', [0x81, 0x81, 1, 2, 3, 4, 64], 1002],
    ['unnegotiated RSV1', [0xc1, 1, 97], 1002],
    ['nested data frame', [0x01, 1, 97, 0x81, 1, 98], 1002],
    ['orphan continuation', [0x80, 1, 97], 1002],
    ['oversized control frame', [0x89, 126, 0, 126, ...new Uint8Array(126)], 1002],
    ['fragmented control frame', [0x09, 1, 97], 1002],
    ['invalid UTF-8 text', [0x81, 2, 0xc3, 0x28], 1007],
] as const) {
    Deno.test('WebSocket: rejects ' + name, async () => {
        const reply = Promise.withResolvers<Buffer>();
        await withWebSocketServer({
            initial: Buffer.from(bytes),
            onUpgrade: peer => readShortFrames(peer, reply.resolve),
        }, async url => {
            const socket = new WebSocket(url);
            const events: string[] = [];
            socket.onmessage = () => events.push('message');
            socket.onerror = () => events.push('error:' + socket.readyState);
            const [event, response] = await Promise.all([closed(socket), reply.promise]);
            deepStrictEqual(events, ['error:3']);
            strictEqual(event.code, 1006);
            strictEqual(event.wasClean, false);
            strictEqual(response[0], 0x88);
            strictEqual(response.readUInt16BE(2), expectedCode);
        });
    });
}

Deno.test('WebSocket: PING between fragments does not break a split UTF-8 codepoint', async () => {
    const text = 'héllo→wörld';
    const bytes = Buffer.from(text);
    const pong = Promise.withResolvers<Buffer>();
    await withWebSocketServer({
        initial: Buffer.concat([
            Buffer.from([0x01, 2]), bytes.subarray(0, 2),
            Buffer.from([0x89, 3, 109, 105, 100, 0x80, bytes.length - 2]), bytes.subarray(2),
        ]),
        onUpgrade(peer) {
            readShortFrames(peer, frame => {
                if (frame[0] === 0x8a) pong.resolve(frame);
                else peer.write(frame);
            });
        },
    }, async url => {
        const socket = new WebSocket(url);
        const message = Promise.withResolvers<unknown>();
        socket.onmessage = event => message.resolve(event.data);
        strictEqual(await message.promise, text);
        deepStrictEqual(await pong.promise, Buffer.from([0x8a, 3, 109, 105, 100]));
        const closing = closed(socket);
        socket.close();
        ok((await closing).wasClean);
    });
});
