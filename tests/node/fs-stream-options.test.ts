/**
 * fs stream / metadata parity guards.
 *
 * Compatibility baselines: Node v24.18.0 on Windows and v24.22.3 on Linux.
 * The headline regressions this file locks down:
 *
 *  1. A ReadStream whose consumer attached one macrotask late (setTimeout 0 /
 *     setImmediate) hung forever: zero bytes, no 'end', no 'close', no error.
 *     The open() callback re-entered the read path while an in-flight readChunk
 *     still held the `reading` flag, so the queued read was dropped. A
 *     synchronous consumer never saw it.
 *  2. `fs.utimesSync(p, 1614834367, 1614834367)` (Node's documented *seconds*
 *     form) stamped 1970-01-19 instead of 2021-03-04 across all eight utimes
 *     entry points, because a Date produced ms and a number produced seconds
 *     from the same helper while callers divided uniformly by 1000.
 *  3. `encoding: 'hex' | 'base64' | 'ucs2'` was applied twice, so a read stream
 *     returned hex-of-hex.
 */
import { strictEqual, deepStrictEqual, ok, rejects, throws } from 'node:assert';
import type { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const ALPHA = 'abcdefghijklmnopqrstuvwxyz';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function waitForClose(
    stream: EventEmitter,
    timeout: number,
    label: string,
    errorSources: readonly EventEmitter[] = [],
): Promise<void> {
    const sources = [stream, ...errorSources];
    let onClose!: () => void;
    let onError!: (error: unknown) => void;
    const closed = new Promise<void>((resolve, reject) => {
        onClose = resolve;
        onError = reject;
        stream.once('close', onClose);
        for (const source of sources) source.once('error', onError);
    });
    return withTimeout(closed, timeout, label).catch((error) => {
        // A timeout must not leave an active stream keeping this test worker
        // alive. Destroy both ends of a pipe so a stalled source cannot hold
        // the writer open after the assertion has failed.
        for (const source of sources) {
            const destroy = Reflect.get(source, 'destroy');
            if (typeof destroy === 'function') {
                try { destroy.call(source); } catch { /* best effort cleanup */ }
            }
        }
        throw error;
    }).finally(() => {
        stream.removeListener('close', onClose);
        for (const source of sources) source.removeListener('error', onError);
    });
}

function writeAlphaFile(root: string): string {
    const file = join(root, 'alpha.txt');
    fs.writeFileSync(file, ALPHA);
    return file;
}

/** Drain a readable, attaching the consumer `delay` ms late. */
function drainLate(
    stream: fs.ReadStream,
    attach: 'sync' | 'micro' | 'immediate' | number,
): Promise<{ events: string[]; data: Buffer }> {
    return new Promise((resolve) => {
        const events: string[] = [];
        const chunks: Buffer[] = [];
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            resolve({ events, data: Buffer.concat(chunks) });
        };
        const hook = () => {
            stream.on('data', (c) => chunks.push(Buffer.from(c as Uint8Array)));
            stream.on('end', () => events.push('end'));
            stream.on('error', (e) => { events.push(`error:${(e as NodeJS.ErrnoException).code}`); done(); });
            stream.on('close', () => { events.push('close'); done(); });
        };
        if (attach === 'sync') hook();
        else if (attach === 'micro') queueMicrotask(hook);
        else if (attach === 'immediate') setImmediate(hook);
        else setTimeout(hook, attach);
        setTimeout(() => { events.push('TIMEOUT'); done(); }, 4000);
    });
}

Deno.test('fs streams: a deferred consumer still receives every byte', () => withTempDir('fs-stream-deferred', async (root) => {
    const file = writeAlphaFile(root);
    // setTimeout(0) and setImmediate are the shapes that used to hang; a
    // hang shows up as bytes=0 with a TIMEOUT event and no 'end'.
    for (const attach of ['sync', 'micro', 'immediate', 0, 1, 25] as const) {
        const r = await drainLate(fs.createReadStream(file), attach);
        strictEqual(r.data.toString(), ALPHA, `attach=${String(attach)} content`);
        ok(r.events.includes('end'), `attach=${String(attach)} must emit 'end', saw ${r.events.join('>')}`);
        ok(r.events.includes('close'), `attach=${String(attach)} must emit 'close', saw ${r.events.join('>')}`);
        ok(!r.events.includes('TIMEOUT'), `attach=${String(attach)} must not hang`);
    }
}));

Deno.test('fs streams: deferred consumer on a file larger than one highWaterMark', () => withTempDir('fs-stream-deferred-big', async (root) => {
    const file = join(root, 'big.bin');
    const payload = Buffer.alloc(300 * 1024 + 7);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    fs.writeFileSync(file, payload);
    const r = await drainLate(fs.createReadStream(file), 0);
    ok(r.data.equals(payload), 'bytes must be identical');
    ok(r.events.includes('end'));
}));

