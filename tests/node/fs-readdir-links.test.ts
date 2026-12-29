/**
 * Recursive readdir/opendir across the three Windows link kinds.
 *
 * Every expectation here was measured against real node v24.18.0 on Windows 11.
 * The two headline facts, because they are counter-intuitive:
 *
 *  1. A junction and a directory symlink are INDISTINGUISHABLE at the dirent
 *     level. Node reports `isDirectory()===false, isSymbolicLink()===true` for
 *     both (libuv tests FILE_ATTRIBUTE_REPARSE_POINT before
 *     FILE_ATTRIBUTE_DIRECTORY). So the dirent type cannot be used to decide
 *     whether to descend.
 *  2. Node uses TWO DIFFERENT descend gates and they disagree with each other:
 *       - readdirSync / readdir(cb), both with and without withFileTypes, and
 *         fsp.readdir WITHOUT withFileTypes -> descend into anything that
 *         *resolves* to a directory, so junctions AND directory symlinks are
 *         walked.
 *       - fsp.readdir WITH withFileTypes, and every opendir form -> descend
 *         only into real directories, so no reparse point is ever walked.
 */

import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join, relative } from 'node:path';
import { AsyncDir } from '../../cno/src/node/fs/utils-dir.ts';
import { withTempDir } from '../_helpers/temp.ts';

const isWindows = Deno.build.os === 'windows';

function symlinkUnavailable(error: unknown): boolean {
    if (!isWindows || !(error instanceof Error)) return false;
    const code = Reflect.get(error, 'code');
    return code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS';
}

function createOptionalWindowsSymlink(create: () => void): boolean {
    try {
        create();
        return true;
    } catch (error) {
        if (!symlinkUnavailable(error)) throw error;
        return false;
    }
}

interface Fixture {
    /** The directory the tests walk. */
    walk: string;
    /** Which link kinds this machine actually allowed us to create. */
    have: { jnc: boolean; dsym: boolean; fsym: boolean };
}

/**
 * walk/
 *   plain.txt
 *   realdir/r1.txt
 *   jnc   -> ../target     (junction, needs no elevation)
 *   dsym  -> ../target     (directory symlink, needs privilege -> may be absent)
 *   fsym  -> ../tfile.txt  (file symlink, needs privilege -> may be absent)
 * target/
 *   file2.txt
 *   deep/file3.txt
 */
function build(root: string): Fixture {
    const target = join(root, 'target');
    const walk = join(root, 'walk');
    fs.mkdirSync(join(target, 'deep'), { recursive: true });
    fs.writeFileSync(join(target, 'file2.txt'), 'f2');
    fs.writeFileSync(join(target, 'deep', 'file3.txt'), 'f3');
    fs.writeFileSync(join(root, 'tfile.txt'), 'tf');
    fs.mkdirSync(join(walk, 'realdir'), { recursive: true });
    fs.writeFileSync(join(walk, 'plain.txt'), 'p');
    fs.writeFileSync(join(walk, 'realdir', 'r1.txt'), 'r1');

    const have = { jnc: false, dsym: false, fsym: false };
    // Junctions need no elevation. Windows directory/file symlinks may be
    // unavailable without the symlink privilege.
    fs.symlinkSync(target, join(walk, 'jnc'), 'junction');
    have.jnc = true;
    have.dsym = createOptionalWindowsSymlink(() => fs.symlinkSync(target, join(walk, 'dsym'), 'dir'));
    have.fsym = createOptionalWindowsSymlink(() => fs.symlinkSync(join(root, 'tfile.txt'), join(walk, 'fsym'), 'file'));
    return { walk, have };
}

const slash = (s: unknown) => String(s).replaceAll('\\', '/');
const sorted = (l: unknown[]) => l.map(slash).sort();

/** Entries always present regardless of which links could be created. */
function baseNames(have: Fixture['have']): string[] {
    const n = ['plain.txt', 'realdir'];
    if (have.jnc) n.push('jnc');
    if (have.dsym) n.push('dsym');
    if (have.fsym) n.push('fsym');
    return n;
}

