import { deepStrictEqual, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { withTimeout } from '../_helpers/timeout';

async function linesFrom(chunks: (string | Uint8Array)[]): Promise<string[]> {
    const input = new PassThrough();
    const lines: string[] = [];
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on('line', line => lines.push(line));
    const closed = once(reader, 'close');
    for (const chunk of chunks) input.write(chunk);
    input.end();
    await withTimeout(closed);
    return lines;
}

Deno.test('readline: UTF-8, BOM and line boundaries survive every byte split', async () => {
    const bytes = Buffer.from('\uFEFF\uFEFFcafé\r\n中文\u2028русский\u2029😀\n\uFEFFlast');
    const expected = ['\uFEFF\uFEFFcafé', '中文', 'русский', '😀', '\uFEFFlast'];
    deepStrictEqual(await linesFrom(Array.from(bytes, byte => Uint8Array.of(byte))), expected);
    for (let offset = 0; offset <= bytes.length; offset++) {
        deepStrictEqual(await linesFrom([bytes.subarray(0, offset), bytes.subarray(offset)]), expected, 'split at ' + offset);
    }
});

Deno.test('readline: preserves empty lines and non-terminating whitespace', async () => {
    deepStrictEqual(await linesFrom(['']), []);
    deepStrictEqual(await linesFrom(['a\r', '\n\n\r\n', 'b\r', 'c\u0085\v\f\r']), ['a', '', '', 'b', 'c\u0085\v\f']);
});

Deno.test('readline: nested writes append to the unfinished tail without disturbing complete lines', async () => {
    const input = new PassThrough();
    const reader = createInterface({ input });
    const lines: string[] = [];
    reader.on('line', line => {
        lines.push(line);
        if (line === 'first') reader.write('tail\n');
    });
    const closed = once(reader, 'close');
    reader.write('first\nsecond\npartial-');
    input.end();
    await withTimeout(closed);
    deepStrictEqual(lines, ['first', 'partial-tail', 'second']);
});

Deno.test('readline: an input stream error is re-emitted on the Interface', async () => {
    const input = new PassThrough();
    const reader = createInterface({ input });
    const pending = once(reader, 'error');
    const failure = new Error('read failed');
    input.destroy(failure);
    const [error] = await withTimeout(pending);
    strictEqual(error, failure);
});
