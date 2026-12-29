/** Invalid data and flags must reject before truncating an existing file. */
import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { withTempDir } from '../_helpers/temp.ts';

const nativeAsyncFs = import.meta.use('asyncfs');

const BAD_DATA: [string, unknown][] = [
    ['number', 42],
    ['boolean', true],
    ['plain object', { a: 1 }],
    ['object with no keys', {}],
];

Deno.test('fs: invalid write data is rejected before altering the file', async () => {
    await withTempDir('fs-write-invalid-data', async (dir) => {
        for (const [label, data] of BAD_DATA) {
            const file = path.join(dir, 'keep.txt');
            fs.writeFileSync(file, 'ORIGINAL');
            await rejects(
                () => fsp.writeFile(file, data as string),
                { code: 'ERR_INVALID_ARG_TYPE' },
                `writeFile must reject ${label}`,
            );
            strictEqual(
                fs.readFileSync(file, 'utf8'),
                'ORIGINAL',
                `writeFile(${label}) must not truncate the target`,
            );
            for (const write of [fs.writeFileSync, fs.appendFileSync]) {
                throws(
                    () => write(file, data as string),
                    { code: 'ERR_INVALID_ARG_TYPE' },
                    `${write.name} must reject ${label}`,
                );
                strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL', `${write.name}(${label}) altered the file`);
            }
        }
    });
});

Deno.test('fs: compound writes validate signals and preserve files when cancelled', async () => {
    await withTempDir('fs-write-abort', async (dir) => {
        const file = path.join(dir, 'keep.txt');
        const reason = new Error('cancel write');
        for (const method of ['writeFile', 'appendFile'] as const) {
            const write = fs[method];
            for (const useFd of [false, true]) {
                fs.writeFileSync(file, 'ORIGINAL');
                const target = useFd ? fs.openSync(file, 'r+') : file;
                try {
                    let callbackCalls = 0;
                    write(target, 'CHANGED', { signal: AbortSignal.abort(reason) }, error => {
                        callbackCalls++;
                        strictEqual(error?.name, 'AbortError');
                        strictEqual(error?.code, 'ABORT_ERR');
                        strictEqual(error?.cause, reason);
                    });
                    strictEqual(callbackCalls, 1, `${method} must report pre-cancellation synchronously`);
                    strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL');
                    if (typeof target === 'number') strictEqual(fs.fstatSync(target).isFile(), true);
                } finally {
                    if (typeof target === 'number') fs.closeSync(target);
                }
            }
            for (const signal of [null, true, 1, '', {}]) {
                let callbackCalls = 0;
                throws(
                    () => write(file, 'CHANGED', { signal: signal as AbortSignal }, () => { callbackCalls++; }),
                    { code: 'ERR_INVALID_ARG_TYPE' },
                );
                strictEqual(callbackCalls, 0);
                await rejects(
                    fsp[method](file, 'CHANGED', { signal: signal as AbortSignal }),
                    { code: 'ERR_INVALID_ARG_TYPE' },
                );
                strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL');
            }
            await rejects(
                fsp[method](file, 'CHANGED', { signal: AbortSignal.abort(reason) }),
                { name: 'AbortError', code: 'ABORT_ERR', cause: reason },
            );
            strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL');
            const controller = new AbortController();
            const writing = new Promise<void>((resolve, reject) => {
                write(file, 'CHANGED', { flag: 'r+', signal: controller.signal }, error => {
                    try {
                        strictEqual(error?.name, 'AbortError');
                        strictEqual(error?.code, 'ABORT_ERR');
                        strictEqual(error?.cause, reason);
                        resolve();
                    } catch (failure) {
                        reject(failure);
                    }
                });
            });
            controller.abort(reason);
            await writing;
            strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL');

            for (const hasNextChunk of [false, true]) {
                fs.writeFileSync(file, 'ORIGINAL');
                const chunkAbort = new AbortController();
                let returns = 0;
                async function* cancelAfterWrite() {
                    try {
                        yield 'ABCD';
                        chunkAbort.abort(reason);
                        if (hasNextChunk) yield 'LATE';
                    } finally { returns++; }
                }
                const chunkWriting = fsp[method](file, cancelAfterWrite(), { signal: chunkAbort.signal });
                if (hasNextChunk) {
                    await rejects(chunkWriting, { name: 'AbortError', code: 'ABORT_ERR', cause: reason });
                } else await chunkWriting;
                strictEqual(returns, 1);
                strictEqual(fs.readFileSync(file, 'utf8'), method === 'writeFile' ? 'ABCD' : 'ORIGINALABCD');
            }
            fs.writeFileSync(file, 'ORIGINAL');

            const nativeHandle = await nativeAsyncFs.open(file, 'r+');
            const prototype = Object.getPrototypeOf(nativeHandle);
            await nativeHandle.close();
            const nativeWrite = Object.getOwnPropertyDescriptor(prototype, 'write')!;
            const nativeClose = Object.getOwnPropertyDescriptor(prototype, 'close')!;
            let shortWriteAbort = new AbortController();
            let finalWrite = false;
            let writes = 0;
            let closes = 0;
            Object.defineProperty(prototype, 'write', {
                ...nativeWrite,
                async value(this: CModuleAsyncFS.FileHandle, buffer: Uint8Array, position?: number) {
                    const written = await Reflect.apply(nativeWrite.value, this, [finalWrite ? buffer : buffer.subarray(0, 1), position]);
                    if (++writes === 1) shortWriteAbort.abort(reason);
                    return written;
                },
            });
            Object.defineProperty(prototype, 'close', {
                ...nativeClose,
                async value(this: CModuleAsyncFS.FileHandle) {
                    await Reflect.apply(nativeClose.value, this, []);
                    closes++;
                },
            });
            try {
                await rejects(
                    fsp[method](file, 'ABCD', {
                        flag: method === 'writeFile' ? 'r+' : 'a',
                        signal: shortWriteAbort.signal,
                    }),
                    { name: 'AbortError', code: 'ABORT_ERR', cause: reason },
                );
                strictEqual(writes, 1);
                strictEqual(closes, 1);
                strictEqual(fs.readFileSync(file, 'utf8'), method === 'writeFile' ? 'ARIGINAL' : 'ORIGINALA');
                for (const complete of [false, true]) {
                    fs.writeFileSync(file, 'ORIGINAL');
                    shortWriteAbort = new AbortController();
                    finalWrite = complete;
                    writes = closes = 0;
                    let returns = 0;
                    async function* abortedWhileWriting() {
                        try { yield 'ABCD'; yield 'LATE'; } finally { returns++; }
                    }
                    await rejects(
                        fsp[method](file, abortedWhileWriting(), { signal: shortWriteAbort.signal }),
                        { name: 'AbortError', code: 'ABORT_ERR', cause: reason },
                    );
                    strictEqual(writes, 1);
                    strictEqual(closes, 1);
                    strictEqual(returns, 1);
                    const content = complete ? 'ABCD' : 'A';
                    strictEqual(fs.readFileSync(file, 'utf8'), method === 'writeFile' ? content : 'ORIGINAL' + content);
                }
            } finally {
                Object.defineProperty(prototype, 'write', nativeWrite);
                Object.defineProperty(prototype, 'close', nativeClose);
            }
        }
    });
});