Deno.test('fs streams: start/end are inclusive and clamp at EOF', () => withTempDir('fs-stream-range', async (root) => {
    const file = writeAlphaFile(root);
    const cases: Array<[fs.ReadStreamOptions, string]> = [
        [{ start: 0, end: 4 }, 'abcde'],
        [{ start: 2, end: 2 }, 'c'],
        [{ end: 0 }, 'a'],
        [{ start: 24 }, 'yz'],
        [{ start: 100 }, ''],
        [{ start: 26 }, ''],
        [{ start: 20, end: 999 }, 'uvwxyz'],
    ];
    for (const [opts, expected] of cases) {
        const stream = fs.createReadStream(file, opts);
        const r = await drainLate(stream, 0);
        strictEqual(r.data.toString(), expected, `opts=${JSON.stringify(opts)}`);
        strictEqual(stream.bytesRead, expected.length, `bytesRead for ${JSON.stringify(opts)}`);
    }
}));

Deno.test('fs streams: invalid start/end/highWaterMark throw like Node', () => withTempDir('fs-stream-validate', async (root) => {
    const file = writeAlphaFile(root);
    // start:-1 previously reached pread() as a huge unsigned offset and a
    // 26-byte file yielded 27 bytes with a duplicated tail byte.
    const expectCode = (fn: () => unknown, code: string, label: string) =>
        throws(fn, error => error instanceof Error && 'code' in error && error.code === code, label);
    expectCode(() => fs.createReadStream(file, { start: 5, end: 2 }), 'ERR_OUT_OF_RANGE', 'end<start');
    expectCode(() => fs.createReadStream(file, { start: -1 }), 'ERR_OUT_OF_RANGE', 'negative start');
    expectCode(() => fs.createReadStream(file, { start: 0, end: -5 }), 'ERR_OUT_OF_RANGE', 'negative end');
    expectCode(() => fs.createReadStream(file, { start: 1.5 }), 'ERR_OUT_OF_RANGE', 'float start');
    expectCode(() => fs.createReadStream(file, { start: NaN }), 'ERR_OUT_OF_RANGE', 'NaN start');
    expectCode(() => fs.createReadStream(file, { start: '3' as unknown as number }), 'ERR_INVALID_ARG_TYPE', 'string start');
    expectCode(() => fs.createReadStream(file, { end: null as unknown as number }), 'ERR_INVALID_ARG_TYPE', 'null end');
    expectCode(() => fs.createReadStream(file, { highWaterMark: -1 }), 'ERR_INVALID_ARG_VALUE', 'negative hwm');
    expectCode(() => fs.createReadStream(file, { highWaterMark: 0.5 }), 'ERR_INVALID_ARG_VALUE', 'fractional hwm');
    expectCode(() => fs.createReadStream(file, { highWaterMark: Infinity }), 'ERR_INVALID_ARG_VALUE', 'infinite hwm');
    expectCode(() => fs.createWriteStream(join(root, 'w.txt'), { highWaterMark: 1.5 }), 'ERR_INVALID_ARG_VALUE', 'fractional write hwm');
    expectCode(() => fs.createWriteStream(join(root, 'w.txt'), { start: -1 }), 'ERR_OUT_OF_RANGE', 'negative ws start');
}));

Deno.test('fs streams: encoding is applied exactly once', () => withTempDir('fs-stream-encoding', async (root) => {
    const file = writeAlphaFile(root);
    // 'hex' used to come back as hex-of-hex ('3631...' for '6162...').
    const expected: Record<string, string> = {
        utf8: ALPHA,
        latin1: ALPHA,
        hex: Buffer.from(ALPHA).toString('hex'),
        base64: Buffer.from(ALPHA).toString('base64'),
    };
    for (const [encoding, want] of Object.entries(expected)) {
        const stream = fs.createReadStream(file, { encoding: encoding as BufferEncoding });
        let acc = '';
        const closed = waitForClose(stream, 3000, `${encoding} read stream did not close`);
        stream.on('data', (c) => { ok(typeof c === 'string', `${encoding} must yield strings`); acc += c; });
        await closed;
        strictEqual(acc, want, `encoding=${encoding}`);
    }
}));

Deno.test('fs streams: chunk sizes follow highWaterMark and a zero-length file ends', () => withTempDir('fs-stream-hwm', async (root) => {
    const file = writeAlphaFile(root);
    for (const [hwm, want] of [[7, [7, 7, 7, 5]], [4096, [26]]] as Array<[number, number[]]>) {
        const stream = fs.createReadStream(file, { highWaterMark: hwm });
        const sizes: number[] = [];
        const closed = waitForClose(stream, 3000, `read stream with hwm=${hwm} did not close`);
        stream.on('data', (c) => sizes.push((c as Uint8Array).length));
        await closed;
        deepStrictEqual(sizes, want, `hwm=${hwm}`);
    }
    const empty = join(root, 'zero.txt');
    fs.writeFileSync(empty, '');
    const r = await drainLate(fs.createReadStream(empty), 0);
    strictEqual(r.data.length, 0);
    ok(r.events.includes('end'), `zero-length file must still emit 'end', saw ${r.events.join('>')}`);
}));

Deno.test('fs streams: an externally supplied fd honours autoClose', () => withTempDir('fs-stream-fd', async (root) => {
    const file = writeAlphaFile(root);
    // autoClose:false -> the caller's fd stays usable for a second stream.
    const fd = fs.openSync(file, 'r');
    const first = await drainLate(fs.createReadStream(null as unknown as string, { fd, autoClose: false, start: 0, end: 2 }), 0);
    const second = await drainLate(fs.createReadStream(null as unknown as string, { fd, autoClose: false, start: 10, end: 12 }), 0);
    const observed = { first: first.data.toString(), second: second.data.toString() };
    try { fs.closeSync(fd); } catch { /* already gone */ }
    strictEqual(observed.first, 'abc');
    strictEqual(observed.second, 'klm');
}));

