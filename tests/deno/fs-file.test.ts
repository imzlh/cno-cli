import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withFile } from '../_helpers/deno-file';
import { withTempDir, withTempPath } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const nativeError = import.meta.use('error');
const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const asfs = import.meta.use('asyncfs');

function fileWithHandle(handle: object, tty?: object): Record<string, unknown> {
    const ctor = Reflect.get(Deno, 'FsFile') as { prototype: object };
    const file = Object.create(ctor.prototype) as Record<string, unknown>;
    Reflect.set(file, '$closed', false);
    Reflect.set(file, '$queue', undefined);
    Reflect.set(file, '$handle', handle);
    Reflect.set(file, '$tty', tty);
    return file;
}

async function withFsFileStage<T>(run: (setStage: (stage: string) => void) => Promise<T>): Promise<T> {
    let stage = 'initialization';
    try {
        return await run((next) => { stage = next; });
    } catch (cause) {
        const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
        const error = new Error(`FsFile operation failed during ${stage}: ${detail}`);
        const causeStack = typeof cause === 'object' && cause !== null && 'stack' in cause &&
                typeof cause.stack === 'string'
            ? cause.stack
            : undefined;
        if (causeStack) error.stack = `${error.stack ?? error.message}\nCaused by:\n${causeStack}`;
        throw Object.assign(error, { cause });
    }
}

Deno.test('deno FsFile upstream: default read survives invalid seek and open accepts URL create paths', () => withTempDir('deno-fsfile', async (dir) => {
    const existing = join(dir, 'default-read.txt');
    Deno.writeTextFileSync(existing, 'default read');

    await withFile(await Deno.open(existing), async (defaultOpen) => {
        await rejects(() => defaultOpen.seek(1, -1 as Deno.SeekMode), TypeError);
        const buf = new Uint8Array(12);
        strictEqual(await defaultOpen.read(buf), 12);
        strictEqual(decodeUtf8(buf), 'default read');
    });

    for (const synchronous of [true, false]) {
        const url = new URL(`file://${join(dir, `${synchronous ? 'sync' : 'async'}-url.txt`)}`);
        let mode = 0o626;
        let write = true;
        const reads: string[] = [];
        const options = {
            get write() { reads.push('write'); return write; },
            createNew: true,
            get mode() { reads.push('mode'); return mode; },
        };
        const opened = synchronous ? Deno.openSync(url, options) : Deno.open(url, options);
        deepStrictEqual(reads.slice(0, 2), ['write', 'mode']);
        write = false;
        mode = 0o600;
        await withFile(await opened, file => {
            strictEqual(file.writeSync(Uint8Array.of(42)), 1);
        });
        const info = synchronous ? Deno.statSync(url) : await Deno.stat(url);
        strictEqual(info.isFile, true);
        if (Deno.build.os !== 'windows') {
            strictEqual(info.mode! & 0o777, 0o626 & ~Deno.umask());
        }
    }
}));

Deno.test({ name: 'deno open: queued relative path retains cwd across chdir', ignore: Deno.build.os === 'windows', timeout: 10000 }, () => withTempDir('deno-open-cwd', async (root) => {
    const original = Deno.cwd();
    const other = join(root, 'other');
    const fifo = join(root, 'blocked.fifo');
    const ready = join(root, 'ready');
    const result = join(root, 'result');
    const script = join(root, 'child.ts');
    Deno.mkdirSync(other);
    Deno.writeTextFileSync(join(root, 'target.txt'), 'A');
    Deno.writeTextFileSync(join(other, 'target.txt'), 'B');
    strictEqual(new Deno.Command('mkfifo', { args: [fifo] }).outputSync().code, 0);
    Deno.writeTextFileSync(script, `
        const [fifo, other, ready, result] = Deno.args;
        const blocked = Deno.open(fifo);
        const target = Deno.open('target.txt');
        Deno.chdir(other);
        Deno.writeTextFileSync(ready, 'ready');
        const fifoFile = await blocked;
        fifoFile.close();
        const file = await target;
        const buffer = new Uint8Array(1);
        await file.read(buffer);
        file.close();
        Deno.writeTextFileSync(result, new TextDecoder().decode(buffer));
    `);

    const child = new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
        args: ['run', '--no-lock', script, fifo, other, ready, result],
        cwd: root,
        env: { UV_THREADPOOL_SIZE: '1' },
        stdin: 'null',
        stdout: 'null',
        stderr: 'piped',
    }).spawn();
    const status = child.status;
    let exited = false;
    let fifoHandle: Deno.FsFile | undefined;
    try {
        const deadline = Date.now() + 5000;
        while (!existsSync(ready)) {
            ok(Date.now() < deadline, 'child did not queue both opens');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        fifoHandle = Deno.openSync(fifo, { read: true, write: true });
        const exit = await withTimeout(status, 5000, 'child did not finish queued opens');
        exited = true;
        strictEqual(exit.code, 0);
        strictEqual(Deno.readTextFileSync(result), 'A');
    } finally {
        fifoHandle?.close();
        if (!exited) {
            try { child.kill('SIGKILL'); } catch {}
            await status.catch(() => {});
        }
        Deno.chdir(original);
    }
}));