/** What the 'follow' gate must produce: link targets walked. */
function followExpected(have: Fixture['have']): string[] {
    const out = [...baseNames(have), 'realdir/r1.txt'];
    for (const link of ['jnc', 'dsym'] as const) {
        if (!have[link]) continue;
        out.push(`${link}/deep`, `${link}/file2.txt`, `${link}/deep/file3.txt`);
    }
    return out.sort();
}

/** What the 'strict' gate must produce: no reparse point walked. */
function strictExpected(have: Fixture['have']): string[] {
    return [...baseNames(have), 'realdir/r1.txt'].sort();
}

/** Dirent -> compact predicate string, so a wrong predicate is visible. */
function flags(d: fs.Dirent): string {
    return (d.isFile() ? 'F' : '-') +
        (d.isDirectory() ? 'D' : '-') +
        (d.isSymbolicLink() ? 'L' : '-') +
        (d.isFIFO() ? 'P' : '-') +
        (d.isSocket() ? 'S' : '-') +
        (d.isCharacterDevice() ? 'C' : '-') +
        (d.isBlockDevice() ? 'B' : '-');
}

/** Dirent from a recursive walk -> path relative to the walk root. */
function relOf(walk: string, d: fs.Dirent): string {
    const parent = slash(d.parentPath);
    const base = slash(walk);
    const tail = parent === base ? '' : parent.slice(base.length + 1) + '/';
    return tail + String(d.name);
}

function readdirCb(path: string, options?: unknown): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
        const done = (err: unknown, list: unknown) => err ? reject(err) : resolve(list as unknown[]);
        if (options === undefined) fs.readdir(path, done as never);
        else fs.readdir(path, options as never, done as never);
    });
}

function opendirCb(path: string, options?: { recursive?: boolean }): Promise<fs.Dir> {
    return new Promise((resolve, reject) => {
        const done = (err: NodeJS.ErrnoException | null, dir: fs.Dir) => err ? reject(err) : resolve(dir);
        if (options === undefined) fs.opendir(path, done);
        else fs.opendir(path, options, done);
    });
}

async function drain(dir: fs.Dir): Promise<fs.Dirent[]> {
    const out: fs.Dirent[] = [];
    for await (const entry of dir) out.push(entry);
    return out;
}

// ---------------------------------------------------------------------------

Deno.test({
    name: 'fs links: a junction and a directory symlink are both reported as symlinks, never directories',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-dirent', async (root) => {
            const { walk, have } = build(root);
            ok(have.jnc, 'a junction must be creatable without elevation');

            const byName = new Map<string, string>();
            for (const d of fs.readdirSync(walk, { withFileTypes: true })) byName.set(String(d.name), flags(d));

            // The measured answer: identical predicates for all three link kinds.
            strictEqual(byName.get('jnc'), '--L----');
            if (have.dsym) strictEqual(byName.get('dsym'), '--L----');
            if (have.fsym) strictEqual(byName.get('fsym'), '--L----');
            strictEqual(byName.get('realdir'), '-D-----');
            strictEqual(byName.get('plain.txt'), 'F------');

            // Same classification through the async and opendir surfaces.
            const viaPromises = new Map<string, string>();
            for (const d of await fsp.readdir(walk, { withFileTypes: true })) viaPromises.set(String(d.name), flags(d));
            strictEqual(viaPromises.get('jnc'), '--L----');

            const viaOpendir = new Map<string, string>();
            for (const d of await drain(await fsp.opendir(walk))) viaOpendir.set(String(d.name), flags(d));
            strictEqual(viaOpendir.get('jnc'), '--L----');

            const viaOpendirSync = new Map<string, string>();
            const dir = fs.opendirSync(walk);
            for (let e = dir.readSync(); e !== null; e = dir.readSync()) viaOpendirSync.set(String(e.name), flags(e));
            dir.closeSync();
            strictEqual(viaOpendirSync.get('jnc'), '--L----');
        });
    },
});

