import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { encodeUtf8 } from '../_helpers/bytes.ts';

const { MessageDecoder } = require('node:ipc_channel');

for (const [name, chunks, expected] of [
    ['parses newline-delimited JSON messages', ['{"a":1}\n[2,3]\n'], [{ a: 1 }, [2, 3]]],
    ['reassembles fragmented input', ['{"hel', 'lo":"world"}\n'], [{ hello: 'world' }]],
    ['ignores empty frames between delimiters', ['\n1\n\ntrue\n'], [1, true]],
    ['preserves escaped newlines inside JSON strings', ['"line1\\nline2"\n'], ['line1\nline2']],
] as const) {
    Deno.test(`ipc_channel: MessageDecoder ${name}`, () => {
        const decoder = new MessageDecoder();
        const seen: unknown[] = [];
        decoder.on('message', (value: unknown) => seen.push(value));
        for (const chunk of chunks) decoder.feed(encodeUtf8(chunk));
        deepStrictEqual(seen, expected);
    });
}

Deno.test('ipc_channel: MessageDecoder emits error for invalid JSON frame', () => {
    const decoder = new MessageDecoder();
    let err: Error | null = null;
    decoder.on('error', (error: Error) => { err = error; });
    decoder.feed(encodeUtf8('{bad}\n'));
    ok(err instanceof Error);
    strictEqual(err?.message, 'Invalid IPC message');
});

Deno.test('ipc_channel: MessageDecoder reset drops buffered partial message', () => {
    const decoder = new MessageDecoder();
    const seen: unknown[] = [];
    decoder.on('message', (value: unknown) => seen.push(value));
    decoder.feed(encodeUtf8('{"a":'));
    decoder.reset();
    decoder.feed(encodeUtf8('1}\n'));
    deepStrictEqual(seen, []);
});