Deno.test('fs streams: emitClose:false suppresses close on both directions', () => withTempDir('fs-stream-emitclose', async (root) => {
    const file = writeAlphaFile(root);
    const rs = fs.createReadStream(file, { emitClose: false });
    const rsEvents: string[] = [];
    rs.on('data', () => {});
    rs.on('end', () => rsEvents.push('end'));
    rs.on('close', () => rsEvents.push('close'));
    const ws = fs.createWriteStream(join(root, 'out.txt'), { emitClose: false });
    const wsEvents: string[] = [];
    ws.on('finish', () => wsEvents.push('finish'));
    ws.on('close', () => wsEvents.push('close'));
    ws.end('x');
    await sleep(700);
    strictEqual(rsEvents.join('>'), 'end');
    strictEqual(wsEvents.join('>'), 'finish');
}));

Deno.test('fs streams: destroy() mid-read stops cleanly without end', () => withTempDir('fs-stream-destroy', async (root) => {
    const file = join(root, 'big.bin');
    fs.writeFileSync(file, Buffer.alloc(200 * 1024, 0x41));
    const stream = fs.createReadStream(file, { highWaterMark: 1024 });
    const events: string[] = [];
    let got = 0;
    const closed = waitForClose(stream, 3000, 'destroyed read stream did not close');
    stream.on('data', (c) => { got += (c as Uint8Array).length; if (got >= 4096) stream.destroy(); });
    stream.on('end', () => events.push('end'));
    stream.on('error', (e) => events.push(`error:${(e as NodeJS.ErrnoException).code}`));
    stream.once('close', () => events.push('close'));
    await closed;
    strictEqual(events.join('>'), 'close', 'destroy() emits only close');
    strictEqual(stream.destroyed, true);
    ok(got >= 4096);
}));

Deno.test('fs streams: a missing path and a directory report string error codes', () => withTempDir('fs-stream-errors', async (root) => {
    const missing = await drainLate(fs.createReadStream(join(root, 'nope.txt')), 0);
    ok(missing.events.includes('error:ENOENT'), `expected ENOENT, saw ${missing.events.join('>')}`);
    const dir = await drainLate(fs.createReadStream(root), 0);
    ok(dir.events.includes('error:EISDIR'), `expected EISDIR, saw ${dir.events.join('>')}`);
}));

Deno.test('fs streams: WriteStream emits finish before close', () => withTempDir('fs-stream-order', async (root) => {
    const file = join(root, 'out.txt');
    const stream = fs.createWriteStream(file);
    const events: string[] = [];
    stream.on('open', () => events.push('open'));
    stream.on('ready', () => events.push('ready'));
    stream.on('finish', () => events.push('finish'));
    stream.on('close', () => events.push('close'));
    const closed = waitForClose(stream, 3000, 'write stream did not close');
    stream.write('hello ');
    stream.write('world');
    stream.end('!');
    await closed;
    strictEqual(events.join('>'), 'open>ready>finish>close');
    strictEqual(fs.readFileSync(file).toString(), 'hello world!');
    strictEqual(stream.bytesWritten, 12);
}));

Deno.test('fs streams: destroying a pending open preserves the cause for queued writes', () => withTempDir('fs-stream-pending-destroy', async (root) => {
    for (const autoClose of [false, true]) {
        for (const hasCause of [false, true]) {
            const file = join(root, `${autoClose}-${hasCause}.txt`);
            const cause = new Error('destroy before open');
            const stream = fs.createWriteStream(file, { autoClose });
            const events: string[] = [];
            const failures: Array<Error | null | undefined> = [];
            stream.on('error', error => {
                strictEqual(error, cause);
                events.push('error');
            });
            const closed = new Promise<void>(resolve => stream.once('close', () => {
                events.push('close');
                resolve();
            }));
            for (const chunk of ['first', 'second']) {
                stream.write(chunk, error => {
                    failures.push(error);
                    events.push(chunk);
                });
            }
            stream.end((error?: Error | null) => {
                failures.push(error);
                events.push('end');
            });
            stream.destroy(hasCause ? cause : undefined);
            strictEqual(failures.length, 0);
            await closed;
            deepStrictEqual(events, ['first', 'second', 'end', ...(hasCause ? ['error'] : []), 'close']);
            strictEqual(failures.length, 3);
            for (const error of failures) {
                if (hasCause) strictEqual(error, cause);
                else strictEqual((error as NodeJS.ErrnoException).code, 'ERR_STREAM_DESTROYED');
            }
            strictEqual(stream.bytesWritten, 0);
            strictEqual(stream.fd, null);
            strictEqual(stream.closed, true);
            strictEqual(fs.readFileSync(file, 'utf8'), '');
        }
    }
}));