Deno.test('deno FsFile upstream: concurrent operations share an ordered file cursor', () => withTempPath('deno-fsfile-cursor', async (path) => {
    await withFsFileStage(async (setStage) => {
        setStage('open');
        await withFile(Deno.openSync(path, { read: true, write: true, create: true }), async (file) => {
            const chunks = ['ab', 'cd', 'ef'].map((value) => Buffer.from(value));
            setStage('queue async writes');
            deepStrictEqual(await Promise.all(chunks.map((chunk) => file.write(chunk))), [2, 2, 2]);
            setStage('read contents through path');
            strictEqual(Deno.readTextFileSync(path), 'abcdef');

            setStage('seek to end');
            strictEqual(await file.seek(0, Deno.SeekMode.Current), 6);
            setStage('seek to start');
            await file.seek(0, Deno.SeekMode.Start);
            const buffers = chunks.map(() => new Uint8Array(2));
            setStage('queue concurrent async reads');
            deepStrictEqual(await Promise.all(buffers.map((buffer) => file.read(buffer))), [2, 2, 2]);
            deepStrictEqual(buffers.map(decodeUtf8), ['ab', 'cd', 'ef']);

            setStage('seek to start before concurrent write');
            await file.seek(0, Deno.SeekMode.Start);
            setStage('queue async write');
            const write = file.write(Buffer.from('12'));
            setStage('queue seek behind write');
            const position = file.seek(1, Deno.SeekMode.Current);
            setStage('await async write');
            await write;
            setStage('await queued seek');
            strictEqual(await position, 3);
            const suffix = new Uint8Array(3);
            setStage('sync read after queued async operations');
            strictEqual(file.readSync(suffix), 3);
            strictEqual(decodeUtf8(suffix), 'def');

            setStage('queue append write');
            const append = file.write(Buffer.from('gh'));
            setStage('queue end-relative seek behind append');
            const end = file.seek(-1, Deno.SeekMode.End);
            setStage('await append write');
            await append;
            setStage('await end-relative seek');
            strictEqual(await end, 7);

            setStage('queue truncate');
            const truncate = file.truncate(4);
            setStage('queue end seek behind truncate');
            const truncatedEnd = file.seek(0, Deno.SeekMode.End);
            setStage('await truncate');
            await truncate;
            setStage('await post-truncate seek');
            strictEqual(await truncatedEnd, 4);

            setStage('queue invalid seek');
            const failedSeek = file.seek(-100, Deno.SeekMode.Start);
            setStage('queue write after invalid seek');
            const afterFailure = file.write(Buffer.from('!'));
            setStage('await invalid seek rejection');
            await rejects(failedSeek, TypeError);
            setStage('await write after invalid seek');
            strictEqual(await afterFailure, 1);
            setStage('verify final contents through path');
            strictEqual(Deno.readTextFileSync(path), '12cd!');
            setStage('close');
        });
    });
}));