Deno.test('fs: promises writeFile accepts byte data, iterables and streams with explicit encoding', async () => {
    await withTempDir('fs-write-byte-data', async (dir) => {
        const cases: Array<[string, () => Parameters<typeof fsp.writeFile>[1], string]> = [
            ['s', () => 'str', 'str'],
            ['b', () => Buffer.from('buf'), 'buf'],
            ['u', () => new Uint8Array([65, 66]), 'AB'],
            ['dv', () => new DataView(new Uint8Array([67, 68]).buffer), 'CD'],
            ['agen', () => (async function* () { yield 'x'; yield 'y'; })(), 'xy'],
            ['gen', () => (function* () { yield 'x'; yield 'y'; })(), 'xy'],
            ['arr', () => ['a', 'b'], 'ab'],
            ['stream', () => Readable.from(['s1', 's2']), 's1s2'],
            ['bufs', () => [Buffer.from('p'), Buffer.from('q')], 'pq'],
            ['none', () => (async function* () { })(), ''],
        ];
        const arrayBufferFile = path.join(dir, 'ab');
        await fsp.writeFile(arrayBufferFile, new Uint8Array([69]).buffer);
        strictEqual(fs.readFileSync(arrayBufferFile, 'utf8'), 'E');
        const hexFile = path.join(dir, 'hex');
        await fsp.writeFile(hexFile, '4142', 'hex');
        strictEqual(fs.readFileSync(hexFile, 'utf8'), 'AB');

        for (const method of ['writeFile', 'appendFile'] as const) {
            for (const [name, input, expected] of cases) {
                const file = path.join(dir, name);
                fs.writeFileSync(file, '');
                await fsp[method](file, input());
                strictEqual(fs.readFileSync(file, 'utf8'), expected, `${method} ${name} content lost`);
            }
            const file = path.join(dir, method);
            const initial = method === 'writeFile' ? '' : 'ORIGINAL';
            fs.writeFileSync(file, 'ORIGINAL');
            const shared = Buffer.alloc(64 * 1024);
            let written = 0;
            async function* reusedChunks() {
                for (let index = 0; index < 24; index++) {
                    shared.fill(index);
                    yield shared;
                    written += shared.length;
                    strictEqual(fs.statSync(file).size, initial.length + written);
                }
            }
            await fsp[method](file, reusedChunks());
            const output = fs.readFileSync(file);
            strictEqual(output.subarray(0, initial.length).toString(), initial);
            strictEqual(output.length, initial.length + 24 * shared.length);
            for (let index = 0; index < 24; index++) {
                const start = initial.length + index * shared.length;
                deepStrictEqual(output.subarray(start, start + shared.length), Buffer.alloc(shared.length, index));
            }

            fs.writeFileSync(file, 'ORIGINAL');
            let nextCalls = 0;
            const source = {
                *[Symbol.iterator]() { nextCalls++; yield 'changed'; },
            };
            await rejects(fsp[method](file, source, { flag: 'wx' }), { code: 'EEXIST' });
            strictEqual(nextCalls, 0);
            strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL');

            const reason = new Error('iterator failed');
            for (const failure of ['invalid', reason, undefined, null, 0]) {
                fs.writeFileSync(file, 'ORIGINAL');
                let returns = 0;
                async function* rejectedChunks() {
                    try {
                        yield 'A';
                        if (failure !== 'invalid') throw failure;
                        yield 42 as unknown as string;
                        yield 'LATE';
                    } finally { returns++; }
                }
                let rejected = false;
                try { await fsp[method](file, rejectedChunks()); } catch (error) {
                    rejected = true;
                    if (failure === 'invalid') strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
                    else strictEqual(error, failure);
                }
                strictEqual(rejected, true);
                strictEqual(returns, 1);
                strictEqual(fs.readFileSync(file, 'utf8'), initial + 'A');
            }

            fs.writeFileSync(file, 'ORIGINAL');
            const descriptor = fs.openSync(file, 'r+');
            try {
                fs.readSync(descriptor, Buffer.alloc(1));
                const shared = Buffer.from('A');
                await fsp[method](descriptor as never, (async function* () {
                    yield shared;
                    shared[0] = 66;
                    yield shared;
                })());
                fs.writeSync(descriptor, '!');
                strictEqual(fs.readFileSync(file, 'utf8'), 'OAB!INAL');
                strictEqual(fs.fstatSync(descriptor).isFile(), true);
            } finally { fs.closeSync(descriptor); }

            const readonly = fs.openSync(file, 'r');
            let returns = 0;
            try {
                async function* unwritableChunks() {
                    try { yield 'A'; yield 'LATE'; } finally { returns++; }
                }
                await rejects(fsp[method](readonly as never, unwritableChunks()), { code: 'EBADF' });
                strictEqual(returns, 1);
                strictEqual(fs.fstatSync(readonly).isFile(), true);
                strictEqual(fs.readFileSync(file, 'utf8'), 'OAB!INAL');
            } finally { fs.closeSync(readonly); }
        }
    });
});