Deno.test('fs streams: WriteStream flags and start position', () => withTempDir('fs-stream-wflags', async (root) => {
    const appendTarget = join(root, 'a.txt');
    fs.writeFileSync(appendTarget, 'BASE');
    const appender = fs.createWriteStream(appendTarget, { flags: 'a' });
    const appendClosed = waitForClose(appender, 2000, 'append stream did not close');
    appender.write('-one');
    appender.end('-two');
    await appendClosed;
    strictEqual(fs.readFileSync(appendTarget).toString(), 'BASE-one-two');
    strictEqual(appender.bytesWritten, 8);

    const patchTarget = join(root, 'b.txt');
    fs.writeFileSync(patchTarget, '0123456789');
    const patcher = fs.createWriteStream(patchTarget, { start: 3, flags: 'r+' });
    const patchClosed = waitForClose(patcher, 2000, 'patch stream did not close');
    patcher.end('XY');
    await patchClosed;
    strictEqual(fs.readFileSync(patchTarget).toString(), '012XY56789');

    const exclusive = join(root, 'c.txt');
    fs.writeFileSync(exclusive, 'X');
    const wx = fs.createWriteStream(exclusive, { flags: 'wx' });
    const errors: string[] = [];
    wx.on('error', (e) => errors.push((e as NodeJS.ErrnoException).code ?? 'null'));
    wx.write('nope');
    await sleep(800);
    // Exactly one 'error'; the open failure used to be reported twice.
    deepStrictEqual(errors, ['EEXIST']);
    strictEqual(fs.readFileSync(exclusive).toString(), 'X');
}));

Deno.test('fs streams: pipe() is byte-exact including a sliced source', () => withTempDir('fs-stream-pipe', async (root) => {
    const src = join(root, 'src.bin');
    const payload = Buffer.alloc(300 * 1024 + 7);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff;
    fs.writeFileSync(src, payload);

    for (const { name, options, expected, timeout } of [
        { name: 'whole', options: { highWaterMark: 1024 }, expected: payload, timeout: 30000 },
        { name: 'slice', options: { start: 100, end: 199 }, expected: payload.subarray(100, 200), timeout: 8000 },
    ]) {
        const target = join(root, `${name}.bin`);
        const writer = fs.createWriteStream(target);
        const reader = fs.createReadStream(src, options);
        const closed = waitForClose(writer, timeout, `${name} pipe did not close`, [reader]);
        reader.pipe(writer);
        await closed;
        ok(fs.readFileSync(target).equals(expected), `${name} pipe must be byte-exact`);
    }
}));