Deno.test({
    name: 'fs links: recursive sync and callback readdir follow directory links but not file symlinks',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-sync-rec', async (root) => {
            const { walk, have } = build(root);
            ok(have.jnc);

            const expected = followExpected(have);
            for (const entries of [
                fs.readdirSync(walk, { recursive: true }),
                await readdirCb(walk, { recursive: true }),
            ]) {
                deepStrictEqual(sorted(entries), expected);
            }

            // withFileTypes uses the same gate here — names are leaf basenames and
            // parentPath is the real container, so rebuild the relative path.
            for (const dirents of [
                fs.readdirSync(walk, { withFileTypes: true, recursive: true }),
                await readdirCb(walk, { withFileTypes: true, recursive: true }) as fs.Dirent[],
            ]) {
                deepStrictEqual(dirents.map((d) => relOf(walk, d)).sort(), expected);
            }

            // The junction's own subtree really is reachable through the link path.
            const viaLink = fs.readdirSync(join(walk, 'jnc'), { recursive: true });
            deepStrictEqual(sorted(viaLink), ['deep', 'deep/file3.txt', 'file2.txt']);
        });
    },
});

Deno.test({
    name: 'fs links: fsp.readdir follows links for plain names but not with withFileTypes',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-fsp-rec', async (root) => {
            const { walk, have } = build(root);
            ok(have.jnc);

            // Plain names: the permissive gate, same as readdirSync.
            deepStrictEqual(sorted(await fsp.readdir(walk, { recursive: true })), followExpected(have));

            // withFileTypes: the strict gate. This asymmetry is Node's, measured —
            // fsp.readdir disagrees with readdirSync on the very same directory.
            const dirents = await fsp.readdir(walk, { withFileTypes: true, recursive: true });
            deepStrictEqual(dirents.map((d) => relOf(walk, d)).sort(), strictExpected(have));
        });
    },
});

Deno.test({
    name: 'fs links: opendir recursive walks real directories only and reports container parentPath',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-opendir-rec', async (root) => {
            const { walk, have } = build(root);
            ok(have.jnc);
            const expected = strictExpected(have);

            // opendirSync — the recursive option used to be ignored outright.
            const syncDir = fs.opendirSync(walk, { recursive: true });
            strictEqual(slash(syncDir.path), slash(walk), 'dir.path stays the walk root');
            const syncEntries: fs.Dirent[] = [];
            for (let e = syncDir.readSync(); e !== null; e = syncDir.readSync()) syncEntries.push(e);
            deepStrictEqual(syncEntries.map((d) => relOf(walk, d)).sort(), expected);
            // Node keeps returning null past exhaustion rather than throwing.
            strictEqual(syncDir.readSync(), null);
            syncDir.closeSync();

            // fsp.opendir
            const promiseDir = await fsp.opendir(walk, { recursive: true });
            strictEqual(slash(promiseDir.path), slash(walk));
            deepStrictEqual((await drain(promiseDir)).map((d) => relOf(walk, d)).sort(), expected);

            // callback opendir
            const cbDir = await opendirCb(walk, { recursive: true });
            deepStrictEqual((await drain(cbDir)).map((d) => relOf(walk, d)).sort(), expected);

            // A nested entry's parentPath is its real container, not the root.
            const nested = syncEntries.find((d) => String(d.name) === 'r1.txt');
            ok(nested !== undefined, 'recursive opendir must reach realdir/r1.txt');
            strictEqual(slash(nested.parentPath), slash(join(walk, 'realdir')));
        });
    },
});

