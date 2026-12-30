import { strictEqual, ok, rejects } from 'node:assert';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFileHandle } from '../../cno/src/node/fs/utils-dir.ts';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

const engine = import.meta.use('engine');
const nativeError = import.meta.use('error');

function nativeFileHandle(overrides: Partial<CModuleAsyncFS.FileHandle>): CModuleAsyncFS.FileHandle {
    const date = new Date(0);
    return {
        async read() { return null; },
        async write(buffer) { return buffer.length; },
        cancelRead() {},
        async close() {},
        fileno() { return 42; },
        detach() { return 42; },
        async stat() {
            return {
                isBlockDevice: false, isCharacterDevice: false, isDirectory: false,
                isFIFO: false, isFile: true, isSocket: false, isSymbolicLink: false,
                dev: 0, mode: 0, nlink: 1, uid: 0, gid: 0, rdev: 0, ino: 0,
                size: 3, blksize: 4096, blocks: 1, flags: 0,
                atim: date, mtim: date, ctim: date, birthtim: date,
                [Symbol.toStringTag]: 'StatResult' as const,
            };
        },
        async truncate() {},
        async sync() {},
        async chmod() {},
        async chown() {},
        async utime() {},
        async utimeNs() {},
        path: undefined,
        [Symbol.toStringTag]: 'FileHandle',
        ...overrides,
    };
}

async function withFile<T>(name: string, content: string, fn: (path: string) => T | Promise<T>): Promise<T> {
    return withTempDir('filehandle', async (dir) => {
        const path = join(dir, name);
        await writeFile(path, content);
        return await fn(path);
    });
}

async function withOpenFile<T>(
    name: string,
    content: string,
    flags: string,
    fn: (handle: Awaited<ReturnType<typeof open>>) => T | Promise<T>,
): Promise<T> {
    return withFile(name, content, async (path) => {
        const handle = await open(path, flags);
        try {
            return await fn(handle);
        } finally {
            await handle.close();
        }
    });
}

Deno.test('fs.promises.FileHandle: positioned reads preserve the destination prefix and report EOF', () => withOpenFile('a.txt', 'hello-world', 'r', async (fh) => {
    const buf = Buffer.alloc(5);
    const { bytesRead } = await fh.read(buf, 0, 5, 0);
    strictEqual(bytesRead, 5);
    strictEqual(decodeUtf8(buf), 'hello');
    const offset = Buffer.from('XXXXXXXX');
    await fh.read(offset, 1, 4, 2);
    strictEqual(offset[0], 'X'.charCodeAt(0), 'prefix must be untouched');
    strictEqual(decodeUtf8(offset.slice(1, 5)), 'llo-');
    const result = await fh.read(Buffer.alloc(4), 0, 4, 11);
    strictEqual(result.bytesRead, 0);
}));

Deno.test('fs.promises.FileHandle: positioned writes flush before an idempotent close', () => withFile('c.txt', 'aaaaaa', async (path) => {
    const fh = await open(path, 'r+');
    try {
        await fh.write(Buffer.from('ZZ'), 0, 2, 2); // overwrite positions 2-3
        strictEqual(await fh.sync(), undefined);
        strictEqual(await fh.datasync(), undefined);
        await fh.close();
        strictEqual(await readFile(path, 'utf8'), 'aaZZaa');
    } finally {
        await fh.close();
    }
}));

Deno.test('fs.promises.FileHandle: compound writes honor encoding and signals at the current offset', async () => {
    for (const method of ['writeFile', 'appendFile'] as const) {
        await withFile(`${method}-options.txt`, 'abcdef', async path => {
            const handle = await open(path, 'r+');
            try {
                await handle.read(Buffer.alloc(2), 0, 2, null);
                const reason = new Error('cancel compound write');
                const signal = AbortSignal.abort(reason);
                for (const data of ['', 'CHANGED']) {
                    await rejects(handle[method](data, { signal }), error => {
                        ok(error instanceof Error);
                        strictEqual(error.name, 'AbortError');
                        strictEqual((error as NodeJS.ErrnoException).code, 'ABORT_ERR');
                        strictEqual(error.cause, reason);
                        return true;
                    });
                }
                await rejects(handle[method]('ignored', { signal: null as unknown as AbortSignal }), { code: 'ERR_INVALID_ARG_TYPE' });
                strictEqual(await readFile(path, 'utf8'), 'abcdef');
                await handle[method]('3132', 'hex');
                await handle[method]('3334', { encoding: 'hex' });
                strictEqual(await readFile(path, 'utf8'), 'ab1234');
            } finally {
                await handle.close();
            }
        });
    }
});

