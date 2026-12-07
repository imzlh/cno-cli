/**
 * `buffer.kMaxLength` must be honourable, not merely advertised.
 *
 * The guard every size-validating library writes is
 *
 *     if (size <= buffer.kMaxLength) Buffer.alloc(size);
 *
 * so the constant is only useful if a size that passes it actually allocates.
 * cno previously advertised 0xFFFFFFFF (4294967295) while QuickJS refuses any
 * array buffer past INT32_MAX — `JSArrayBuffer.byte_length` is an `int`, and
 * `js_array_buffer_constructor3` rejects `len > INT32_MAX` outright — so the
 * guard passed and the allocation then threw, which is the one outcome the
 * constant exists to prevent.
 *
 * Note this invariant is deliberately NOT node parity: node advertises
 * `Number.MAX_SAFE_INTEGER` and `Buffer.alloc(buffer.kMaxLength)` throws
 * "Array buffer allocation failed" on node v24 too, because node's number is an
 * argument-validation bound rather than an allocability promise. Ours is both,
 * which is the stronger contract and the one that makes the guard work.
 *
 * The ceiling-sized allocation runs in a child process: it commits 2 GiB, and a
 * failure mode worth catching here is a crash rather than a throw, which an
 * in-process assertion would turn into a lost run instead of a measurement.
 */
import { strictEqual, throws } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import * as buffer from 'node:buffer';
import { Buffer } from 'node:buffer';

/** 2 GiB - 1. Structural: QuickJS stores a buffer length in an `int`. */
const INT32_MAX = 2147483647;

function assertChildOutput(name: string, expression: string, expected: string): void {
    const dir = mkdtempSync(join(tmpdir(), 'cno-kmaxlen-'));
    const file = join(dir, `${name}.mjs`);
    try {
        writeFileSync(file, [
            "import { Buffer, kMaxLength, kStringMaxLength } from 'node:buffer';",
            `console.log(${expression});`,
        ].join('\n'), 'utf8');
        const result = spawnSync(process.execPath, ['run', file], {
            encoding: 'utf8',
            timeout: 120_000,
        });
        strictEqual(result.status, 0, `${name}: child failed; stderr=${String(result.stderr).slice(0, 300)}`);
        strictEqual(String(result.stdout).trim(), expected, `${name}: allocated length`);
    } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
}

Deno.test('buffer: kMaxLength is the real ceiling, not an aspiration', () => {
    strictEqual(buffer.kMaxLength, INT32_MAX);
    strictEqual(buffer.constants.MAX_LENGTH, buffer.kMaxLength);
});

Deno.test('buffer: Buffer.alloc(kMaxLength) must not throw', () => {
    assertChildOutput('at-ceiling', 'Buffer.alloc(kMaxLength).length', String(INT32_MAX));
});

Deno.test('buffer: allocUnsafe and ArrayBuffer share the same honoured ceiling', () => {
    assertChildOutput('ceiling-all',
        '[Buffer.allocUnsafe(kMaxLength).byteLength, new ArrayBuffer(kMaxLength).byteLength].join(" ")',
        `${INT32_MAX} ${INT32_MAX}`);
});

Deno.test('buffer: one byte past kMaxLength throws a node-shaped RangeError', () => {
    // Cheap: rejected by validation before any allocation is attempted, so this
    // one needs no child process. Node's shape for an over-bound size is a
    // RangeError carrying ERR_OUT_OF_RANGE — not QuickJS's uncoded
    // "invalid array buffer length", which is what leaked before the fix.
    for (const [label, fn] of [
        ['alloc', () => Buffer.alloc(INT32_MAX + 1)],
        ['allocUnsafe', () => Buffer.allocUnsafe(INT32_MAX + 1)],
        ['allocUnsafeSlow', () => Buffer.allocUnsafeSlow(INT32_MAX + 1)],
    ] as const) {
        throws(fn, {
            name: 'RangeError',
            code: 'ERR_OUT_OF_RANGE',
            message: new RegExp(`^(?![\\s\\S]*invalid array buffer length)[\\s\\S]*>= 0 && <= ${INT32_MAX}`),
        }, `${label}(kMaxLength + 1) must throw`);
    }
});

Deno.test('buffer: a size well past the ceiling is also rejected by validation', () => {
    // 3 GiB: under the OLD advertised 0xFFFFFFFF, so the old code passed its own
    // precheck and then died in the allocator.
    throws(() => Buffer.alloc(3221225472), { code: 'ERR_OUT_OF_RANGE' });
});

Deno.test('buffer: MAX_STRING_LENGTH is honoured (advertised limit is reachable)', () => {
    // The sibling defect worth ruling out: an advertised string limit that
    // throws below its own value. cno's real ceiling is JS_STRING_LEN_MAX
    // ((1 << 30) - 1 = 1073741823), so the advertised 536870888 — which equals
    // node's — is comfortably reachable and the guard is safe here.
    strictEqual(buffer.constants.MAX_STRING_LENGTH, buffer.kStringMaxLength);
    strictEqual(buffer.kStringMaxLength, 0x1FFFFFE8);

    assertChildOutput('string-limit', "'a'.repeat(kStringMaxLength).length", String(buffer.kStringMaxLength));
});
