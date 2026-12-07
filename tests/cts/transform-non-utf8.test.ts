import { strictEqual, ok } from 'node:assert';
import { join } from 'node:path';
import { Transformer, firstInvalidUtf8 } from '../../cts/src/source/transform.ts';
import { tryLoadOxc } from '../../cts/src/oxc.ts';
import { withTempDir } from '../_helpers/temp.ts';

// TS bytes reject malformed UTF-8 before any lossy fallback can erase syntax.

const engine = import.meta.use('engine');
const smap = import.meta.use('sourcemap');

function bytes(parts: Array<string | number>): Uint8Array {
    const out: number[] = [];
    for (const p of parts) {
        if (typeof p === 'number') out.push(p);
        else for (const ch of p) out.push(ch.charCodeAt(0));
    }
    return new Uint8Array(out);
}

function newTransformer(): Transformer {
    const t = new Transformer({ sourceMaps: false });
    const oxc = tryLoadOxc();
    if (oxc) t.setOxc(oxc);
    return t;
}

function transformers(): Array<[string, Transformer]> {
    return [
        ['native-or-fallback', newTransformer()],
        ['sucrase', new Transformer({ sourceMaps: false })],
    ];
}

function byteView(input: Uint8Array): Uint8Array {
    const backing = new Uint8Array(input.byteLength + 2);
    backing.fill(0xff);
    backing.set(input, 1);
    return backing.subarray(1, 1 + input.byteLength);
}

function expectThrows(input: Uint8Array, label: string): Error {
    let firstError: Error | undefined;
    for (const [backend, transformer] of transformers()) {
        for (const shebang of ['', '#!/usr/bin/env cno\n']) {
            for (const lang of ['ts', 'tsx', 'cts']) {
                const source = byteView(new Uint8Array([...engine.encodeString(shebang), ...input]));
                let caught: unknown;
                try {
                    const captured = transformer.transformCaptureBytes(source, `bad.${lang}`, lang);
                    if (captured === null) transformer.transformBytes(source, `bad.${lang}`, lang);
                } catch (error) {
                    caught = error;
                }
                ok(caught instanceof Error, `${backend} ${label}: malformed ${lang} must throw`);
                ok(/UTF-8/i.test(caught.message), caught.message);
                firstError ??= caught;
            }
        }
    }
    return firstError!;
}

Deno.test('cts: non-UTF-8 byte in a comment throws instead of erasing namespaces', () => {
    // `namespace N { ... }` followed by a lone 0xff inside a comment.
    const src = bytes([
        'namespace N { export const x = 1 }\n// ', 0xff, '\nconsole.log(N.x);\n',
    ]);
    const err = expectThrows(src, '0xff in comment');
    ok(/UTF-8/i.test(err.message), `message must name the cause, got: ${err.message}`);

    const located = err as unknown as { fileName?: string; line?: number; column?: number };
    strictEqual(located.fileName, 'bad.ts');
    // The bad byte is on line 2, not line 1 where the namespace lives.
    strictEqual(located.line, 2);
    ok(typeof located.column === 'number' && located.column >= 0, 'must carry a column');
});

Deno.test('cts: cp1252 byte in a string literal throws (Windows save-as hazard)', () => {
    // 0xe9 is cp1252 'e-acute' — a lone 0xe9 is not valid UTF-8.
    const src = bytes(['const label = "caf', 0xe9, '";\n']);
    const err = expectThrows(src, 'cp1252 0xe9');
    ok(/UTF-8/i.test(err.message), `message must name the cause, got: ${err.message}`);
});

Deno.test('cts: malformed UTF-8 sequences are all rejected', () => {
    // Truncated 3-byte sequence at EOF.
    expectThrows(bytes(['const s = "x";\n', 0xe2, 0x82]), 'truncated');
    // Surrogate half (CESU-8 style) is not valid UTF-8.
    expectThrows(bytes(['const s = "x";\n', 0xed, 0xa0, 0x80]), 'surrogate half');
    // Overlong 2-byte encoding of '/'.
    expectThrows(bytes(['const s = "x";\n', 0xc0, 0xaf]), 'overlong');
    // Bare continuation byte.
    expectThrows(bytes(['const s = "x";\n', 0x80]), 'bare continuation');
});

Deno.test('cts: valid UTF-8 string and byte-view inputs transform consistently', () => {
    for (const [backend, t] of transformers()) {
        for (const source of [
            'const value: string = "ascii";\nconsole.log(value);\n',
            'const value: string = "café 中文 \u{1f600}";\nconsole.log(value);\n',
        ]) {
            const encoded = engine.encodeString(source);
            const view = byteView(encoded);
            const expected = t.transform(source, 'ok.ts', 'ts', 'ok.ts');
            const output = t.transformBytes(view, 'ok.ts', 'ts', 'ok.ts');
            const text = typeof output === 'string' ? output : engine.decodeString(output);
            ok(text.trim().length > 0, `${backend}: valid source must emit code`);
            strictEqual(text, expected, `${backend}: byte input must preserve the string transform and view bounds`);
        }
    }
});