Deno.test('fs utimes: Date, numeric string and fractional seconds all round-trip', () => withTempDir('fs-utimes-forms', async (root) => {
    const p = join(root, 'a.txt');
    fs.writeFileSync(p, 'x');
    const seconds = 1614834367;

    const scalarTimes: Array<[string | number, number]> = [
        [seconds, seconds * 1000],
        ['1614834367', 1614834367000],
        ['123456789.0', 123456789000],
        ['1e3', 1000000],
        [' 1.0 ', 1000],
        ['', 0],
        ['0x10', 16000],
        [' ', 0],
        ['-1.0', -1000],
    ];
    const vm = await import('node:vm');
    const whenMs = 1614834367500;
    const when = new Date(whenMs);
    const overridden = new Date(whenMs);
    Object.defineProperty(overridden, 'getTime', { get() { throw new Error('getTime must not be read'); } });
    const dateTimes: Array<[string, Date]> = [
        ['Date', when],
        ['cross-realm Date', vm.runInNewContext(`new Date(${whenMs})`)],
        ['overridden getTime', overridden],
        ['null prototype Date', Object.setPrototypeOf(new Date(whenMs), null)],
        ['reparented Date', Object.setPrototypeOf(new Date(whenMs), {})],
    ];
    const handle = await fsp.open(p, 'r+');
    try {
        type TimeLike = string | number | Date;
        const updates: Array<[string, (atime: TimeLike, mtime: TimeLike) => void | Promise<void>]> = [
            ['utimesSync', (atime, mtime) => fs.utimesSync(p, atime, mtime)],
            ['fs.utimes callback', (atime, mtime) => new Promise<void>((resolve, reject) => {
                fs.utimes(p, atime, mtime, error => error ? reject(error) : resolve());
            })],
            ['fsp.utimes', (atime, mtime) => fsp.utimes(p, atime, mtime)],
            ['FileHandle.utimes', (atime, mtime) => handle.utimes(atime, mtime)],
            ['lutimesSync', (atime, mtime) => fs.lutimesSync(p, atime, mtime)],
            ['fs.lutimes callback', (atime, mtime) => new Promise<void>((resolve, reject) => {
                fs.lutimes(p, atime, mtime, error => error ? reject(error) : resolve());
            })],
            ['fsp.lutimes', (atime, mtime) => fsp.lutimes(p, atime, mtime)],
        ];
        for (const [name, update] of updates) {
            for (const [value, expectedMs] of scalarTimes) {
                await update(value, value);
                const stat = fs.statSync(p);
                strictEqual(stat.atimeMs, expectedMs, `${name} atime ${JSON.stringify(value)}`);
                strictEqual(stat.mtimeMs, expectedMs, `${name} mtime ${JSON.stringify(value)}`);
            }
            for (const value of ['NaN', NaN, Infinity, -Infinity]) {
                await rejects(async () => update(value, value), { code: 'ERR_INVALID_ARG_TYPE' }, `${name} rejects ${value}`);
            }
            for (const [label, value] of dateTimes) {
                await update(value, value);
                const stat = fs.statSync(p);
                strictEqual(stat.atimeMs, whenMs, `${name} atime ${label}`);
                strictEqual(stat.mtimeMs, whenMs, `${name} mtime ${label}`);
            }
            await update(new Date(NaN), new Date(NaN));
            const preserved = fs.statSync(p);
            strictEqual(preserved.atimeMs, whenMs, `${name} Invalid Date preserves atime`);
            strictEqual(preserved.mtimeMs, whenMs, `${name} Invalid Date preserves mtime`);
            for (const value of [Object.create(Date.prototype), new Proxy(when, {})]) {
                await rejects(async () => update(value, value), { code: 'ERR_INVALID_ARG_TYPE' }, `${name} rejects a fake Date`);
            }
            for (const value of [Number.MAX_VALUE, String(Number.MAX_VALUE), String(-Number.MAX_VALUE)]) {
                for (const [atime, mtime] of [[value, when], [when, value]] as const) {
                    await rejects(async () => update(atime, mtime), (error: unknown) => {
                        ok(error instanceof RangeError, `${name} rejects ${String(value)} as a range error`);
                        strictEqual((error as NodeJS.ErrnoException).code, undefined);
                        return true;
                    });
                    const unchanged = fs.statSync(p);
                    strictEqual(unchanged.atimeMs, whenMs, `${name} rejected atime stays unchanged`);
                    strictEqual(unchanged.mtimeMs, whenMs, `${name} rejected mtime stays unchanged`);
                }
            }
            await rejects(async () => update(Number.MAX_VALUE, 'NaN'), { code: 'ERR_INVALID_ARG_TYPE' }, `${name} validates mtime before the native range check`);
            for (const value of [-Number.MAX_VALUE, 'Infinity', '-Infinity', '1e1000']) {
                await update(value, value);
                const now = fs.statSync(p);
                ok(Math.abs(now.atimeMs - Date.now()) < 60000, `${name} ${value} atime means now`);
                ok(Math.abs(now.mtimeMs - Date.now()) < 60000, `${name} ${value} mtime means now`);
            }
        }
        await handle.utimes(seconds, seconds);
    } finally {
        await handle.close();
    }
    strictEqual(fs.statSync(p).mtimeMs, seconds * 1000, 'FileHandle.utimes survives close');
    const fd = fs.openSync(p, 'r+');
    fs.futimesSync(fd, seconds + 1, seconds + 1);
    fs.closeSync(fd);
    strictEqual(fs.statSync(p).mtimeMs, (seconds + 1) * 1000, 'futimesSync survives close');
    await rejects(() => handle.utimes(Number.MAX_VALUE, 'NaN'), { code: 'EBADF' });

    fs.utimesSync(p, 1614834367.25, 1614834367.75);
    strictEqual(fs.statSync(p).mtimeMs, 1614834367750, 'fractional seconds keep ms');

    // Node maps a negative timestamp to "now".
    fs.utimesSync(p, -1, -1);
    ok(Math.abs(fs.statSync(p).mtimeMs - Date.now()) < 60000, 'negative means now');

    for (const bad of [NaN, Infinity, null, {}, true]) {
        throws(
            () => fs.utimesSync(p, bad as unknown as number, bad as unknown as number),
            (e: unknown) => (e as NodeJS.ErrnoException).code === 'ERR_INVALID_ARG_TYPE',
            `utimesSync must reject ${String(bad)}`,
        );
    }
}));

Deno.test('fs watchFile: bigint polling stops only the removed listener', () => withTempDir('fs-watchfile-unwatch', async (root) => {
    const p = join(root, 'a.txt');
    fs.writeFileSync(p, 'a');
    let a = 0, b = 0;
    let statType = 'never fired';
    const first = () => { a++; };
    const second = (curr: fs.BigIntStats) => {
        b++;
        statType = typeof curr.mtimeMs;
    };
    fs.watchFile(p, { interval: 60, bigint: true }, first);
    fs.watchFile(p, { interval: 60, bigint: true }, second);
    try {
        await sleep(150);
        fs.unwatchFile(p, first);
        fs.writeFileSync(p, 'bb-longer');
        await sleep(800);
        strictEqual(a, 0, 'the removed listener must not fire');
        ok(b > 0, 'the remaining listener must still fire');
        strictEqual(statType, 'bigint');
    } finally {
        fs.unwatchFile(p);
    }
}));