Deno.test('fs opendir: recursion defers descendants and exhaustion stays null', async () => {
    await withTempDir('fs-links-opendir-end', async root => {
        const walk = join(root, 'walk');
        const child = join(walk, 'child');
        fs.mkdirSync(child, { recursive: true });
        fs.mkdirSync(join(walk, 'empty'));
        fs.writeFileSync(join(walk, 'root-file'), 'root');
        fs.writeFileSync(join(child, 'early'), 'early');
        const readers = [
            { name: 'sync', open: (target: string) => fs.opendirSync(target, { recursive: true }), read: (dir: fs.Dir) => dir.readSync() },
            { name: 'promise', open: (target: string) => fsp.opendir(target, { recursive: true }), read: (dir: fs.Dir) => dir.read() },
            { name: 'callback', open: (target: string) => opendirCb(target, { recursive: true }), read: (dir: fs.Dir) => new Promise<fs.Dirent | null>((resolve, reject) => {
                dir.read((error, entry) => error ? reject(error) : resolve(entry));
            }) },
            { name: 'sync-promise', open: (target: string) => fs.opendirSync(target, { recursive: true }), read: (dir: fs.Dir) => dir.read() },
            { name: 'sync-callback', open: (target: string) => fs.opendirSync(target, { recursive: true }), read: (dir: fs.Dir) => new Promise<fs.Dirent | null>((resolve, reject) => {
                dir.read((error, entry) => error ? reject(error) : resolve(entry));
            }) },
        ];
        for (const reader of readers) {
            const walkPath = reader.name === 'sync' ? walk : relative(process.cwd(), walk);
            for (const [target, code] of [[join(root, 'missing'), 'ENOENT'], [join(walk, 'root-file'), 'ENOTDIR']]) {
                await rejects(async () => { await reader.open(target); }, { code, syscall: 'opendir' });
            }
            const dir = await reader.open(walkPath);
            try {
                fs.writeFileSync(join(child, 'late'), 'late');
                const entries: fs.Dirent[] = [];
                for (let count = 0; count < 5; count++) {
                    const entry = await reader.read(dir);
                    ok(entry !== null);
                    entries.push(entry);
                }
                strictEqual(dir.path, walkPath);
                deepStrictEqual(entries.slice(0, 3).map(entry => slash(entry.parentPath)), Array(3).fill(slash(walkPath)));
                deepStrictEqual(entries.map(entry => relOf(walkPath, entry)).sort(), ['child', 'child/early', 'child/late', 'empty', 'root-file']);
                for (const entry of entries) {
                    strictEqual(slash(entry.parentPath), slash(join(walkPath, entry.name === 'early' || entry.name === 'late' ? 'child' : '.')));
                }
                strictEqual(await reader.read(dir), null);
                strictEqual(await reader.read(dir), null);
            } finally {
                await dir[Symbol.asyncDispose]();
                fs.unlinkSync(join(child, 'late'));
            }
        }
        for (const recursive of [false, true]) {
            for (const open of [() => fsp.opendir(walk, { recursive }), () => opendirCb(walk, { recursive })]) {
                const dir = await open();
                try {
                    const count = recursive ? 4 : 3;
                    const entries = await Promise.all(Array.from({ length: count + 2 }, () => dir.read()));
                    const actual = entries.slice(0, count);
                    ok(actual.every(entry => entry !== null));
                    deepStrictEqual(actual.map(entry => relOf(walk, entry!)).sort(), recursive ? ['child', 'child/early', 'empty', 'root-file'] : ['child', 'empty', 'root-file']);
                    deepStrictEqual(entries.slice(count), [null, null]);
                } finally {
                    await dir[Symbol.asyncDispose]();
                }
            }
        }
        const engine = import.meta.use('engine');
        for (const boundary of ['init-read', 'init-close', 'settled-close'] as const) {
            const dir = await fsp.opendir(walk, { recursive: true });
            const previous = engine.promiseHook();
            let armed = true;
            let reentered = false;
            let nested: Promise<fs.Dirent | null> | undefined;
            let closing: Promise<void> | undefined;
            let reading: Promise<fs.Dirent | null> | undefined;
            let reservedRead: Promise<unknown> | undefined;
            let hookError: unknown;
            try {
                engine.promiseHook((state, promise, parent) => {
                    try {
                        previous?.(state, promise, parent);
                        if (!armed) return;
                        if (boundary === 'settled-close' && state === engine.PromiseState.CONSTRUCT && reservedRead === undefined) {
                            reservedRead = promise;
                            return;
                        }
                        if (boundary === 'settled-close' ? state !== engine.PromiseState.FULFILLED || promise !== reservedRead : state !== engine.PromiseState.CONSTRUCT) return;
                        armed = false;
                        reentered = true;
                        throws(() => dir.closeSync(), { code: 'ERR_DIR_CONCURRENT_OPERATION' });
                        if (boundary === 'init-read') nested = dir.read();
                        else closing = dir.close();
                    } catch (error) { hookError = error; }
                });
                reading = dir.read();
                const first = await reading;
                ok(first !== null);
                if (nested) {
                    const second = await nested;
                    ok(second !== null);
                    ok(first.name !== second.name);
                }
                if (closing) await Promise.all([closing, dir[Symbol.asyncDispose]()]);
                strictEqual(hookError, undefined);
                strictEqual(reentered, true);
            } finally {
                engine.promiseHook(previous);
                await dir[Symbol.asyncDispose]();
            }
        }

        const emptyDir = fs.opendirSync(join(walk, 'empty'), { recursive: true });
        try {
            strictEqual(emptyDir.readSync(), null);
            strictEqual(emptyDir.readSync(), null);
        } finally {
            emptyDir.closeSync();
        }

        if (!isWindows) {
            fs.chmodSync(child, 0);
            try {
                let blocked = false;
                try { fs.readdirSync(child); } catch (error) {
                    blocked = (error as NodeJS.ErrnoException).code === 'EACCES';
                    if (!blocked) throw error;
                }
                if (blocked) {
                    for (const reader of readers) {
                        const dir = await reader.open(walk);
                        try {
                            await rejects(async () => {
                                for (let count = 0; count < 4; count++) await reader.read(dir);
                            }, { code: 'EACCES', syscall: 'opendir', path: child });
                        } finally {
                            await dir[Symbol.asyncDispose]();
                        }
                    }
                    for (const reader of readers) (await reader.open(walk)).closeSync();
                }
            } finally {
                fs.chmodSync(child, 0o700);
            }
        }
    });
});