Deno.test({ name: 'deno FsFile: truncate open isolates native open fstat close and public initialization stages', timeout: 10000 }, () => withTempPath('deno-fsfile-truncate-open', async (path) => {
    await withFsFileStage(async (setStage) => {
        const failures: Error[] = [];
        const capture = async (stage: string, operation: () => unknown | Promise<unknown>) => {
            setStage(stage);
            try {
                await operation();
            } catch (cause) {
                const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
                failures.push(new Error(`${stage}: ${detail}`, { cause }));
            }
        };
        const prepare = async () => {
            await Deno.writeTextFile(path, 'truncate-me');
        };
        const cases = [
            { name: 'write-only', flags: fs.OPEN_WRONLY | fs.OPEN_TRUNC, options: { write: true, truncate: true } },
            { name: 'read-write', flags: fs.OPEN_RDWR | fs.OPEN_TRUNC, options: { read: true, write: true, truncate: true } },
        ] as const;

        for (const testCase of cases) {
            await prepare();
            let syncHandle: CModuleAsyncFS.FileHandle | undefined;
            await capture(`native openSync ${testCase.name}`, () => {
                syncHandle = asfs.openSync(path, testCase.flags);
            });
            if (syncHandle) {
                await capture(`native fs.fstat after openSync ${testCase.name}`, () => {
                    const stat = fs.fstat(syncHandle!.fileno());
                    strictEqual(stat.isFile, true);
                    strictEqual(stat.size, 0);
                });
                await capture(`native FileHandle.close after openSync ${testCase.name}`, () => syncHandle!.close());
            }

            await prepare();
            let asyncHandle: CModuleAsyncFS.FileHandle | undefined;
            await capture(`native open ${testCase.name}`, async () => {
                asyncHandle = await asfs.open(path, testCase.flags);
            });
            if (asyncHandle) {
                await capture(`native fs.fstat after open ${testCase.name}`, () => {
                    const stat = fs.fstat(asyncHandle!.fileno());
                    strictEqual(stat.isFile, true);
                    strictEqual(stat.size, 0);
                });
                await capture(`native FileHandle.close after open ${testCase.name}`, () => asyncHandle!.close());
            }

            await prepare();
            let publicSync: Deno.FsFile | undefined;
            await capture(`Deno.openSync public initialization ${testCase.name}`, () => {
                publicSync = Deno.openSync(path, testCase.options);
            });
            if (publicSync) {
                await capture(`Deno.FsFile.statSync after openSync ${testCase.name}`, () => {
                    const stat = publicSync!.statSync();
                    strictEqual(stat.isFile, true);
                    strictEqual(stat.size, 0);
                });
                await capture(`Deno.FsFile.close after openSync ${testCase.name}`, () => publicSync!.close());
            }

            await prepare();
            let publicAsync: Deno.FsFile | undefined;
            await capture(`Deno.open public initialization ${testCase.name}`, async () => {
                publicAsync = await Deno.open(path, testCase.options);
            });
            if (publicAsync) {
                await capture(`Deno.FsFile.statSync after open ${testCase.name}`, () => {
                    const stat = publicAsync!.statSync();
                    strictEqual(stat.isFile, true);
                    strictEqual(stat.size, 0);
                });
                await capture(`Deno.FsFile.close after open ${testCase.name}`, () => publicAsync!.close());
            }
        }

        if (failures.length > 0) {
            throw new Error(
                `truncate-open stage failures (${failures.length}):\n${failures.map(failure => failure.message).join('\n')}`,
                { cause: new AggregateError(failures) },
            );
        }
    });
}));

Deno.test('deno FsFile upstream: sync and stream operations use the same kernel cursor', () => withTempPath('deno-fsfile-cursor', async (path) => {
    await withFsFileStage(async (setStage) => {
        setStage('write fixture');
        Deno.writeTextFileSync(path, 'abcdef');
        setStage('open read-only cursor');
        const readerFile = Deno.openSync(path, { read: true });
        try {
            const pendingBuffer = new Uint8Array(2);
            setStage('queue async read');
            const pendingRead = readerFile.read(pendingBuffer);
            const syncBuffer = new Uint8Array(2);
            setStage('sync read while async read is pending');
            strictEqual(readerFile.readSync(syncBuffer), 2);
            setStage('await queued async read');
            strictEqual(await pendingRead, 2);
            deepStrictEqual([decodeUtf8(pendingBuffer), decodeUtf8(syncBuffer)].sort(), ['ab', 'cd']);
            setStage('seek after interleaved reads');
            strictEqual(readerFile.seekSync(0, Deno.SeekMode.Current), 4);
            setStage('drain readable stream');
            strictEqual(await new Response(readerFile.readable).text(), 'ef');
        } finally {
            setStage('close read-only cursor');
            readerFile[Symbol.dispose]();
        }

        setStage('open truncating writer cursor');
        const writerFile = Deno.openSync(path, { read: true, write: true, truncate: true });
        try {
            setStage('queue async write');
            const pendingWrite = writerFile.write(Buffer.from('ab'));
            setStage('sync write while async write is pending');
            strictEqual(writerFile.writeSync(Buffer.from('cd')), 2);
            setStage('await queued async write');
            strictEqual(await pendingWrite, 2);
            setStage('verify interleaved writes through path');
            const text = Deno.readTextFileSync(path);
            ok(text === 'abcd' || text === 'cdab', text);
            setStage('seek after interleaved writes');
            strictEqual(writerFile.seekSync(0, Deno.SeekMode.Current), 4);
            setStage('write through writable stream');
            const writer = writerFile.writable.getWriter();
            await writer.write(Buffer.from('ef'));
            setStage('close writable stream');
            await writer.close();
            setStage('verify stream output through path');
            strictEqual(Deno.readTextFileSync(path), text + 'ef');
        } finally {
            setStage('close truncating writer cursor');
            writerFile[Symbol.dispose]();
        }
    });
}));

