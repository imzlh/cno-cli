/**
 * Regression tests for readline chunk-boundary decoding and line-terminator
 * handling. Each case below produced wrong data before the fix:
 *  - a multi-byte UTF-8 character split across chunks decoded to one U+FFFD per
 *    byte (silent corruption) because `stream: true` was only passed to the
 *    Decoder constructor and not to each `decode()` call;
 *  - a leading U+FEFF was swallowed instead of being reported in the first line;
 *  - U+2028 / U+2029 were not treated as line terminators;
 *  - a CRLF pair straddling a chunk boundary emitted a spurious empty line.
 * All expectations were captured from real `node` v24 on the same inputs.
 */
import { deepStrictEqual, strictEqual } from 'node:assert';
import * as readline from 'node:readline';
import { PassThrough } from 'node:stream';

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const BOM = String.fromCharCode(0xFEFF);

/** Feed pre-split chunks and collect the emitted lines. */
function linesFrom(chunks: (string | Uint8Array)[], opts: object = {}): Promise<string[]> {
    return new Promise((resolve, reject) => {
        const input = new PassThrough();
        const lines: string[] = [];
        const rl = readline.createInterface({ input, ...opts });
        rl.on('line', (l: string) => lines.push(l));
        rl.on('close', () => resolve(lines));
        rl.on('error', reject);
        queueMicrotask(() => {
            for (const c of chunks) input.write(c as never);
            input.end();
        });
    });
}

/** Split `text` into one single-byte chunk per UTF-8 byte. */
function perByteChunks(text: string): Uint8Array[] {
    return [...Buffer.from(text, 'utf8')].map((b) => Uint8Array.of(b));
}

Deno.test('readline: multi-byte UTF-8 survives byte-at-a-time chunking', async () => {
    for (const text of ['café naïve', 'Zürich', '中文测试', 'русский', 'a\u{1F600}b']) {
        const lines = await linesFrom(perByteChunks(text));
        deepStrictEqual(lines, [text], `corrupted when chunked per byte: ${text}`);
    }
});

Deno.test('readline: multi-byte UTF-8 survives a split at every byte offset', async () => {
    for (const text of ['xéy', 'x中y', 'x\u{1F600}y']) {
        const buf = Buffer.from(text, 'utf8');
        for (let i = 1; i < buf.length; i++) {
            const lines = await linesFrom([buf.subarray(0, i), buf.subarray(i)]);
            deepStrictEqual(lines, [text], `corrupted splitting ${text} at byte ${i}`);
        }
    }
});

Deno.test('readline: multi-byte characters split across chunks keep their line', async () => {
    // The 3 bytes of U+4E2D arrive in 3 separate chunks around a newline.
    const buf = Buffer.from('a中\nb', 'utf8');
    const lines = await linesFrom([buf.subarray(0, 2), buf.subarray(2, 3), buf.subarray(3)]);
    deepStrictEqual(lines, ['a中', 'b']);
});

Deno.test('readline: BOM and line terminators survive chunk boundaries', async () => {
    const cases: [chunks: (string | Uint8Array)[], expected: string[], opts?: { crlfDelay: number }][] = [
        [[BOM + 'abc\ndef'], [BOM + 'abc', 'def']],
        [[BOM + '\nabc'], [BOM, 'abc']],
        [[BOM + BOM + 'abc'], [BOM + BOM + 'abc']],
        [['abc\n' + BOM + 'def'], ['abc', BOM + 'def']],
        [[Uint8Array.of(0xEF), Uint8Array.of(0xBB, 0xBF, 0x61)], [BOM + 'a']],
        [['a' + LS + 'b'], ['a', 'b']],
        [['a' + PS + 'b'], ['a', 'b']],
        [['a' + LS + 'b' + PS + 'c'], ['a', 'b', 'c']],
        [['a' + LS, 'b'], ['a', 'b']],
        [['a\u0085b'], ['a\u0085b']],
        [['a\u000bb'], ['a\u000bb']],
        [['a\u000cb'], ['a\u000cb']],
        [['a\r', '\nb'], ['a', 'b'], { crlfDelay: Infinity }],
        [['a\r', '\nb'], ['a', 'b']],
        [['a\r', 'b'], ['a', 'b']],
        [['a\r'], ['a']],
        [['a\nb\nc\n'], ['a', 'b', 'c']],
        [['a\nb\nc'], ['a', 'b', 'c']],
        [['a\r\nb\r\nc\r\n'], ['a', 'b', 'c']],
        [['a\rb\rc'], ['a', 'b', 'c']],
        [['\n\n\n'], ['', '', '']],
        [['a\n\nb\n'], ['a', '', 'b']],
        [[''], []],
    ];
    for (const [index, [chunks, expected, opts]] of cases.entries()) {
        deepStrictEqual(await linesFrom(chunks, opts), expected, `case ${index}: ${JSON.stringify(chunks)}`);
    }
});

Deno.test('readline: an input stream error is re-emitted on the Interface', async () => {
    const input = new PassThrough();
    const rl = readline.createInterface({ input });
    // Resolve on a timer as well, so a swallowed error fails the assertion
    // instead of hanging the test.
    const seen = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('<no error event>'), 1000);
        rl.on('error', (err: Error) => {
            clearTimeout(timer);
            resolve(err.message);
        });
        queueMicrotask(() => input.destroy(new Error('boom')));
    });
    strictEqual(seen, 'boom', 'input errors must not be swallowed');
});