Deno.test('fs.promises.FileHandle: truncate shortens the file', () => withFile('d.txt', '1234567890', async (path) => {
    const fh = await open(path, 'r+');
    try {
        await fh.truncate(4);
        await fh.close();
        strictEqual(await readFile(path, 'utf8'), '1234');
    } finally {
        await fh.close().catch(() => {});
    }
}));

Deno.test('fs.promises.FileHandle: fd metadata and encoded readFile share the handle', () => withOpenFile('e.txt', '12345', 'r', async (fh) => {
    const st = await fh.stat();
    strictEqual(st.size, 5);
    ok(st.isFile());

    const bigintStats = await fh.stat({ bigint: true });
    strictEqual(bigintStats.size, 5n);
    strictEqual(typeof bigintStats.mtimeMs, 'bigint');
    ok(bigintStats.isFile());
    ok(typeof fh.fd === 'number' && fh.fd > 0);
    strictEqual(await fh.readFile('utf8'), '12345');
}));

Deno.test('fs.promises.FileHandle: readFile starts at the current offset without zero padding', async () => {
    await withOpenFile('fd-readfile-offset.txt', 'abcdef', 'r', async (fh) => {
        const prefix = Buffer.alloc(2);
        strictEqual((await fh.read(prefix, 0, prefix.length, null)).bytesRead, 2);
        strictEqual(await fh.readFile('utf8'), 'cdef');
    });
    const content = '0123456789abcdef'.repeat(12288) + 'tail';
    await withFile('fd-readfile-chunks.txt', content, async path => {
        const handle = await open(path, 'r');
        let output: Buffer;
        try {
            await handle.read(Buffer.alloc(7), 0, 7, null);
            output = await handle.readFile();
            strictEqual((await handle.readFile()).length, 0);
        } finally {
            await handle.close();
        }
        const later = await readFile(path);
        later.fill(0);
        strictEqual(output.toString(), content.slice(7));
        output.fill(0);
        strictEqual(await readFile(path, 'utf8'), content);
    });

    const parts = ['short', '-reads', '-tail'];
    const native = nativeFileHandle({
        async read(buffer) {
            const part = parts.shift();
            if (part === undefined) return null;
            buffer.fill(255);
            buffer.set(Buffer.from(part));
            return part.length;
        },
    });
    const stat = await native.stat();
    native.stat = async () => ({ ...stat, size: 0 });
    const handle = createFileHandle(42, native);
    try {
        strictEqual((await handle.readFile()).toString(), 'short-reads-tail');
    } finally {
        await handle.close();
    }
});

Deno.test('fs.promises.FileHandle: writev writes multiple buffers and reports bytesWritten', () => withFile('writev.txt', 'abcdef', async (path) => {
    const fh = await open(path, 'r+');
    try {
        const result = await fh.writev([Buffer.from('12'), Buffer.from('34')], 1);
        strictEqual(result.bytesWritten, 4);
        strictEqual(result.buffers.length, 2);
        strictEqual(decodeUtf8(result.buffers[0]), '12');
        strictEqual(decodeUtf8(result.buffers[1]), '34');
    } finally {
        await fh.close().catch(() => {});
    }
    strictEqual(await readFile(path, 'utf8'), 'a1234f');
}));

Deno.test('fs.promises.FileHandle: readv fills ArrayBufferView buffers and reports bytesRead', () => withOpenFile('readv.txt', 'abcdef', 'r', async (fh) => {
    const first = Buffer.alloc(2);
    const secondBytes = new Uint8Array(3);
    const second = new DataView(secondBytes.buffer);
    const buffers = [first, second] as const;
    const result = await fh.readv(buffers, 1);
    strictEqual(result.bytesRead, 5);
    strictEqual(result.buffers, buffers);
    strictEqual(decodeUtf8(first), 'bc');
    strictEqual(decodeUtf8(secondBytes), 'def');
}));