Deno.test('fs watch: a missing path throws ENOENT as a string code', () => withTempDir('fs-watch-missing', (root) => {
    throws(
        () => fs.watch(join(root, 'nope-zz')),
        (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT',
        'fs.watch on a missing path must throw ENOENT',
    );
}));

Deno.test('fs FileHandle: createReadStream / createWriteStream own the handle', () => withTempDir('fs-fh-streams', async (root) => {
    const file = writeAlphaFile(root);

    for (const { options, expected } of [
        { options: {}, expected: ALPHA },
        { options: { start: 2, end: 5 }, expected: 'cdef' },
    ]) {
        const reader = await fsp.open(file, 'r');
        const result = await drainLate(reader.createReadStream(options), 'sync');
        strictEqual(result.data.toString(), expected);
        deepStrictEqual(result.events, ['end', 'close']);
        await rejects(() => reader.stat(), (e: unknown) => (e as NodeJS.ErrnoException).code === 'EBADF');
    }

    const out = join(root, 'out.txt');
    const writer = await fsp.open(out, 'w');
    const ws = writer.createWriteStream();
    const closed = waitForClose(ws, 3000, 'FileHandle write stream did not close');
    ws.end('viaFhStream');
    await closed;
    strictEqual(fs.readFileSync(out).toString(), 'viaFhStream');
    await rejects(
        () => writer.stat(),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'EBADF',
        'createWriteStream must close its owning FileHandle',
    );
}));

Deno.test('fs FileHandle: readableWebStream and readLines', () => withTempDir('fs-fh-web', async (root) => {
    const file = writeAlphaFile(root);
    const invalid = await fsp.open(file, 'r');
    try {
        throws(() => invalid.readableWebStream([] as unknown as { autoClose?: boolean }), { code: 'ERR_INVALID_ARG_TYPE' });
        throws(() => invalid.readableWebStream(), { code: 'ERR_INVALID_STATE' });
    } finally {
        await invalid.close();
    }
    for (const autoClose of [undefined, false, true]) {
        for (const exit of ['eof', 'cancel', 'pending-cancel']) {
            const handle = await fsp.open(file, 'r');
            try {
                await handle.read(Buffer.alloc(2), 0, 2, null);
                const readStarted = Promise.withResolvers<void>();
                if (exit === 'pending-cancel') {
                    const originalRead = handle.read;
                    handle.read = ((...args: Parameters<typeof originalRead>) => {
                        const reading = Reflect.apply(originalRead, handle, args);
                        readStarted.resolve();
                        return reading;
                    }) as typeof originalRead;
                }
                const web = handle.readableWebStream(autoClose === undefined ? undefined : { autoClose });
                const reader = web.getReader();
                if (exit === 'eof') {
                    const chunks: Buffer[] = [];
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        ok(value instanceof Uint8Array, 'web stream chunks are Uint8Array');
                        chunks.push(Buffer.from(value));
                    }
                    strictEqual(Buffer.concat(chunks).toString(), ALPHA.slice(2));
                } else if (exit === 'pending-cancel') {
                    const reading = reader.read();
                    await readStarted.promise;
                    const cancelling = reader.cancel();
                    ok(handle.fd >= 0, 'a pending native read keeps the handle open');
                    strictEqual((await reading).done, true);
                    await cancelling;
                } else {
                    await reader.cancel();
                }
                if (autoClose) {
                    await rejects(handle.stat(), { code: 'EBADF' });
                    strictEqual(handle.fd, -1);
                } else {
                    strictEqual((await handle.stat()).size, ALPHA.length);
                    if (exit === 'cancel') strictEqual(await handle.readFile('utf8'), ALPHA.slice(2));
                }
                throws(() => handle.readableWebStream(), { code: 'ERR_INVALID_STATE' });
            } finally {
                await handle.close();
            }
        }
    }

    for (const autoClose of [false, true]) {
        const handle = await fsp.open(file, 'r');
        try {
            const failure = new Error('web stream read failed');
            handle.read = async () => { throw failure; };
            const reader = handle.readableWebStream({ autoClose }).getReader();
            await rejects(reader.read(), error => error === failure);
            strictEqual((await handle.stat()).size, ALPHA.length);
        } finally {
            await handle.close();
        }
    }

    for (const { name, content, expected } of [
        { name: 'lines.txt', content: 'a\nb\r\nc\n', expected: ['a', 'b', 'c'] },
        { name: 'nl.txt', content: 'x\ny', expected: ['x', 'y'] },
    ]) {
        const file = join(root, name);
        fs.writeFileSync(file, content);
        const lineHandle = await fsp.open(file, 'r');
        const seen: string[] = [];
        for await (const line of lineHandle.readLines()) seen.push(line);
        deepStrictEqual(seen, expected, name);
    }
}));

Deno.test('fs FileHandle: aborted operations use ABORT_ERR', () => withTempDir('fs-fh-shape', async (root) => {
    const file = writeAlphaFile(root);
    const handle = await fsp.open(file, 'r');
    // Measured Node v24.18.0: an AbortError (not a DOMException) with
    // code 'ABORT_ERR' and signal.reason on `.cause`.
    const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError' && 'code' in error && error.code === 'ABORT_ERR';
    await rejects(() => handle.readFile({ signal: AbortSignal.abort() }), isAbort);
    await handle.close();
    await rejects(() => fsp.readFile(file, { signal: AbortSignal.abort() }), isAbort);
    await rejects(() => fsp.writeFile(join(root, 'w.txt'), 'x', { signal: AbortSignal.abort() }), isAbort);
}));