Deno.test('deno FsFile upstream: close interrupts queued reads and preserves accepted writes', () => withTempPath('deno-fsfile-close', async (path) => {
    await withFsFileStage(async (setStage) => {
        setStage('write fixture');
        Deno.writeTextFileSync(path, 'abcd');
        setStage('open');
        const reader = Deno.openSync(path, { read: true });
        setStage('queue reads before close');
        const reads = [reader.read(new Uint8Array(2)), reader.read(new Uint8Array(2))];
        const interrupted = reads.map((read) => rejects(read, Deno.errors.Interrupted));
        setStage('close reader with queued reads');
        reader.close();
        setStage('await interrupted reads');
        await Promise.all(interrupted);
        throws(() => reader.statSync(), Deno.errors.BadResource);

        setStage('open');
        const writer = Deno.openSync(path, { write: true, truncate: true });
        setStage('queue accepted writes before close');
        const writes = [writer.write(Buffer.from('ab')), writer.write(Buffer.from('cd'))];
        setStage('close writer with accepted writes');
        writer.close();
        setStage('await accepted writes');
        deepStrictEqual(await Promise.all(writes), [2, 2]);
        setStage('verify accepted writes through path');
        strictEqual(Deno.readTextFileSync(path), 'abcd');
        setStage('reject write after close');
        await rejects(() => writer.write(Buffer.from('!')), Deno.errors.BadResource);
    });
}));

Deno.test('deno FsFile: a synchronous waiter-settled hook preserves accepted writes when closing', async () => {
    await withTempPath('deno-fsfile-close-reentry', async (path) => {
        const file = Deno.openSync(path, { write: true, create: true });
        const previous = engine.promiseHook();
        let waiter: Promise<unknown> | undefined;
        let closeCalls = 0;
        let hookError: unknown;
        try {
            const first = file.write(Buffer.from('a'));
            const firstEntry = Reflect.get(file, '$queue');
            engine.promiseHook((state, promise, parent) => {
                previous?.(state, promise, parent);
                if (state === engine.PromiseState.CONSTRUCT && !waiter && parent === undefined &&
                    Reflect.get(file, '$queue') !== firstEntry) {
                    waiter = promise;
                }
                if (state !== engine.PromiseState.FULFILLED || promise !== waiter) return;
                closeCalls++;
                try { file.close(); } catch (error) { hookError = error; }
            });
            const second = file.write(Buffer.from('b'));
            ok(waiter, 'the queued write must construct a waiter after publishing its operation');
            deepStrictEqual(await Promise.all([first, second]), [1, 1]);
            strictEqual(closeCalls, 1);
            strictEqual(hookError, undefined);
            throws(() => file.statSync(), Deno.errors.BadResource);
            strictEqual(Deno.readTextFileSync(path), 'ab');
        } finally {
            engine.promiseHook(previous);
            file[Symbol.dispose]();
        }
    });
});