Deno.test('fs.promises.FileHandle: close drains accepted direct and compound I/O', async () => {
    for (const method of ['write', 'readFile', 'writeFile', 'appendFile', 'readv', 'writev'] as const) {
        await withFile(`${method}-close.txt`, 'abcdef', async path => {
            const handle = await open(path, 'r+');
            const first = Buffer.alloc(2);
            const second = Buffer.alloc(4);
            const operation = method === 'write' ? handle.write(Buffer.from('xy'))
                : method === 'readFile' ? handle.readFile('utf8')
                : method === 'writeFile' ? handle.writeFile('xy')
                : method === 'appendFile' ? handle.appendFile('xy')
                : method === 'readv' ? handle.readv([first, second])
                : handle.writev([Buffer.from('x'), Buffer.from('y')]);
            const closing = handle.close();
            try {
                const result = await operation;
                await closing;
                strictEqual(handle.fd, -1);
                if (method === 'readFile') strictEqual(result, 'abcdef');
                if (method === 'readv') strictEqual(decodeUtf8(Buffer.concat([first, second])), 'abcdef');
                strictEqual(await readFile(path, 'utf8'), method === 'readFile' || method === 'readv' ? 'abcdef' : 'xycdef');
            } finally {
                await closing;
            }
        });
    }
});

Deno.test('fs.promises.FileHandle: close shares the drain then invalidates before native close completes', async () => {
    for (const mode of ['success', 'reject', 'throw'] as const) {
        const first = Promise.withResolvers<number>();
        const second = Promise.withResolvers<number>();
        const nativeClose = Promise.withResolvers<void>();
        const closeFailure = nativeError.Error(nativeError.errno.EBADF);
        let writeCalls = 0;
        let closeCalls = 0;
        let closeSettled = false;
        const handle = createFileHandle(42, nativeFileHandle({
            write() { return ++writeCalls === 1 ? first.promise : second.promise; },
            close() {
                closeCalls++;
                if (mode === 'throw') throw closeFailure;
                return nativeClose.promise;
            },
        }));
        const writing = handle.write('a');
        const closing = handle.close();
        const closeResult = closing.then(
            () => { closeSettled = true; return undefined; },
            error => { closeSettled = true; return error as NodeJS.ErrnoException; },
        );
        strictEqual(handle.close(), closing);
        strictEqual(handle[Symbol.asyncDispose](), closing);
        strictEqual(handle.fd, 42);
        const overlapping = handle.write('b');
        const overlappingResult = overlapping.then(result => result, error => error as NodeJS.ErrnoException);
        first.resolve(1);
        strictEqual((await writing).bytesWritten, 1);
        strictEqual(closeCalls, 0);
        strictEqual(closeSettled, false);
        if (mode === 'throw') second.resolve(1);
        else second.reject(nativeError.Error(nativeError.errno.EBADF));
        const writeResult = await overlappingResult;
        if ('bytesWritten' in writeResult) strictEqual(writeResult.bytesWritten, 1);
        else {
            strictEqual(writeResult.code, 'EBADF');
            strictEqual(writeResult.syscall, 'write');
        }
        strictEqual(closeCalls, 1);
        strictEqual(handle.fd, -1);
        await handle.close();
        await handle[Symbol.asyncDispose]();
        await rejects(handle.stat(), { code: 'EBADF', syscall: 'fstat' });
        if (mode !== 'throw') {
            strictEqual(closeSettled, false);
            if (mode === 'reject') nativeClose.reject(closeFailure);
            else nativeClose.resolve();
        }
        const failure = await closeResult;
        strictEqual(failure?.code, mode === 'success' ? undefined : 'EBADF');
        if (failure) strictEqual(failure.syscall, 'close');
        await handle.close();
        strictEqual(closeCalls, 1);
    }
});

