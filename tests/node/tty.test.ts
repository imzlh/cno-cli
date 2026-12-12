import { ok, strictEqual, throws } from 'node:assert';
import * as tty from 'node:tty';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const thisFile = fileURLToPath(import.meta.url);

Deno.test('tty: ReadStream and WriteStream expose Node public shape', () => {
    ok(typeof tty.ReadStream === 'function');
    ok(typeof tty.WriteStream === 'function');
    ok('setRawMode' in tty.ReadStream.prototype);
    for (const method of ['cursorTo', 'clearLine', 'clearScreenDown', 'getWindowSize']) {
        ok(method in tty.WriteStream.prototype, `WriteStream must have ${method}`);
    }
});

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

Deno.test('tty: isatty returns false for invalid fd values', () => {
    for (const value of [-1, 0.5, 1.3, 'abc', {}, [], null, undefined]) {
        strictEqual(tty.isatty(value as number), false);
    }
});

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
        strictEqual(tty.WriteStream.prototype.getColorDepth(env), depth, JSON.stringify(env));
    }
});

Deno.test('tty: hasColors handles environment overloads and defaults count to 16', () => {
    // Returning true unconditionally here is what made packages emit colour
    // even under NO_COLOR.
    strictEqual(tty.WriteStream.prototype.hasColors({}), false);
    strictEqual(tty.WriteStream.prototype.hasColors(undefined, { FORCE_COLOR: '3' }), true);
    strictEqual(tty.WriteStream.prototype.hasColors(undefined, { NO_COLOR: '1' }), false);
    strictEqual(tty.WriteStream.prototype.hasColors({ NO_COLOR: '1' }), false);
    strictEqual(tty.WriteStream.prototype.hasColors({ FORCE_COLOR: '0' }), false);
    strictEqual(tty.WriteStream.prototype.hasColors({ FORCE_COLOR: '1' }), true);
    strictEqual(tty.WriteStream.prototype.hasColors(256, { FORCE_COLOR: '1' }), false);
    strictEqual(tty.WriteStream.prototype.hasColors(256, { FORCE_COLOR: '2' }), true);
});

Deno.test('tty: hasColors validates count like Node', () => {
    throws(() => tty.WriteStream.prototype.hasColors({}, { FORCE_COLOR: '3' }), TypeError);
    throws(() => tty.WriteStream.prototype.hasColors(1), RangeError);
    throws(() => tty.WriteStream.prototype.hasColors(1, {}), RangeError);
    throws(() => tty.WriteStream.prototype.hasColors('x' as unknown as number, {}), TypeError);
});