Deno.test('fs opendir: disposal is idempotent after disposal, explicit close, and iterator return', async () => {
    await withTempDir('fs-dir-dispose', async root => {
        fs.mkdirSync(join(root, 'entry'));
        fs.writeFileSync(join(root, 'entry', 'nested'), 'entry');
        const closedError = { code: 'ERR_DIR_CLOSED' };
        const openDirectories = [
            () => fs.opendirSync(root),
            () => fs.opendirSync(root, { recursive: true }),
            () => fsp.opendir(root),
            () => fsp.opendir(root, { recursive: true }),
            () => opendirCb(root),
            () => opendirCb(root, { recursive: true }),
        ];

        for (const open of openDirectories) {
            for (const boundary of ['dispose', 'sync-dispose', 'sync-close', 'close', 'iterator', 'unstarted-iterator'] as const) {
                const dir = await open();
                try {
                    if (boundary === 'dispose') {
                        await Promise.all([dir[Symbol.asyncDispose](), dir[Symbol.asyncDispose]()]);
                    } else if (boundary === 'sync-dispose') {
                        strictEqual(dir[Symbol.dispose](), undefined);
                        await rejects(dir.read(), closedError);
                    } else if (boundary === 'sync-close') {
                        strictEqual(dir.closeSync(), undefined);
                    } else if (boundary === 'close') {
                        const closing = dir.close();
                        await Promise.all([closing, dir[Symbol.asyncDispose]()]);
                    } else if (boundary === 'unstarted-iterator') {
                        const iterator = dir[Symbol.asyncIterator]();
                        await iterator.return?.();
                    } else {
                        let entries = 0;
                        for await (const entry of dir) {
                            strictEqual(entry.name, 'entry');
                            entries++;
                            break;
                        }
                        strictEqual(entries, 1);
                    }
                    await dir[Symbol.asyncDispose]();
                    await dir[Symbol.asyncDispose]();
                    dir[Symbol.dispose]();
                    throws(() => dir.closeSync(), closedError);
                    await rejects(dir.read(), closedError);
                    await rejects(dir.close(), closedError);
                } finally {
                    try { await dir.close(); } catch {}
                }
            }
        }

        const handle = await import.meta.use('asyncfs').readDir(root);
        const nativeDir = new AsyncDir(root, handle);
        nativeDir[Symbol.dispose]();
        strictEqual(handle.path, undefined, 'sync disposal releases the native directory before returning');
        await nativeDir[Symbol.asyncDispose]();

        for (const recursive of [false, true]) {
            for (const open of [() => fsp.opendir(root, { recursive }), () => opendirCb(root, { recursive })]) {
                for (const operation of ['closeSync', Symbol.dispose] as const) {
                    const dir = await open();
                    try {
                        const reading = dir.read();
                        throws(() => dir[operation](), { code: 'ERR_DIR_CONCURRENT_OPERATION' });
                        strictEqual((await reading)?.name, 'entry');
                        if (recursive) strictEqual((await dir.read())?.name, 'nested');
                        strictEqual(await dir.read(), null);
                        dir[operation]();
                        await rejects(dir.read(), closedError);
                    } finally {
                        await dir[Symbol.asyncDispose]();
                    }
                }
                const dir = await open();
                const first = dir.read();
                const second = dir.read();
                const closing = dir.close();
                await rejects(dir.read(), closedError);
                strictEqual((await first)?.name, 'entry');
                strictEqual((await second)?.name, recursive ? 'nested' : undefined);
                await Promise.all([closing, dir[Symbol.asyncDispose]()]);
            }
        }

        const dir = fs.opendirSync(root);
        dir[Symbol.dispose]();
        dir[Symbol.dispose]();
        await dir[Symbol.asyncDispose]();
        throws(() => dir.readSync(), closedError);
        throws(() => dir.closeSync(), closedError);

        const concurrentlyClosed = fs.opendirSync(root);
        const closing = concurrentlyClosed.close();
        concurrentlyClosed.closeSync();
        await closing;
        await concurrentlyClosed[Symbol.asyncDispose]();
    });
});

