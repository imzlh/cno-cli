import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { concatBytes } from '../_helpers/bytes.ts';

const engine = import.meta.use('engine');
const { IPCChannel, MessageDecoder } = require('node:ipc_channel');

function advancedFrame(payload: Uint8Array): Uint8Array {
    const frame = new Uint8Array(4 + payload.length);
    new DataView(frame.buffer).setUint32(0, payload.length);
    frame.set(payload, 4);
    return frame;
}

for (const mode of ['json', 'advanced'] as const) {
    const frame = (value: unknown) => mode === 'json'
        ? engine.encodeString(JSON.stringify(value) + '\n')
        : advancedFrame(engine.serialize(value));

    Deno.test('ipc_channel: ' + mode + ' handles split bytes and coalesced frames after a decode error', () => {
        const decoder = new MessageDecoder(mode);
        const seen: unknown[] = [];
        decoder.on('error', (error: Error) => seen.push(error.message));
        decoder.on('message', (value: unknown) => seen.push(value));
        const message = { text: 'a\n测🙂'.repeat(128) };
        const split = frame(message);
        for (let offset = 0; offset < split.length - 1; offset++) {
            decoder.feed(split.subarray(offset, offset + 1));
        }
        deepStrictEqual(seen, []);
        const invalid = mode === 'json' ? engine.encodeString('\n{bad}\n\n') : advancedFrame(Uint8Array.of(0xff));
        decoder.feed(concatBytes([split.subarray(-1), invalid, frame([2, 3]), frame(true)]));
        deepStrictEqual(seen, [message, 'Invalid IPC message', [2, 3], true]);
    });

    Deno.test('ipc_channel: ' + mode + ' commits frames before reentrant listeners and preserves listener errors', () => {
        const decoder = new MessageDecoder(mode);
        const failure = new Error('listener failed');
        const seen: number[] = [];
        decoder.on('message', (value: number) => {
            seen.push(value);
            if (value === 1) decoder.feed(frame(3));
            if (value === 2) throw failure;
        });
        throws(() => decoder.feed(concatBytes([frame(1), frame(2)])), (error: unknown) => error === failure);
        decoder.feed(frame(4));
        deepStrictEqual(seen, [1, 2, 3, 4]);
    });
}

Deno.test('ipc_channel: reset skips only the remainder of a partial JSON line', () => {
    const decoder = new MessageDecoder();
    const seen: unknown[] = [];
    decoder.on('message', (value: unknown) => seen.push(value));
    decoder.feed(engine.encodeString('1\n{"a":'));
    decoder.reset();
    decoder.feed(engine.encodeString('2}'));
    decoder.feed(engine.encodeString('\n3\n'));
    deepStrictEqual(seen, [1, 3]);
});

Deno.test('ipc_channel: an oversized advanced header resets before reporting overflow', () => {
    const decoder = new MessageDecoder('advanced');
    const messages: unknown[] = [];
    decoder.on('message', (value: unknown) => messages.push(value));
    decoder.on('error', (error: Error) => {
        strictEqual(error.name, 'RangeError');
        decoder.feed(advancedFrame(engine.serialize(42n)));
    });
    decoder.feed(new Uint8Array(4).fill(0xff));
    deepStrictEqual(messages, [42n]);
});

function fakePipe(overrides: Record<string, unknown> = {}): CModuleStreams.Pipe {
    const pipe = {
        onread: () => {},
        startRead() {},
        stopRead() {},
        ref() {},
        unref() {},
        write() { return Promise.resolve(0); },
        shutdown() { return Promise.resolve(); },
        close() {},
        ...overrides,
    };
    return pipe as unknown as CModuleStreams.Pipe;
}

Deno.test('ipc_channel: synchronous write failure does not strand pending close', () => {
    const failure = new Error('write failed');
    let shutdowns = 0;
    let closes = 0;
    const pipe = fakePipe({
        write() { throw failure; },
        shutdown() { shutdowns++; return Promise.resolve(); },
        close() { closes++; },
    });
    const channel = new IPCChannel(pipe);
    let closeEvents = 0;
    channel.on('close', () => { closeEvents++; });

    throws(() => channel.send('value'), error => error === failure);
    strictEqual(channel.connected, true);
    channel.close();
    strictEqual(channel.connected, false);
    strictEqual(closeEvents, 1);
    strictEqual(shutdowns, 1);
    strictEqual(closes, 0);
});

Deno.test('ipc_channel: serialization reentry cannot write to a closed pipe', () => {
    let writes = 0;
    const pipe = fakePipe({ write() { writes++; return Promise.resolve(0); } });
    const channel = new IPCChannel(pipe);
    let closeEvents = 0;
    channel.on('close', () => { closeEvents++; });

    throws(() => channel.send({
        toJSON() {
            channel.close();
            return 1;
        },
    }), /IPC channel is not connected/);
    strictEqual(channel.connected, false);
    strictEqual(closeEvents, 1);
    strictEqual(writes, 0);
});

Deno.test('ipc_channel: peer EOF force-closes a channel waiting on writes', async () => {
    let resolveWrite!: (value: number) => void;
    let shutdowns = 0;
    let closes = 0;
    const pipe = fakePipe({
        write() { return new Promise<number>(resolve => { resolveWrite = resolve; }); },
        shutdown() { shutdowns++; return Promise.resolve(); },
        close() { closes++; },
    });
    const channel = new IPCChannel(pipe);
    let closeEvents = 0;
    channel.on('close', () => { closeEvents++; });
    channel.send('pending');
    channel.close();
    strictEqual(channel.connected, false);
    strictEqual(closeEvents, 0);

    pipe.onread(null, undefined);
    strictEqual(closeEvents, 1);
    strictEqual(shutdowns, 0);
    strictEqual(closes, 1);
    resolveWrite(1);
    await Promise.resolve();
    strictEqual(closeEvents, 1);
});