Deno.test('deno FsFile: synchronous waiter initialization keeps reentrant writes ordered', async () => {
    await withTempPath('deno-fsfile-init-reentry', async (path) => {
        const file = Deno.openSync(path, { write: true, create: true });
        const previous = engine.promiseHook();
        let nested: Promise<number> | undefined;
        let reentered = false;
        try {
            const first = file.write(Buffer.from('a'));
            const firstEntry = Reflect.get(file, '$queue');
            engine.promiseHook((state, promise, parent) => {
                previous?.(state, promise, parent);
                if (reentered || state !== engine.PromiseState.CONSTRUCT || parent !== undefined ||
                    Reflect.get(file, '$queue') === firstEntry) return;
                reentered = true;
                nested = file.write(Buffer.from('c'));
            });
            const second = file.write(Buffer.from('b'));
            strictEqual(reentered, true);
            ok(nested);
            deepStrictEqual(await Promise.all([first, second, nested]), [1, 1, 1]);
            strictEqual(Deno.readTextFileSync(path), 'abc');
        } finally {
            engine.promiseHook(previous);
            file[Symbol.dispose]();
        }
    });
});

Deno.test({ name: 'deno FsFile upstream: close cancels an active FIFO read before draining accepted writes', ignore: Deno.build.os === 'windows' }, () => withTempDir('deno-fsfile-fifo', async (dir) => {
    const path = join(dir, 'pending.fifo');
    const created = new Deno.Command('mkfifo', { args: [path] }).outputSync();
    strictEqual(created.code, 0, decodeUtf8(created.stderr));
    const file = Deno.openSync(path, { read: true, write: true });
    let finished = false;
    try {
        const read = rejects(file.read(new Uint8Array(1)), Deno.errors.Interrupted);
        await new Promise((resolve) => setTimeout(resolve, 25));
        const write = file.write(Buffer.from('x'));
        file.close();
        const [, count] = await withTimeout(Promise.all([read, write]), 2000);
        strictEqual(count, 1);
        finished = true;
    } finally {
        if (!finished) {
            const rescue = Deno.openSync(path, { read: true, write: true });
            rescue.writeSync(Buffer.from('!'));
            rescue.close();
        }
        file[Symbol.dispose]();
    }
}));

Deno.test('deno FsFile: empty reads return zero and EOF returns null', () => withTempPath('deno-fsfile', async (file) => {
    Deno.writeTextFileSync(file, 'xy');

    for (const synchronous of [true, false]) {
        await withFile(synchronous ? Deno.openSync(file, { read: true }) : await Deno.open(file, { read: true }), async (handle) => {
            const empty = new Uint8Array(0);
            strictEqual(synchronous ? handle.readSync(empty) : await handle.read(empty), 0);
            const buf = new Uint8Array(2);
            strictEqual(synchronous ? handle.readSync(buf) : await handle.read(buf), 2);
            strictEqual(decodeUtf8(buf), 'xy');
            const tail = new Uint8Array(1);
            strictEqual(synchronous ? handle.readSync(tail) : await handle.read(tail), null);
        });
    }
}));

Deno.test('deno FsFile: create helpers truncate and sync preserves written bytes', () => withTempPath('deno-fsfile', async (file) => {
    Deno.writeTextFileSync(file, 'old-content');

    throws(() => new (Deno.FsFile as unknown as new () => Deno.FsFile)(), TypeError);

    for (const synchronous of [true, false]) {
        const text = synchronous ? 'sync' : 'async';
        await withFile(synchronous ? Deno.createSync(file) : await Deno.create(new URL(`file://${file}`)), async (handle) => {
            ok(handle instanceof Deno.FsFile);
            strictEqual((synchronous ? Deno.statSync(file) : await Deno.stat(file)).size, 0);
            const bytes = Buffer.from(text);
            strictEqual(synchronous ? handle.writeSync(bytes) : await handle.write(bytes), bytes.byteLength);
            if (synchronous) {
                handle.syncDataSync();
                handle.syncSync();
            } else {
                const info = await handle.stat();
                strictEqual(info.isFile, true);
                strictEqual(info.size, bytes.byteLength);
                await handle.syncData();
                await handle.sync();
            }
            strictEqual(synchronous ? Deno.readTextFileSync(file) : await Deno.readTextFile(file), text);
            strictEqual(synchronous ? handle.seekSync(0, Deno.SeekMode.Start) : await handle.seek(0, Deno.SeekMode.Start), 0);
            const buf = new Uint8Array(bytes.byteLength);
            strictEqual(synchronous ? handle.readSync(buf) : await handle.read(buf), bytes.byteLength);
            strictEqual(decodeUtf8(buf), text);
        });
    }
}));