Deno.test('fs opendir: concurrent disposal waits for the shared native close result', async () => {
    const nativeError = import.meta.use('error');
    for (const closeFails of [false, true]) {
        const readFailure = nativeError.Error(nativeError.errno.EIO);
        const closeFailure = new Error('close after failed read');
        let closeCalls = 0;
        const handle: CModuleAsyncFS.DirHandle = {
            path: 'failed-read-dir',
            closeSync() {},
            async close() {
                closeCalls++;
                if (closeFails) throw closeFailure;
            },
            async next() { throw readFailure; },
            async *[Symbol.asyncIterator]() {},
            [Symbol.toStringTag]: 'DirHandle',
        };
        const dir = new AsyncDir(handle.path, handle);
        await rejects(dir.read(), error => {
            if (closeFails) {
                ok(error instanceof AggregateError);
                strictEqual(error.errors[1], closeFailure);
                error = error.errors[0];
            }
            strictEqual((error as NodeJS.ErrnoException).code, 'EIO');
            strictEqual((error as NodeJS.ErrnoException).syscall, 'readdir');
            strictEqual((error as NodeJS.ErrnoException).path, handle.path);
            return true;
        });
        if (closeFails) await rejects(dir[Symbol.asyncDispose](), error => error === closeFailure);
        else await dir[Symbol.asyncDispose]();
        strictEqual(closeCalls, 1);
    }
    for (const initiator of ['close', 'callback', 'dispose'] as const) {
        for (const failClose of [false, true]) {
            const failure = new Error('deferred directory close failed');
            let releaseRead!: () => void;
            const nativeRead = new Promise<void>(resolve => {
                releaseRead = resolve;
            });
            let releaseClose!: () => void;
            const nativeClose = new Promise<void>(resolve => {
                releaseClose = resolve;
            });
            let markCloseStarted!: () => void;
            const closeStarted = new Promise<void>(resolve => {
                markCloseStarted = resolve;
            });
            let closeCalls = 0;
            const completionOrder: string[] = [];
            const handle: CModuleAsyncFS.DirHandle = {
                path: 'deferred-dir',
                closeSync() {
                    throw new Error('async disposal must wait for the asynchronous native close');
                },
                close() {
                    closeCalls++;
                    markCloseStarted();
                    return nativeClose.then(() => {
                        if (failClose) throw failure;
                    });
                },
                next() {
                    return nativeRead.then(() => ({ done: true as const, value: undefined }));
                },
                async *[Symbol.asyncIterator]() {},
                [Symbol.toStringTag]: 'DirHandle',
            };
            const dir = new AsyncDir(handle.path, handle);
            const reading = dir.read().then(entry => {
                strictEqual(entry, null);
                completionOrder.push('read');
            });
            const first = initiator === 'dispose'
                ? dir[Symbol.asyncDispose]()
                : initiator === 'close'
                    ? dir.close()
                    : new Promise<void>((resolve, reject) => {
                        dir.close(error => error ? reject(error) : resolve());
                    });
            const settled: number[] = [];
            const results = Promise.all([first, dir[Symbol.asyncDispose](), dir[Symbol.asyncDispose]()]
                .map((pending, index) => pending.then(
                    () => { settled.push(index); completionOrder.push('close'); return null; },
                    error => { settled.push(index); completionOrder.push('close'); return error; },
                )));
            try {
                await new Promise<void>(resolve => setTimeout(resolve, 0));
                strictEqual(closeCalls, 0);
                deepStrictEqual(completionOrder, []);
                releaseRead();
                await closeStarted;
                await new Promise<void>(resolve => setTimeout(resolve, 0));
                strictEqual(closeCalls, 1);
                deepStrictEqual(settled, []);
                deepStrictEqual(completionOrder, ['read']);
                await rejects(dir.close(), { code: 'ERR_DIR_CLOSED' });
                const duplicateError = await new Promise<NodeJS.ErrnoException | null>(resolve => dir.close(resolve));
                strictEqual(duplicateError?.code, 'ERR_DIR_CLOSED');
                deepStrictEqual(settled, []);
                releaseClose();
                for (const result of await results) strictEqual(result, failClose ? failure : null);
                await reading;
                deepStrictEqual(completionOrder, ['read', 'close', 'close', 'close']);
                strictEqual(closeCalls, 1);
                if (failClose) {
                    await rejects(dir[Symbol.asyncDispose](), error => error === failure);
                } else {
                    await dir[Symbol.asyncDispose]();
                }
            } finally {
                releaseRead();
                releaseClose();
                await results;
                await reading;
            }
        }
    }
});