Deno.test('fs.promises.FileHandle: short-write loops retain their reference through every native write', async () => {
    for (const method of ['writeFile', 'appendFile', 'writev'] as const) {
        for (const abort of method === 'writev' ? [false] : [false, true]) {
            const gate = Promise.withResolvers<number>();
            const chunks: string[] = [];
            const controller = new AbortController();
            const reason = new Error('cancel short write');
            let closeCalls = 0;
            const handle = createFileHandle(42, nativeFileHandle({
                write(buffer) {
                    chunks.push(decodeUtf8(buffer.subarray(0, 1)));
                    return chunks.length === 1 ? gate.promise : Promise.resolve(1);
                },
                async close() { closeCalls++; },
            }));
            const writing = method === 'writev'
                ? handle.writev([Buffer.from('ab'), Buffer.from('cd')])
                : handle[method]('abcd', { signal: controller.signal });
            const result = abort ? rejects(writing, { name: 'AbortError', code: 'ABORT_ERR', cause: reason }) : writing;
            const closing = handle.close();
            try {
                strictEqual(closeCalls, 0);
                if (abort) {
                    controller.abort(reason);
                    await Promise.resolve();
                    strictEqual(closeCalls, 0);
                    strictEqual(handle.fd, 42);
                }
                gate.resolve(1);
                await result;
                await closing;
                strictEqual(chunks.join(''), abort ? 'a' : 'abcd');
                strictEqual(closeCalls, 1);
                strictEqual(handle.fd, -1);
            } finally {
                gate.resolve(1);
                await closing;
            }
        }
    }
});

Deno.test('fs.promises.FileHandle: operation references cover promise hooks and observable conversions', async () => {
    for (const reentry of ['init', 'settled', 'read-options', 'write-options', 'write-encoding', 'stat-options'] as const) {
        const nativeWrite = Promise.withResolvers<number>();
        let closeCalls = 0;
        const handle = createFileHandle(42, nativeFileHandle({
            write(buffer) { return reentry === 'settled' ? nativeWrite.promise : Promise.resolve(buffer.length); },
            async close() { closeCalls++; },
        }));
        const previous = engine.promiseHook();
        const conversionFailure = new Error('options conversion failed');
        let closing: Promise<void> | undefined;
        let reentered = false;
        let fdDuringClose: number | undefined;
        let callsDuringClose: number | undefined;
        let nested: ReturnType<typeof handle.stat> | undefined;
        let hookError: unknown;
        const startClose = () => {
            reentered = true;
            closing = handle.close();
            callsDuringClose = closeCalls;
            fdDuringClose = handle.fd;
        };
        try {
            if (reentry === 'init' || reentry === 'settled') {
                engine.promiseHook((state, promise, parent) => {
                    try {
                        previous?.(state, promise, parent);
                        if (reentered) return;
                        if (reentry === 'init' && state === engine.PromiseState.CONSTRUCT) startClose();
                        if (reentry === 'settled' && state === engine.PromiseState.FULFILLED && promise === nativeWrite.promise) {
                            startClose();
                            nested = handle.stat();
                        }
                    } catch (error) { hookError = error; }
                });
                const writing = handle.write('a');
                nativeWrite.resolve(1);
                strictEqual((await writing).bytesWritten, 1);
                if (nested) strictEqual((await nested).size, 3);
            } else if (reentry === 'read-options') {
                const reading = handle.read({ get buffer(): ArrayBufferView { startClose(); throw conversionFailure; } });
                await rejects(reading, error => error === conversionFailure);
            } else if (reentry === 'write-options') {
                const writing = handle.writeFile('a', { get signal(): AbortSignal { startClose(); throw conversionFailure; } });
                await rejects(writing, error => error === conversionFailure);
            } else if (reentry === 'write-encoding') {
                const encoding = { toString() { startClose(); throw conversionFailure; } } as unknown as BufferEncoding;
                await rejects(handle.appendFile('a', { encoding }), error => error === conversionFailure);
            } else {
                const stat = await handle.stat({ get bigint() { startClose(); return true; } });
                strictEqual(stat.size, 3n);
            }
            strictEqual(hookError, undefined);
            strictEqual(reentered, true);
            strictEqual(callsDuringClose, 0);
            strictEqual(fdDuringClose, 42);
            ok(closing);
            await closing;
            strictEqual(closeCalls, 1);
            strictEqual(handle.fd, -1);
        } finally {
            engine.promiseHook(previous);
            await handle.close();
        }
    }
});