Deno.test('fs metadata: realpath.native resolves the same path synchronously and by callback', () => withTempDir('fs-realpath-native', async (root) => {
    const file = join(root, 'a.txt');
    fs.writeFileSync(file, 'x');
    const viaCallback = await new Promise<string>((resolve, reject) =>
        fs.realpath.native(file, (e, p) => e ? reject(e) : resolve(p as string)));
    for (const resolved of [viaCallback, fs.realpathSync.native(file)]) {
        strictEqual(resolved.replace(/\\/g, '/').toLowerCase(), fs.realpathSync(file).replace(/\\/g, '/').toLowerCase());
    }
}));

Deno.test('fs metadata: junction lstat/stat/readlink match Node', () => withTempDir('fs-junction', async (root) => {
    const targetDir = join(root, 'sub');
    fs.mkdirSync(targetDir);
    fs.writeFileSync(join(targetDir, 'inner.txt'), 'i');
    const link = join(root, 'jnc');
    try {
        fs.symlinkSync(targetDir, link, 'junction');
    } catch {
        return; // no privilege to create reparse points here
    }
    const viaStat = fs.statSync(link);
    const viaLstat = fs.lstatSync(link);
    strictEqual(viaStat.isDirectory(), true, 'stat follows the junction');
    strictEqual(viaStat.isSymbolicLink(), false);
    strictEqual(viaLstat.isDirectory(), false, 'lstat does not follow');
    strictEqual(viaLstat.isSymbolicLink(), true);
    // readlink on a junction must resolve, not fail with a blank message.
    const resolved = String(fs.readlinkSync(link)).replace(/\\/g, '/').replace(/\/$/, '');
    strictEqual(resolved.toLowerCase(), targetDir.replace(/\\/g, '/').toLowerCase());
    deepStrictEqual(fs.readdirSync(link), ['inner.txt'], 'reads through the junction');
    const entry = fs.readdirSync(root, { withFileTypes: true }).find((e) => e.name === 'jnc');
    ok(entry, 'junction appears in readdir');
    strictEqual(entry.isSymbolicLink(), true);
    strictEqual(entry.isDirectory(), false);
}));

Deno.test('fs metadata: stat field types and bigint stats', () => withTempDir('fs-stat-shape', async (root) => {
    const file = join(root, 'a.txt');
    fs.writeFileSync(file, 'hello');
    const st = fs.statSync(file);
    for (const key of ['dev', 'ino', 'mode', 'nlink', 'size', 'blksize', 'blocks', 'atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs']) {
        strictEqual(typeof (st as unknown as Record<string, unknown>)[key], 'number', `stat.${key}`);
    }
    for (const key of ['atime', 'mtime', 'ctime', 'birthtime']) {
        ok((st as unknown as Record<string, unknown>)[key] instanceof Date, `stat.${key} is a Date`);
    }
    strictEqual(st.size, 5);
    ok(st.blksize > 0, 'blksize is positive');
    ok(Math.abs(st.mtimeMs - st.mtime.getTime()) < 2, 'mtimeMs agrees with mtime');
    strictEqual((st.mode & 0o170000) === 0o100000, true, 'regular-file mode bit');

    const big = fs.statSync(file, { bigint: true });
    for (const key of ['size', 'mode', 'mtimeMs', 'mtimeNs', 'birthtimeNs']) {
        strictEqual(typeof (big as unknown as Record<string, unknown>)[key], 'bigint', `bigint stat.${key}`);
    }
    strictEqual(big.size, 5n);
    strictEqual(big.mtimeNs / 1000000n, big.mtimeMs, 'Ns and Ms agree');
    ok(big.mtime instanceof Date, 'bigint stats still expose Dates');
}));