Deno.test('deno FsFile: readable and writable streams take ownership of the handle', () => withTempPath('deno-fsfile', async (file) => {
    await withFsFileStage(async (setStage) => {
        setStage('write fixture');
        Deno.writeTextFileSync(file, 'stream-close');

        setStage('open');
        const readableFile = await Deno.open(file, { read: true });
        setStage('read through readable stream');
        const reader = readableFile.readable.getReader();
        const chunks: Uint8Array[] = [];
        while (true) {
            setStage('readable stream pull');
            const { value, done } = await reader.read();
            if (done) break;
            chunks.push(value);
        }
        strictEqual(Buffer.concat(chunks).toString(), 'stream-close');
        setStage('close');
        await rejects(() => readableFile.stat(), Deno.errors.BadResource);
        throws(() => readableFile.close(), Deno.errors.BadResource);
        readableFile[Symbol.dispose]();

        setStage('open');
        const writableFile = await Deno.open(file, { write: true, truncate: true });
        setStage('write through writable stream');
        const writer = writableFile.writable.getWriter();
        setStage('writable stream write');
        await writer.write(Buffer.from('closed-by-stream'));
        setStage('close writable stream');
        await writer.close();
        await rejects(() => writableFile.write(Buffer.from('x')), Deno.errors.BadResource);
        throws(() => writableFile.close(), Deno.errors.BadResource);
        writableFile[Symbol.dispose]();

        setStage('read');
        strictEqual(Deno.readTextFileSync(file), 'closed-by-stream');
    });
}));

Deno.test('deno open: options require an explicit access mode and compatible create/truncate flags', () => withTempDir('deno-fsfile', async (dir) => {
    const existing = join(dir, 'existing.txt');
    Deno.writeTextFileSync(existing, 'existing');

    throws(() => Deno.openSync(existing, {}), /requires at least one option/);
    throws(() => Deno.openSync(existing, { write: false }), /requires at least one option/);
    throws(() => Deno.openSync(existing, { truncate: true, read: true }), /requires 'write' to be true/);
    throws(() => Deno.openSync(join(dir, 'created.txt'), { create: true, read: true }), /require 'write' or 'append'/);
    throws(() => Deno.openSync(join(dir, 'new.txt'), { createNew: true }), /require 'write' or 'append'/);

    await rejects(() => Deno.open(existing, {}), /requires at least one option/);
    await rejects(() => Deno.open(existing, { truncate: true, append: true }), /requires 'write' to be true/);
    await rejects(() => Deno.open(join(dir, 'async-created.txt'), { createNew: true, read: true }), /require 'write' or 'append'/);

    const fh = Deno.openSync(join(dir, 'new.txt'), { createNew: true, write: true });
    fh.close();
    throws(() => Deno.openSync(join(dir, 'new.txt'), { createNew: true, write: true }));
}));

Deno.test('deno openSync: returned file owns the opened descriptor', () => withTempPath('deno-open-sync-owned', (path) => {
    const file = Deno.openSync(path, {
        read: true,
        write: true,
        create: true,
        truncate: true,
    });
    try {
        const content = Buffer.from('direct native handle');
        strictEqual(file.writeSync(content), content.byteLength);
        strictEqual(file.seekSync(0, Deno.SeekMode.Start), 0);

        const readback = new Uint8Array(content.byteLength);
        strictEqual(file.readSync(readback), content.byteLength);
        deepStrictEqual(readback, new Uint8Array(content));
    } finally {
        file.close();
    }

    strictEqual(Deno.readTextFileSync(path), 'direct native handle');
}));

Deno.test('deno FsFile: read and write reject null buffers', () => withTempPath('deno-fsfile', async (file) => {
    await withFile(await Deno.open(file, { read: true, write: true, create: true, truncate: true }), async (fh) => {
        await rejects(() => fh.write(null as unknown as Uint8Array), TypeError);
        await rejects(() => fh.read(null as unknown as Uint8Array), TypeError);
        throws(() => fh.writeSync(null as unknown as Uint8Array), TypeError);
        throws(() => fh.readSync(null as unknown as Uint8Array), TypeError);
    });
}));