Deno.test({
    name: 'fs links: a recursive walk emits every entry of a level before the next level',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-bfs', async (root) => {
            const { walk, have } = build(root);
            ok(have.jnc);

            // Node's recursive readdirSync is breadth-first; a depth-first walk
            // interleaves the levels. Assert the structural property, not the
            // sibling order, which follows the underlying directory order.
            const depths = fs.readdirSync(walk, { recursive: true })
                .map((s) => slash(s).split('/').length);
            for (let i = 1; i < depths.length; i++) {
                ok(depths[i]! >= depths[i - 1]!, `level order broke at index ${i}: ${depths.join(',')}`);
            }

            const opendirDepths = (await drain(await fsp.opendir(walk, { recursive: true })))
                .map((d) => relOf(walk, d).split('/').length);
            for (let i = 1; i < opendirDepths.length; i++) {
                ok(opendirDepths[i]! >= opendirDepths[i - 1]!, 'opendir recursive must be breadth-first');
            }
        });
    },
});

Deno.test({
    name: 'fs links: broken, relative and chained links are listed without aborting the walk',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-edge', async (root) => {
            const walk = join(root, 'walk');
            fs.mkdirSync(join(walk, 'sub'), { recursive: true });
            fs.writeFileSync(join(walk, 'sub', 's.txt'), 's');

            const made = { rel: false, chain: false };
            // Junctions do not require symlink privilege, even for a missing target.
            fs.symlinkSync(join(root, 'nope-dir'), join(walk, 'bjnc'), 'junction');
            // Relative directory symlink: resolved against the link's own directory.
            made.rel = createOptionalWindowsSymlink(() => fs.symlinkSync('sub', join(walk, 'relsym'), 'dir'));
            // Link to a link.
            if (made.rel) {
                made.chain = createOptionalWindowsSymlink(() => fs.symlinkSync(join(walk, 'relsym'), join(walk, 'chain'), 'dir'));
            }

            const names = fs.readdirSync(walk, { recursive: true }).map(slash);

            // A broken link is listed and simply not descended into — no throw.
            ok(names.includes('bjnc'));
            deepStrictEqual(names.filter((s) => s.startsWith('bjnc/')), []);
            // A relative target resolves against the link's directory, so the
            // walk reaches through it.
            if (made.rel) deepStrictEqual(names.filter((s) => s.startsWith('relsym/')), ['relsym/s.txt']);
            if (made.chain) deepStrictEqual(names.filter((s) => s.startsWith('chain/')), ['chain/s.txt']);
            ok(names.includes('sub/s.txt'));

            // The strict gate refuses every one of them.
            const strict = (await fsp.readdir(walk, { withFileTypes: true, recursive: true }))
                .map((d) => relOf(walk, d));
            if (made.rel) deepStrictEqual(strict.filter((s) => s.startsWith('relsym/')), []);
        });
    },
});