const BAD_FLAGS = ['zz', '', 'rw', 'q+', 'RW'];

Deno.test('fs: open and openSync reject invalid flag strings without altering the file', async () => {
    await withTempDir('fs-write-invalid-flags', async (dir) => {
        for (const flag of BAD_FLAGS) {
            const file = path.join(dir, 'flags.txt');
            fs.writeFileSync(file, 'ORIGINAL');
            await rejects(
                () => fsp.open(file, flag),
                { code: 'ERR_INVALID_ARG_VALUE' },
                `open must reject flag ${JSON.stringify(flag)}`,
            );
            strictEqual(
                fs.readFileSync(file, 'utf8'),
                'ORIGINAL',
                `open(${JSON.stringify(flag)}) must not truncate the file`,
            );
            throws(
                () => fs.openSync(file, flag),
                { code: 'ERR_INVALID_ARG_VALUE' },
                `openSync must reject flag ${JSON.stringify(flag)}`,
            );
            strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL', `flag ${flag} truncated the file`);
        }
    });
});

Deno.test('fs: every documented flag string is still accepted', async () => {
    await withTempDir('fs-write-valid-flags', async (dir) => {
        const file = path.join(dir, 'ok-flags.txt');
        fs.writeFileSync(file, 'seed');
        // Read-ish and append-ish flags must not be rejected by the validator.
        for (const flag of ['r', 'r+', 'rs', 'sr', 'rs+', 'sr+', 'a', 'a+', 'as', 'as+']) {
            const fh = await fsp.open(file, flag);
            await fh.close();
        }
        // Numeric flags bypass string validation entirely.
        const fh = await fsp.open(file, fs.constants.O_RDONLY);
        await fh.close();
        // Truncating/exclusive flags on a fresh path.
        for (const flag of ['w', 'w+', 'wx', 'xw', 'wx+', 'xw+', 'ax', 'xa', 'ax+', 'xa+']) {
            const p = path.join(dir, `f-${Buffer.from(flag).toString('hex')}`);
            const h = await fsp.open(p, flag);
            await h.close();
        }
    });
});