Deno.test('fs metadata: cp/cpSync honour directory conflicts, recursive filters and timestamps', () => withTempDir('fs-cp', async (root) => {
    const src = join(root, 'src');
    fs.mkdirSync(join(src, 'd1', 'd2'), { recursive: true });
    fs.writeFileSync(join(src, 'f.txt'), 'F');
    fs.writeFileSync(join(src, 'd1', 'g.txt'), 'G');
    fs.writeFileSync(join(src, 'd1', 'd2', 'h.log'), 'H');
    const listing = (p: string) => fs.readdirSync(p, { recursive: true }).map((s) => String(s).replace(/\\/g, '/')).sort();

    fs.cpSync(src, join(root, 'full'), { recursive: true });
    deepStrictEqual(listing(join(root, 'full')), ['d1', 'd1/d2', 'd1/d2/h.log', 'd1/g.txt', 'f.txt']);

    throws(
        () => fs.cpSync(src, join(root, 'nope')),
        (e: unknown) => (e as NodeJS.ErrnoException).code === 'ERR_FS_EISDIR',
        'a directory without recursive must throw',
    );

    fs.cpSync(src, join(root, 'filtered'), { recursive: true, filter: (s) => !s.endsWith('.log') });
    deepStrictEqual(listing(join(root, 'filtered')), ['d1', 'd1/d2', 'd1/g.txt', 'f.txt']);

    throws(
        () => fs.cpSync(src, join(src, 'inner'), { recursive: true }),
        (e: unknown) => (e as NodeJS.ErrnoException).code === 'ERR_FS_CP_EINVAL',
        'copying into itself must throw',
    );

    await fsp.cp(src, join(root, 'async'), { recursive: true });
    deepStrictEqual(listing(join(root, 'async')), ['d1', 'd1/d2', 'd1/d2/h.log', 'd1/g.txt', 'f.txt']);
    await fsp.cp(src, join(root, 'asyncFiltered'), { recursive: true, filter: async (s) => !s.endsWith('g.txt') });
    deepStrictEqual(listing(join(root, 'asyncFiltered')), ['d1', 'd1/d2', 'd1/d2/h.log', 'f.txt']);

    const existing = join(root, 'existing');
    fs.mkdirSync(existing);
    fs.writeFileSync(join(existing, 'keep.txt'), 'KEEP');
    const conflictOptions = { recursive: true, force: false, errorOnExist: true };
    for (const copy of [
        () => fs.cpSync(src, existing, conflictOptions),
        () => fsp.cp(src, existing, conflictOptions),
        () => new Promise<void>((resolve, reject) => {
            fs.cp(src, existing, conflictOptions, error => error ? reject(error) : resolve());
        }),
    ]) {
        await rejects(async () => copy(), { code: 'ERR_FS_CP_EEXIST' });
        deepStrictEqual(listing(existing), ['keep.txt']);
    }
    fs.writeFileSync(join(existing, 'f.txt'), 'UNCHANGED');
    fs.cpSync(src, existing, { recursive: true, force: false, errorOnExist: false });
    strictEqual(fs.readFileSync(join(existing, 'f.txt'), 'utf8'), 'UNCHANGED');
    strictEqual(fs.readFileSync(join(existing, 'd1', 'g.txt'), 'utf8'), 'G');
    fs.cpSync(src, existing, { ...conflictOptions, force: true });
    strictEqual(fs.readFileSync(join(existing, 'f.txt'), 'utf8'), 'F');
    strictEqual(fs.readFileSync(join(existing, 'keep.txt'), 'utf8'), 'KEEP');

    // cpSync must carry timestamps across when asked; this rode on the
    // seconds-as-milliseconds bug and produced a 1970 mtime.
    const stamped = join(root, 'stamped.txt');
    fs.utimesSync(join(src, 'f.txt'), 1300000000, 1300000000);
    fs.cpSync(join(src, 'f.txt'), stamped, { preserveTimestamps: true });
    strictEqual(fs.statSync(stamped).mtimeMs, 1300000000000);
}));

Deno.test('fs metadata: opendir, Dirent and mkdir recursive', () => withTempDir('fs-dir', async (root) => {
    fs.mkdirSync(join(root, 'sub'));
    fs.writeFileSync(join(root, 'f.txt'), 'x');

    const dir = fs.opendirSync(root);
    const seen: string[] = [];
    for (;;) {
        const entry = dir.readSync();
        if (entry === null) break;
        seen.push(`${entry.name}:${entry.isDirectory() ? 'D' : 'F'}`);
    }
    deepStrictEqual(seen.sort(), ['f.txt:F', 'sub:D']);
    dir.closeSync();
    throws(() => dir.readSync(), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ERR_DIR_CLOSED');

    const asyncDir = await fsp.opendir(root);
    const names: string[] = [];
    for await (const entry of asyncDir) names.push(entry.name);
    deepStrictEqual(names.sort(), ['f.txt', 'sub']);

    // mkdir recursive returns the first directory it created.
    const created = fs.mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true });
    strictEqual(String(created).replace(/\\/g, '/').endsWith('/a'), true, `got ${created}`);
    strictEqual(fs.mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true }), undefined, 'no-op returns undefined');
    const deeper = fs.mkdirSync(join(root, 'a', 'b', 'c', 'd'), { recursive: true });
    strictEqual(String(deeper).replace(/\\/g, '/').endsWith('/a/b/c/d'), true, `got ${deeper}`);
    strictEqual(String(await fsp.mkdir(join(root, 'x', 'y'), { recursive: true })).replace(/\\/g, '/').endsWith('/x'), true);
}));

Deno.test('fs readFile with flags reads zero-size sources and stops at early EOF', async () => {
    const asyncfs = import.meta.use('asyncfs');
    const descriptor = Object.getOwnPropertyDescriptor(asyncfs, 'open')!;
    try {
        for (const size of [0, 100]) {
            let closes = 0;
            Object.defineProperty(asyncfs, 'open', {
                ...descriptor,
                value: async () => {
                    const bytes = Buffer.from('source bytes');
                    let offset = 0;
                    return {
                        async stat() { return { size }; },
                        async read(buffer: Uint8Array) {
                            if (offset === bytes.length) return null;
                            const count = Math.min(buffer.length, 3, bytes.length - offset);
                            buffer.set(bytes.subarray(offset, offset + count));
                            offset += count;
                            return count;
                        },
                        async close() { closes++; },
                    };
                },
            });
            const ignoredPath = join(Deno.cwd(), 'ignored-path');
            strictEqual(await fsp.readFile(ignoredPath, { flag: 'r', encoding: 'utf8' }), 'source bytes');
            strictEqual(await new Promise<string>((resolve, reject) => {
                fs.readFile(ignoredPath, { flag: 'r', encoding: 'utf8' }, (error, data) => {
                    if (error) reject(error);
                    else resolve(data);
                });
            }), 'source bytes');
            strictEqual(closes, 2);
        }
    } finally {
        Object.defineProperty(asyncfs, 'open', descriptor);
    }
});