Deno.test('cts: malformed JavaScript bytes use the string transform across syntax and backends', () => {
    for (const [backend, transformer] of transformers()) {
        for (const [filename, source] of [
            ['plain.js', 'const value = "REPLACE";'],
            ['module.mjs', 'export default "REPLACE";'],
            ['common.cjs', 'module.exports = "REPLACE";'],
            ['view.jsx', 'const value = <span>{"REPLACE"}</span>;'],
            ['decorated.js', 'function dec(value) { return value; }\n@dec class Value { value = "REPLACE"; }'],
        ] as const) {
            for (const shebang of ['', '#!/usr/bin/env cno\n']) {
                const marker = source.indexOf('REPLACE');
                const input = byteView(bytes([shebang + source.slice(0, marker), 0xff, 0xfe, 0xfd, source.slice(marker + 7)]));
                strictEqual(transformer.transformCaptureBytes(input, filename), null, `${backend}: ${filename}`);
                const output = transformer.transformBytes(input, filename);
                const expected = transformer.transform(shebang + source.replace('REPLACE', '\ufffd\ufffd\ufffd'), filename);
                strictEqual(output, expected, `${backend}: ${filename} must match decoded string input`);
            }
        }
        const valid = byteView(engine.encodeString('export default "café";'));
        strictEqual(transformer.transformCaptureBytes(valid, 'valid.js')?.code, valid);
        strictEqual(transformer.transformBytes(valid, 'valid.js'), valid);
    }
});

Deno.test('cts: lossy JavaScript capture fallback retains file-backed source maps', async () => {
    await withTempDir('transform-lossy-map', async root => {
        const filename = join(root, 'lossy.js');
        const sourceMap = JSON.stringify({ version: 3, sources: ['original.js'], names: [], mappings: 'AAAA' });
        await Deno.writeTextFile(filename + '.map', sourceMap);
        const transformer = new Transformer({ sourceMaps: true, inlineSourceMaps: true });
        try {
            for (const shebang of ['', '#!/usr/bin/env cno\n']) {
                const input = bytes([shebang + 'export default "', 0xff, '";\n//# sourceMappingURL=lossy.js.map\n']);
                strictEqual(transformer.transformCaptureBytes(input, filename), null);
                const output = transformer.transformBytes(input, filename);
                ok(typeof output === 'string' && output.includes('\ufffd'));
                strictEqual(transformer.takeSourceMap(filename), sourceMap);
                ok(smap.has(filename));
                smap.remove(filename);
            }
        } finally {
            smap.remove(filename);
        }
    });
});

// --- validator unit tests -------------------------------------------------
//
// Valid OXC input bypasses the fallback validator, so check valid forms here.

Deno.test('cts: firstInvalidUtf8 accepts every valid UTF-8 form', () => {
    const valid: Array<[string, number[]]> = [
        ['empty', []],
        ['ascii', [0x61, 0x62, 0x63]],
        ['NUL and DEL', [0x00, 0x7f]],
        ['2-byte lower bound (U+0080)', [0xc2, 0x80]],
        ['2-byte upper bound (U+07FF)', [0xdf, 0xbf]],
        ['e-acute (U+00E9)', [0xc3, 0xa9]],
        ['3-byte lower bound (U+0800)', [0xe0, 0xa0, 0x80]],
        ['3-byte upper bound (U+FFFF)', [0xef, 0xbf, 0xbf]],
        ['just below surrogates (U+D7FF)', [0xed, 0x9f, 0xbf]],
        ['just above surrogates (U+E000)', [0xee, 0x80, 0x80]],
        ['4-byte lower bound (U+10000)', [0xf0, 0x90, 0x80, 0x80]],
        ['4-byte upper bound (U+10FFFF)', [0xf4, 0x8f, 0xbf, 0xbf]],
        ['emoji (U+1F600)', [0xf0, 0x9f, 0x98, 0x80]],
        ['BOM then ascii', [0xef, 0xbb, 0xbf, 0x61]],
        ['mixed widths', [0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0x62]],
    ];
    for (const [label, bytes] of valid) {
        strictEqual(
            firstInvalidUtf8(new Uint8Array(bytes)),
            -1,
            `${label} is valid UTF-8 and must not be flagged (false positive would `
            + 'turn a working Sucrase fallback into a spurious hard error)',
        );
    }
});

Deno.test('cts: firstInvalidUtf8 reports the offset of the first bad byte', () => {
    const invalid: Array<[string, number[], number]> = [
        ['bare continuation', [0x80], 0],
        ['0xc1 overlong lead', [0xc1, 0x81], 0],
        ['0xf5 out of range lead', [0xf5, 0x80, 0x80, 0x80], 0],
        ['0xff never valid', [0xff], 0],
        ['0xfe never valid', [0xfe], 0],
        ['lone cp1252 e-acute after ascii', [0x61, 0x62, 0xe9, 0x22], 2],
        ['truncated 2-byte at EOF', [0x61, 0xc3], 1],
        ['truncated 3-byte at EOF', [0x61, 0xe2, 0x82], 1],
        ['truncated 4-byte at EOF', [0x61, 0xf0, 0x9f, 0x98], 1],
        ['bad continuation in 3-byte', [0xe2, 0x28, 0xa1], 0],
        ['overlong 2-byte NUL', [0xc0, 0x80], 0],
        ['overlong 3-byte slash', [0xe0, 0x80, 0xaf], 0],
        ['surrogate half U+D800', [0xed, 0xa0, 0x80], 0],
        ['above U+10FFFF', [0xf4, 0x90, 0x80, 0x80], 0],
        ['valid prefix then bad', [0xc3, 0xa9, 0x61, 0x80], 3],
    ];
    for (const [label, bytes, expected] of invalid) {
        strictEqual(
            firstInvalidUtf8(new Uint8Array(bytes)),
            expected,
            `${label}: wrong offset for the first invalid byte`,
        );
    }
});