Deno.test('deno FsFile: seek follows Deno offsets from start current and end', () => withTempPath('deno-fsfile', async (file) => {
    Deno.writeTextFileSync(file, 'abcdef');

    await withFile(Deno.openSync(file, { read: true, write: true }), (syncFile) => {
        strictEqual(syncFile.seekSync(2, Deno.SeekMode.Start), 2);
        throws(() => syncFile.seekSync(-3, Deno.SeekMode.Start));
        strictEqual(syncFile.writeSync(Buffer.from('Z')), 1);
        strictEqual(Deno.readTextFileSync(file), 'abZdef');

        strictEqual(syncFile.seekSync(-2, Deno.SeekMode.End), 4);
        const tail = new Uint8Array(2);
        strictEqual(syncFile.readSync(tail), 2);
        strictEqual(decodeUtf8(tail), 'ef');

        strictEqual(syncFile.seekSync(10, Deno.SeekMode.Start), 10);
        strictEqual(syncFile.writeSync(Buffer.from('Z')), 1);
        strictEqual(syncFile.statSync().size, 11);
    });

    await withFile(await Deno.open(file, { read: true, write: true }), async (asyncFile) => {
        strictEqual(await asyncFile.seek(-1, Deno.SeekMode.End), 10);
        const last = new Uint8Array(1);
        strictEqual(await asyncFile.read(last), 1);
        strictEqual(decodeUtf8(last), 'Z');

        await rejects(() => asyncFile.seek(-1, Deno.SeekMode.Start));
        await rejects(() => asyncFile.seek(-100, Deno.SeekMode.End));
        await rejects(() => asyncFile.seek(-20, Deno.SeekMode.Current));
        strictEqual(await asyncFile.write(Buffer.from('Q')), 1);
        strictEqual(await Deno.readTextFile(file), 'abZdef' + '\u0000\u0000\u0000\u0000' + 'ZQ');
    });
}));

Deno.test('deno FsFile: append mode writes at EOF regardless of seek position', () => withTempPath('deno-fsfile', async (file) => {
    Deno.writeTextFileSync(file, 'base');

    await withFile(Deno.openSync(file, { write: true, append: true }), (syncFile) => {
        strictEqual(syncFile.seekSync(0, Deno.SeekMode.Start), 0);
        strictEqual(syncFile.writeSync(Buffer.from('-sync')), 5);
        strictEqual(Deno.readTextFileSync(file), 'base-sync');
    });

    await withFile(await Deno.open(file, { write: true, append: true }), async (asyncFile) => {
        strictEqual(await asyncFile.seek(0, Deno.SeekMode.Start), 0);
        strictEqual(await asyncFile.write(Buffer.from('-async')), 6);
        strictEqual(await Deno.readTextFile(file), 'base-sync-async');
    });

    const streamFile = await Deno.open(file, { write: true, append: true });
    try {
        const writer = streamFile.writable.getWriter();
        await writer.write(Buffer.from('-stream'));
        await writer.close();
        strictEqual(await Deno.readTextFile(file), 'base-sync-async-stream');
    } finally {
        // writer.close() already closed the handle it took ownership of.
        streamFile[Symbol.dispose]();
    }
}));

Deno.test('deno FsFile: lock tryLock unlock and disposal are callable', () => withTempPath('deno-fsfile', async (file) => {
    Deno.writeTextFileSync(file, 'lock');

    await withFile(Deno.openSync(file, { read: true, write: true }), (syncFile) => {
        syncFile.lockSync();
        syncFile.unlockSync();
        strictEqual(syncFile.tryLockSync(true), true);
        syncFile.unlockSync();
    });

    const asyncFile = await Deno.open(file, { read: true, write: true });
    try {
        await asyncFile.lock(true);
        await asyncFile.unlock();
        strictEqual(await asyncFile.tryLock(), true);
        await asyncFile.unlock();
    } finally {
        asyncFile[Symbol.dispose]();
    }
}));

