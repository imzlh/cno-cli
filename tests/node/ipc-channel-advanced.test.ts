import { deepStrictEqual, strictEqual, throws } from 'node:assert';

const engine = import.meta.use('engine');
const { MessageDecoder } = require('node:ipc_channel');

function advancedFrame(payload: Uint8Array): Uint8Array {
    const frame = new Uint8Array(4 + payload.byteLength);
    new DataView(frame.buffer).setUint32(0, payload.byteLength);
    frame.set(payload, 4);
    return frame;
}

function concatenate(...frames: Uint8Array[]): Uint8Array {
    const result = new Uint8Array(frames.reduce((length, frame) => length + frame.byteLength, 0));
    let offset = 0;
    for (const frame of frames) {
        result.set(frame, offset);
        offset += frame.byteLength;
    }
    return result;
}

Deno.test('ipc_channel: advanced deserialization errors stay classified and decoding continues', () => {
    const decoder = new MessageDecoder('advanced');
    const errors: Error[] = [];
    const messages: unknown[] = [];
    decoder.on('error', (error: Error) => errors.push(error));
    decoder.on('message', (message: unknown) => messages.push(message));

    decoder.feed(concatenate(
        advancedFrame(new Uint8Array([0xff])),
        advancedFrame(engine.serialize({ value: 'after-invalid-frame' })),
    ));

    strictEqual(errors.length, 1);
    strictEqual(errors[0]?.message, 'Invalid IPC message');
    deepStrictEqual(messages, [{ value: 'after-invalid-frame' }]);
});

Deno.test('ipc_channel: advanced message listener errors propagate unchanged', () => {
    const decoder = new MessageDecoder('advanced');
    const listenerError = new Error('message-listener-failure');
    const errors: Error[] = [];
    decoder.on('error', (error: Error) => errors.push(error));
    decoder.on('message', () => { throw listenerError; });

    throws(
        () => decoder.feed(advancedFrame(engine.serialize({ value: 'valid-frame' }))),
        (error: unknown) => error === listenerError,
    );
    deepStrictEqual(errors, []);
});
