import { strictEqual, ok, throws } from 'node:assert';
import * as tty from 'node:tty';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const thisFile = fileURLToPath(import.meta.url);

Deno.test('tty: isatty false for regular file', () => {
    const fd = fs.openSync(thisFile, 'r');
    try {
        strictEqual(tty.isatty(fd), false);
    } finally {
        fs.closeSync(fd);
    }
});

Deno.test('tty: isatty on stdio fds matches process stdio isTTY flags', () => {
    strictEqual(tty.isatty(0), !!process.stdin?.isTTY);
    strictEqual(tty.isatty(1), !!process.stdout?.isTTY);
    strictEqual(tty.isatty(2), !!process.stderr?.isTTY);
});

Deno.test('tty: stream prototypes have upstream isTTY defaults', () => {
    strictEqual(tty.ReadStream.prototype.isTTY, undefined);
    strictEqual(tty.WriteStream.prototype.isTTY, true);
});

Deno.test('tty: isatty returns false for invalid fd values', () => {
    for (const value of [-1, 0.5, 1.3, 'abc', {}, [], null, undefined]) {
        strictEqual(tty.isatty(value as number), false);
    }
});

Deno.test('tty: WriteStream prototype color helpers match upstream shape', () => {
    // Unbound prototype calls default to process.env, so the VALUE flips with
    // the runner's TERM/FORCE_COLOR (true in an interactive shell, false in a
    // piped runner). The env-driven variants below are deterministic.
    ok([true, false].includes(tty.WriteStream.prototype.hasColors()));
    // A single object argument is the env form (v24.22.3: false here since the
    // object carries no color hints).
    strictEqual(tty.WriteStream.prototype.hasColors({}), false);
    strictEqual(tty.WriteStream.prototype.hasColors(undefined, { FORCE_COLOR: '3' }), true);
    strictEqual(tty.WriteStream.prototype.hasColors(undefined, { NO_COLOR: '1' }), false);
    // An object count WITH an explicit env is an argument-type error, and a
    // count below 2 is out of range (both measured v24.22.3).
    throws(() => tty.WriteStream.prototype.hasColors({}, { FORCE_COLOR: '3' }), TypeError);
    throws(() => tty.WriteStream.prototype.hasColors(1), RangeError);
    ok([1, 4, 8, 24].includes(tty.WriteStream.prototype.getColorDepth()));
});

function colorProbe() {
    const { getColorDepth, hasColors } = tty.WriteStream.prototype;
    return { isTTY: true, getColorDepth, hasColors };
}

Deno.test('tty: color depth respects environment overrides', () => {
    const cases: [Record<string, string>, number][] = [
        [{ NO_COLOR: '1' }, 1],
        [{ NODE_DISABLE_COLORS: '1' }, 1],
        [{ TERM: 'dumb' }, 1],
        [{ NO_COLOR: '', TERM: 'xterm-256color' }, 8],
        [{ FORCE_COLOR: '0' }, 1],
        [{ FORCE_COLOR: '1' }, 4],
        [{ FORCE_COLOR: 'true' }, 4],
        [{ FORCE_COLOR: '' }, 4],
        [{ FORCE_COLOR: '2' }, 8],
        [{ FORCE_COLOR: '3' }, 24],
        [{ FORCE_COLOR: 'abc' }, 1],
    ];
    for (const [env, depth] of cases) {
        strictEqual(colorProbe().getColorDepth(env), depth, JSON.stringify(env));
    }
});

Deno.test('tty: hasColors() defaults count to 16 and respects NO_COLOR', () => {
    // Returning true unconditionally here is what made packages emit colour
    // even under NO_COLOR.
    strictEqual(colorProbe().hasColors({ NO_COLOR: '1' }), false);
    strictEqual(colorProbe().hasColors({ FORCE_COLOR: '0' }), false);
    strictEqual(colorProbe().hasColors({ FORCE_COLOR: '1' }), true);
    strictEqual(colorProbe().hasColors(256, { FORCE_COLOR: '1' }), false);
    strictEqual(colorProbe().hasColors(256, { FORCE_COLOR: '2' }), true);
});

Deno.test('tty: hasColors validates count like Node', () => {
    throws(() => colorProbe().hasColors(1, {}), RangeError);
    throws(() => colorProbe().hasColors('x' as unknown as number, {}), TypeError);
});
