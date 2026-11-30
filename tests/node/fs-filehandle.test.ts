import { strictEqual, ok, rejects } from 'node:assert';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFileHandle } from '../../cno/src/node/fs/utils-dir.ts';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

const engine = import.meta.use('engine');
const nativeError = import.meta.use('error');

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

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

// FileHandle: tricky cases are (1) open/read/write/close lifecycle,
// (2) read with position + offset, (3) write at position, (4) truncate,
// (5) close is idempotent, (6) operations after close throw.

Deno.test('fs.promises.FileHandle: open + read + close lifecycle', async () => {
    await withFile('a.txt', 'hello-world', async (path) => {
        const fh = await open(path, 'r');
        try {
            const buf = Buffer.alloc(5);
            const { bytesRead } = await fh.read(buf, 0, 5, 0);
            strictEqual(bytesRead, 5);
            strictEqual(decodeUtf8(buf), 'hello');
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: read with offset does not overwrite prefix', async () => {
    await withFile('b.txt', 'abcdefgh', async (path) => {
        const fh = await open(path, 'r');
        try {
            const buf = Buffer.from('XXXXXXXX');
            await fh.read(buf, 1, 4, 2); // read 'cdef' into buf[1..4]
            strictEqual(buf[0], 'X'.charCodeAt(0), 'prefix must be untouched');
            strictEqual(decodeUtf8(buf.slice(1, 5)), 'cdef');
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: read at EOF reports zero bytes', async () => {
    await withFile('read-eof.txt', 'abc', async (path) => {
        const fh = await open(path, 'r');
        try {
            const result = await fh.read(Buffer.alloc(4), 0, 4, 3);
            strictEqual(result.bytesRead, 0);
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: write at position', async () => {
    await withFile('c.txt', 'aaaaaa', async (path) => {
        const fh = await open(path, 'r+');
        try {
            await fh.write(Buffer.from('ZZ'), 0, 2, 2); // overwrite positions 2-3
            await fh.close();
            strictEqual(await readFile(path, 'utf8'), 'aaZZaa');
        } finally {
            // already closed; ensure no throw on double close
            await fh.close().catch(() => {});
        }
    });
});

Deno.test('fs.promises.FileHandle: truncate shortens the file', async () => {
    await withFile('d.txt', '1234567890', async (path) => {
        const fh = await open(path, 'r+');
        try {
            await fh.truncate(4);
            await fh.close();
            strictEqual(await readFile(path, 'utf8'), '1234');
        } finally {
            await fh.close().catch(() => {});
        }
    });
});

Deno.test('fs.promises.FileHandle: stat returns file size', async () => {
    await withFile('e.txt', '12345', async (path) => {
        const fh = await open(path, 'r');
        try {
            const st = await fh.stat();
            strictEqual(st.size, 5);
            ok(st.isFile());

            const bigintStats = await fh.stat({ bigint: true });
            strictEqual(typeof bigintStats.size, 'bigint');
            strictEqual(bigintStats.size, 5n);
            strictEqual(typeof bigintStats.mtimeMs, 'bigint');
            ok(bigintStats.isFile());
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: fd is numeric and readFile supports encoding', async () => {
    await withFile('fd-readfile.txt', 'abcdef', async (path) => {
        const fh = await open(path, 'r');
        try {
            ok(typeof fh.fd === 'number' && fh.fd > 0);
            strictEqual(await fh.readFile('utf8'), 'abcdef');
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: readFile starts at the current offset without zero padding', async () => {
    await withFile('fd-readfile-offset.txt', 'abcdef', async (path) => {
        const fh = await open(path, 'r');
        try {
            const prefix = Buffer.alloc(2);
            strictEqual((await fh.read(prefix, 0, prefix.length, null)).bytesRead, 2);
            strictEqual(await fh.readFile('utf8'), 'cdef');
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: writeFile writes from current offset without truncating', async () => {
    await withFile('writefile-handle.txt', 'abcdef', async (path) => {
        const fh = await open(path, 'r+');
        try {
            await fh.writeFile('xy');
        } finally {
            await fh.close().catch(() => {});
        }
        strictEqual(await readFile(path, 'utf8'), 'xycdef');
    });
});

Deno.test('fs.promises.FileHandle: writev writes multiple buffers and reports bytesWritten', async () => {
    await withFile('writev.txt', 'abcdef', async (path) => {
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
    });
});

Deno.test('fs.promises.FileHandle: readv fills ArrayBufferView buffers and reports bytesRead', async () => {
    await withFile('readv.txt', 'abcdef', async (path) => {
        const fh = await open(path, 'r');
        try {
            const first = Buffer.alloc(2);
            const secondBytes = new Uint8Array(3);
            const second = new DataView(secondBytes.buffer);
            const buffers = [first, second] as const;
            const result = await fh.readv(buffers, 1);
            strictEqual(result.bytesRead, 5);
            strictEqual(result.buffers, buffers);
            strictEqual(decodeUtf8(first), 'bc');
            strictEqual(decodeUtf8(secondBytes), 'def');
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: sync and datasync are callable', async () => {
    await withFile('sync.txt', 'abc', async (path) => {
        const fh = await open(path, 'r+');
        try {
            strictEqual(await fh.sync(), undefined);
            strictEqual(await fh.datasync(), undefined);
        } finally {
            await fh.close();
        }
    });
});

Deno.test('fs.promises.FileHandle: close is idempotent', async () => {
    await withFile('f.txt', 'x', async (path) => {
        const fh = await open(path, 'r');
        await fh.close();
        let threw = false;
        try { await fh.close(); } catch { threw = true; }
        ok(!threw, 'second close must not throw');
    });
});

Deno.test('fs.promises.FileHandle: read after close throws', async () => {
    await withFile('g.txt', 'data', async (path) => {
        const fh = await open(path, 'r');
        await fh.close();
        let threw = false;
        try {
            await fh.read(Buffer.alloc(4), 0, 4, 0);
        } catch {
            threw = true;
        }
        ok(threw, 'read after close must throw');
    });
});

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
        const first = deferred<number>();
        const second = deferred<number>();
        const nativeClose = deferred<void>();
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
        const gate = deferred<number>();
        const chunks: string[] = [];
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
            : handle[method]('abcd');
        const closing = handle.close();
        strictEqual(closeCalls, 0);
        gate.resolve(1);
        await writing;
        await closing;
        strictEqual(chunks.join(''), 'abcd');
        strictEqual(closeCalls, 1);
        strictEqual(handle.fd, -1);
    }
});

Deno.test('fs.promises.FileHandle: operation references cover promise hooks and observable conversions', async () => {
    for (const reentry of ['init', 'settled', 'read-options', 'stat-options'] as const) {
        const nativeWrite = deferred<number>();
        let closeCalls = 0;
        const handle = createFileHandle(42, nativeFileHandle({
            write(buffer) { return reentry === 'settled' ? nativeWrite.promise : Promise.resolve(buffer.length); },
            async close() { closeCalls++; },
        }));
        const previous = engine.promiseHook();
        const conversionFailure = new Error('read options failed');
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