Deno.test('deno FsFile: low-level errors from lock and close methods use Deno error types', async () => {
    const failWithNotFound = () => {
        throw nativeError.Error(nativeError.errno.ENOENT);
    };
    const file = fileWithHandle({ fileno: failWithNotFound });
    const tryLockSync = Reflect.get(file, 'tryLockSync') as (this: object, exclusive?: boolean) => boolean;
    const tryLock = Reflect.get(file, 'tryLock') as (this: object, exclusive?: boolean) => Promise<boolean>;

    throws(() => tryLockSync.call(file, true), Deno.errors.NotFound);
    await rejects(() => tryLock.call(file, true), Deno.errors.NotFound);

    const rawFile = fileWithHandle({}, { setRaw: failWithNotFound });
    const setRaw = Reflect.get(rawFile, 'setRaw') as (this: object, mode: boolean) => void;
    throws(() => setRaw.call(rawFile, true), Deno.errors.NotFound);

    const closeFile = fileWithHandle({ cancelRead() {}, detach: failWithNotFound });
    const close = Reflect.get(closeFile, 'close') as (this: object) => void;
    throws(() => close.call(closeFile), Deno.errors.NotFound);
});

Deno.test('deno FsFile: wrong access mode raises PermissionDenied without closing the handle', () => withTempPath('deno-fsfile-mode', async (file) => {
    await withFsFileStage(async (setStage) => {
        setStage('write fixture');
        Deno.writeTextFileSync(file, 'x');

        setStage('open');
        await withFile(Deno.openSync(file, { read: true }), async (readOnly) => {
            setStage('write');
            throws(() => readOnly.writeSync(Buffer.from('x')), Deno.errors.PermissionDenied);
            await rejects(() => readOnly.write(Buffer.from('x')), Deno.errors.PermissionDenied);
            setStage('truncate');
            throws(() => readOnly.truncateSync(0), Deno.errors.PermissionDenied);
            await rejects(async () => {
                await readOnly.truncate(0);
            }, Deno.errors.PermissionDenied);
            setStage('metadata');
            ok(readOnly.statSync().isFile);
            strictEqual(readOnly.isTerminal(), false);
            throws(() => readOnly.setRaw(true), Deno.errors.NotSupported);
            setStage('close');
        });

        setStage('open');
        await withFile(await Deno.open(file, { write: true, truncate: true }), async (writeOnly) => {
            setStage('metadata');
            strictEqual((await Deno.stat(file)).size, 0);
            setStage('write');
            strictEqual(await writeOnly.write(Buffer.from('new')), 3);
            setStage('read');
            throws(() => writeOnly.readSync(new Uint8Array(1)), Deno.errors.PermissionDenied);
            await rejects(() => writeOnly.read(new Uint8Array(1)), Deno.errors.PermissionDenied);
            ok(writeOnly.statSync().isFile);
            setStage('close');
        });
        setStage('read');
        strictEqual(await Deno.readTextFile(file), 'new');
    });
}));

Deno.test('deno FsFile: closed handles and disposal reject further operations', () => withTempPath('deno-fsfile', async (file) => {
    Deno.writeTextFileSync(file, 'closed');

    const syncFile = Deno.openSync(file, { read: true, write: true });
    syncFile.close();
    strictEqual(syncFile.readSync(new Uint8Array(0)), 0);
    strictEqual(await syncFile.read(new Uint8Array(0)), 0);
    throws(() => syncFile.writeSync(new Uint8Array(0)), Deno.errors.BadResource);
    await rejects(() => syncFile.write(new Uint8Array(0)), Deno.errors.BadResource);
    throws(() => syncFile.readSync(new Uint8Array(1)), Deno.errors.BadResource);
    throws(() => syncFile.writeSync(Buffer.from('x')), Deno.errors.BadResource);
    throws(() => syncFile.statSync(), Deno.errors.BadResource);

    const asyncFile = await Deno.open(file, { read: true, write: true });
    try {
        asyncFile.close();
        await rejects(() => asyncFile.read(new Uint8Array(1)), Deno.errors.BadResource);
        await rejects(() => asyncFile.write(Buffer.from('x')), Deno.errors.BadResource);
        await rejects(() => asyncFile.stat(), Deno.errors.BadResource);
        throws(() => asyncFile.statSync(), Deno.errors.BadResource);
        throws(() => asyncFile.close(), Deno.errors.BadResource);
    } finally {
        asyncFile[Symbol.dispose]();
    }

    const disposed = await Deno.open(file, { read: true });
    strictEqual(typeof Reflect.get(disposed, Symbol.asyncDispose), 'undefined');
    disposed[Symbol.dispose]();
    throws(() => disposed.statSync(), Deno.errors.BadResource);
    disposed[Symbol.dispose]();
}));
