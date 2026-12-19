import { ok, rejects, strictEqual, throws } from 'node:assert';
import Bun, { stderr, stdin, stdout } from 'bun';
import { join } from 'node:path';
import { chmodSync, closeSync, fstatSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { shadowBufferGetters } from '../_helpers/bun-parser';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const nativeFs = import.meta.use('fs');
const asyncFs = import.meta.use('asyncfs');
const streams = import.meta.use('streams');

Deno.test({ name: 'bun.file.writer: buffered writes flush through end()', timeout: 10000 }, async () => {
    await withTempDir('file-sink', (dir) => {
        const path = join(dir, 'sink.txt');
        const sink = Bun.file(path).writer();
        strictEqual(sink.write('hello '), 6);
        strictEqual(sink.write(new Uint8Array([119, 111])), 2); // "wo"
        strictEqual(sink.flush(), 8);
        // The file is readable before end(); end() contributes no more bytes.
        strictEqual(readFileSync(path, 'utf8'), 'hello wo');
        strictEqual(sink.write('rld'), 3);
        strictEqual(sink.end(), 3);
        strictEqual(readFileSync(path, 'utf8'), 'hello world');
        throws(() => sink.write(null as never), TypeError);
        strictEqual(sink.write('late'), true);
        strictEqual(sink.flush(), true);
        strictEqual(sink.end(), 0);
    });
});

Deno.test({ name: 'bun.file.writer: highWaterMark is an advisory hint and options are validated', timeout: 10000 }, async () => {
    await withTempDir('file-sink-hwm', (dir) => {
        const path = join(dir, 'eager.txt');
        const sink = Bun.file(path).writer({ highWaterMark: 4 });
        sink.write('abc');
        strictEqual(readFileSync(path, 'utf8'), '');
        sink.write('d');
        strictEqual(readFileSync(path, 'utf8'), '');
        strictEqual(sink.flush(), 4);
        strictEqual(readFileSync(path, 'utf8'), 'abcd');
        const chunk = new Uint8Array(1000).fill(65);
        for (let index = 0; index < 4; index++) strictEqual(sink.write(chunk), 1000);
        strictEqual(readFileSync(path).byteLength, 4);
        strictEqual(sink.write(chunk), 5000);
        chunk.fill(66);
        strictEqual(readFileSync(path, 'utf8'), 'abcd' + 'A'.repeat(5000));
        strictEqual(sink.write(new Uint8Array(4096).fill(67)), 4096);
        strictEqual(sink.write('tail'), 4);
        strictEqual(readFileSync(path).byteLength, 9100);
        strictEqual(sink.flush(), 4);
        strictEqual(sink.end(), 0);
        throws(() => Bun.file(path).writer('x' as never), TypeError);
        const permissive = Bun.file(join(dir, 'permissive.txt')).writer({ highWaterMark: -1 });
        permissive.start('ignored' as never);
        strictEqual(permissive.write('ok'), 2);
        strictEqual(permissive.end(), 2);
    });
});

Deno.test({ name: 'bun.file.writer: retries partial flushes without replay and preserves borrowed descriptors', timeout: 10000 }, async () => {
    await withTempDir('file-sink-retry', (dir) => {
        const originalPwrite = nativeFs.pwrite;
        for (const phase of ['buffer', 'pending'] as const) {
            const path = join(dir, `${phase}.txt`);
            const sink = Bun.file(path).writer();
            sink.write('prefix');
            const chunk = new Uint8Array(4096).fill(65);
            const failure = new Error(`partial ${phase} failure`);
            let calls = 0;
            Reflect.set(nativeFs, 'pwrite', (fd: number, bytes: Uint8Array, offset: number) => {
                calls++;
                if (calls === 1) {
                    return originalPwrite(fd, phase === 'buffer' ? bytes.subarray(0, 2) : bytes, offset);
                }
                if (calls === 2 && phase === 'pending') return originalPwrite(fd, bytes.subarray(0, 17), offset);
                throw failure;
            });
            try {
                throws(() => sink.write(chunk), failure);
            } finally {
                Reflect.set(nativeFs, 'pwrite', originalPwrite);
            }
            chunk.fill(66);
            if (phase === 'buffer') {
                strictEqual(sink.flush(), 4100);
                strictEqual(sink.end(), 0);
            } else {
                strictEqual(sink.write('!'), 4080);
                strictEqual(sink.end(), 1);
            }
            strictEqual(readFileSync(path, 'utf8'), 'prefix' + 'A'.repeat(4096) + (phase === 'pending' ? '!' : ''));
        }

        const path = join(dir, 'borrowed.txt');
        const fd = openSync(path, 'w+');
        try {
            const sink = Bun.file(fd).writer();
            strictEqual(sink.write(new Uint8Array(4096).fill(68)), 4096);
            strictEqual(sink.end(), 0);
            strictEqual(fstatSync(fd).size, 4096);
            strictEqual(readFileSync(path, 'utf8'), 'D'.repeat(4096));
        } finally {
            closeSync(fd);
        }

        const readonlyFd = openSync(path, 'r');
        try {
            const sink = Bun.file(readonlyFd).writer();
            sink.write('blocked');
            throws(() => sink.flush(), (error: unknown) => {
                const failure = error as NodeJS.ErrnoException;
                strictEqual(failure.code, 'EBADF');
                strictEqual(failure.syscall, 'write');
                strictEqual(failure.path, undefined);
                strictEqual(typeof failure.errno, 'number');
                return true;
            });
            throws(() => sink.end(), { code: 'EBADF', syscall: 'write' });
            strictEqual(fstatSync(readonlyFd).size, 4096);
        } finally {
            closeSync(readonlyFd);
        }
    });
});

Deno.test({ name: 'bun.file.writer: overwrites without truncation and end(error) flushes pending data', timeout: 10000 }, async () => {
    await withTempDir('file-sink-trunc', async (dir) => {
        const path = join(dir, 'trunc.txt');
        writeFileSync(path, 'previous content');
        const before = statSync(path);
        if (Deno.build.os !== 'windows') chmodSync(path, 0o200);
        const sink = Bun.file(path).writer();
        strictEqual(sink.flush(), 0);
        sink.write('new');
        sink.flush();
        strictEqual(sink.end(), 0);
        const after = statSync(path);
        strictEqual(after.ino, before.ino);
        strictEqual(after.size, before.size);
        if (Deno.build.os !== 'windows') {
            strictEqual(after.mode & 0o777, 0o200);
            chmodSync(path, 0o600);
        }
        strictEqual(readFileSync(path, 'utf8'), 'newvious content');

        const errorPath = join(dir, 'error.txt');
        const failing = Bun.file(errorPath).writer();
        failing.write('dropped');
        const error = new Error('sink failure');
        strictEqual(failing.end(error), 7);
        // Double end is an idempotent no-op, matching the subprocess FileSink.
        strictEqual(failing.end(new Error('again')), 0);
        strictEqual(readFileSync(errorPath, 'utf8'), 'dropped');
    });
});

Deno.test({ name: 'bun.file.writer: rejects Blob chunks and creates the target eagerly', timeout: 10000 }, async () => {
    await withTempDir('file-sink-inputs', (dir) => {
        const path = join(dir, 'created.txt');
        const sink = Bun.file(path).writer();
        strictEqual(readFileSync(path, 'utf8'), '');
        throws(() => sink.write(new Blob(['not accepted']) as never), {
            name: 'TypeError',
            message: 'write() expects a string, ArrayBufferView, or ArrayBuffer',
        });
        strictEqual(sink.write(new DataView(new Uint8Array([1, 2]).buffer)), 2);
        strictEqual(sink.end(null as never), 2);
        strictEqual(readFileSync(path).toString('hex'), '0102');
    });
});

Deno.test({ name: 'bun.file.writer: FIFO requires a reader and writes sequentially', ignore: Deno.build.os === 'windows', timeout: 10000 }, async () => {
    await withTempDir('file-sink-fifo', async (dir) => {
        const path = join(dir, 'pipe');
        let stage = 'create FIFO';
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        stage = 'reject writer without a reader';
        throws(() => Bun.file(path).writer(), { code: 'ENXIO', syscall: 'open', path });
        stage = 'open nonblocking reader for writer';
        const initial = nativeFs.open(path, nativeFs.OPEN_RDONLY | nativeFs.OPEN_NONBLOCK);
        const sink = Bun.file(path).writer();
        nativeFs.close(initial);
        stage = 'verify EPIPE with no reader';
        sink.write('discard');
        throws(() => sink.flush(), { code: 'EPIPE', syscall: 'write' });
        // Darwin's kqueue backend does not reliably report FIFO EOF when the
        // last writer closes. Keep the EOF assertion while using libuv's
        // async file read fallback on that platform; other hosts exercise the
        // native Pipe path used by FileSink directly.
        const darwinReader = Deno.build.os === 'darwin'
            ? await asyncFs.open(path, 'r')
            : undefined;
        const reader = darwinReader ? undefined : new streams.Pipe();
        reader?.open(nativeFs.open(path, nativeFs.OPEN_RDONLY | nativeFs.OPEN_NONBLOCK));
        try {
            stage = 'write and flush initial bytes';
            strictEqual(sink.write('abc'), 3);
            strictEqual(sink.flush(), 3);
            const payload = Buffer.alloc(1024 * 1024, 65);
            stage = 'queue backpressured payload';
            const pending = sink.write(payload);
            ok(pending instanceof Promise);
            pending.catch(() => {});
            strictEqual(sink.write('tail'), pending);
            strictEqual(sink.flush(true), pending);
            strictEqual(sink.end(), pending);
            strictEqual(sink.end(), pending);
            const expected = Buffer.concat([Buffer.from('abc'), payload, Buffer.from('tail')]);
            payload.fill(66);
            const buffer = Buffer.alloc(65536);
            let received = 0;
            try {
                stage = 'drain FIFO through EOF';
                const drain = (async () => {
                    for (;;) {
                        const count = darwinReader ? await darwinReader.read(buffer) : await reader!.read(buffer);
                        if (!count) break;
                        ok(buffer.subarray(0, count).equals(expected.subarray(received, received + count)));
                        received += count;
                    }
                })();
                drain.catch(() => {});
                await withTimeout(drain, 7000, 'FIFO reader did not drain through EOF');
                stage = 'await pending write completion';
                strictEqual(await withTimeout(pending, 1500, 'FIFO write did not finish after draining'), payload.byteLength + 4);
                strictEqual(received, expected.byteLength);
            } catch (error) {
                throw new Error(`FIFO writer case failed during ${stage}`, { cause: error });
            }
        } finally {
            if (darwinReader) await darwinReader.close();
            else reader!.close();
        }
    });
});

Deno.test({ name: 'bun.file.writer: binary chunks use cross-realm brands and intrinsic view slots', timeout: 10000 }, async () => {
    await withTempDir('file-sink-binary', (dir) => {
        const foreign = runInNewContext(`(() => {
            const buffer = new ArrayBuffer(8);
            new Uint8Array(buffer).set([10, 11, 12, 13, 14, 15, 16, 17]);
            const typed = new Uint16Array(buffer, 2, 2);
            const data = new DataView(buffer, 5, 2);
            const result = { buffer, typed, data };
            if (typeof SharedArrayBuffer === 'function') {
                const shared = new SharedArrayBuffer(4);
                new Uint8Array(shared).set([21, 22, 23, 24]);
                result.shared = shared;
                result.sharedView = new Uint8Array(shared, 1, 2);
            }
            return result;
        })()`);
        for (const value of Object.values(foreign) as object[]) shadowBufferGetters(value);

        const path = join(dir, 'binary.bin');
        const sink = Bun.file(path).writer();
        strictEqual(sink.write(foreign.buffer), 8);
        strictEqual(sink.write(foreign.typed), 4);
        strictEqual(sink.write(foreign.data), 2);
        const expected = [10, 11, 12, 13, 14, 15, 16, 17, 12, 13, 14, 15, 15, 16];
        if (foreign.shared) {
            strictEqual(sink.write(foreign.shared), 4);
            strictEqual(sink.write(foreign.sharedView), 2);
            expected.push(21, 22, 23, 24, 22, 23);
        }

        const detached = new ArrayBuffer(4);
        const detachedTyped = new Uint8Array(detached, 1, 2);
        const detachedData = new DataView(detached, 1, 2);
        structuredClone(detached, { transfer: [detached] });
        strictEqual(sink.write(detached), 0);
        strictEqual(sink.write(detachedTyped), 0);
        strictEqual(sink.write(detachedData), 0);

        for (const value of [new Proxy(foreign.buffer, {}), new Proxy(foreign.typed, {})]) {
            throws(() => sink.write(value), {
                name: 'TypeError',
                message: 'write() expects a string, ArrayBufferView, or ArrayBuffer',
                code: 'ERR_INVALID_ARG_TYPE',
            });
        }
        strictEqual(sink.end(), expected.length);
        strictEqual(readFileSync(path).toString('hex'), Buffer.from(expected).toString('hex'));
    });
});

Deno.test({ name: 'bun.file.writer: method restrictions and receiver brands', timeout: 10000 }, async () => {
    await withTempDir('file-sink-shape', (dir) => {
        const sink = Bun.file(join(dir, 'shape.txt')).writer();
        const prototype = Object.getPrototypeOf(sink) as Record<string, Function>;

        for (const name of ['start', 'write', 'flush', 'end'] as const) {
            throws(() => Reflect.apply(prototype[name], {}, name === 'write' ? ['x'] : []), {
                name: 'TypeError',
                message: 'Expected FileSink',
                code: 'ERR_INVALID_THIS',
            });
        }

        throws(() => new (sink.constructor as new () => object)(), {
            name: 'TypeError',
            message: 'Illegal constructor',
            code: 'ERR_ILLEGAL_CONSTRUCTOR',
        });
        strictEqual(Reflect.apply(prototype.ref, null, []), undefined);
        strictEqual(Reflect.apply(prototype.unref, {}, []), undefined);
        strictEqual(sink.end(), 0);
    });
});

Deno.test({ name: 'bun.stdio.writer: incremental writes over the fixed descriptor', timeout: 5000 }, async () => {
    const sink = stdout.writer({ highWaterMark: 4 });
    strictEqual(sink.write('sink'), 4);
    strictEqual(sink.write('-probe'), 6);
    strictEqual(sink.flush(), 10);
    strictEqual(sink.end(), 0); // the fd stays open
    strictEqual(sink.end(), 0);
    throws(() => stdin.writer(), /not writable/);
    await rejects(() => stderr.text(), /not readable/);
});