Deno.test({
    name: 'fs links: a junction cycle terminates instead of walking forever',
    ignore: !isWindows,
    async fn() {
        await withTempDir('fs-links-cycle', async (root) => {
            const walk = join(root, 'walk');
            fs.mkdirSync(join(walk, 'a'), { recursive: true });
            fs.writeFileSync(join(walk, 'a', 'leaf.txt'), 'x');
            fs.symlinkSync(walk, join(walk, 'a', 'loop'), 'junction');

            // Windows refuses to resolve a path past ~64 reparse traversals
            // (measured: the cutoff tracks the junction count, not the path
            // length), so the follow gate stops on its own. The strict gate never
            // enters the loop at all.
            const strict = await fsp.readdir(walk, { withFileTypes: true, recursive: true });
            deepStrictEqual(strict.map((d) => relOf(walk, d)).sort(), ['a', 'a/leaf.txt', 'a/loop']);

            const strictOpendir = await drain(await fsp.opendir(walk, { recursive: true }));
            deepStrictEqual(strictOpendir.map((d) => relOf(walk, d)).sort(), ['a', 'a/leaf.txt', 'a/loop']);
        });
    },
});

Deno.test('fs links: options.recursive is type-checked by readdirSync and callback readdir only', async () => {
    await withTempDir('fs-links-optval', async (root) => {
        const { walk } = build(root);

        // readdirSync rejects a non-boolean.
        for (const bad of ['yes', 1]) {
            throws(
                () => fs.readdirSync(walk, { recursive: bad as never }),
                { code: 'ERR_INVALID_ARG_TYPE', message: /options\.recursive/ },
            );
        }

        // The callback form throws synchronously, before the callback runs.
        throws(
            () => fs.readdir(walk, { recursive: 'yes' as never }, () => {}),
            { code: 'ERR_INVALID_ARG_TYPE' },
        );

        // null/undefined are accepted and mean non-recursive.
        strictEqual(fs.readdirSync(walk, { recursive: null as never }).length, fs.readdirSync(walk).length);

        // fsp.readdir and opendir skip the check and coerce truthily instead.
        const top = fs.readdirSync(walk).length;
        ok((await fsp.readdir(walk, { recursive: 'yes' as never })).length > top);
        const dir = fs.opendirSync(walk, { recursive: 'yes' as never });
        let n = 0;
        for (let e = dir.readSync(); e !== null; e = dir.readSync()) n++;
        dir.closeSync();
        ok(n > top, 'opendir must treat a truthy recursive as recursive');
    });
});

Deno.test('fs links: non-recursive readdir and opendir are unchanged by the recursive walk rework', async () => {
    await withTempDir('fs-links-plain', async (root) => {
        const { walk, have } = build(root);
        const expected = baseNames(have).sort();

        deepStrictEqual(sorted(fs.readdirSync(walk)), expected);
        deepStrictEqual(sorted(await fsp.readdir(walk)), expected);
        deepStrictEqual(sorted(await readdirCb(walk)), expected);
        const dirents = fs.readdirSync(walk, { withFileTypes: true });
        deepStrictEqual(dirents.map((d) => String(d.name)).sort(), expected);
        deepStrictEqual((await drain(await fsp.opendir(walk))).map((d) => String(d.name)).sort(), expected);

        // Every non-recursive dirent's parentPath is the directory itself.
        for (const d of dirents) {
            strictEqual(slash(d.parentPath), slash(walk));
        }
    });
});
