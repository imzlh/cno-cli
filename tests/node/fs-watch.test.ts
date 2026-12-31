import { strictEqual, ok, rejects, throws } from 'node:assert';
import { getEventListeners, once } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test('fs.watch: a throwing close listener is invoked once', () =>
    withTempDir('fs-watch-close-throw', (root) => {
        const watcher = fs.watch(root);
        const failure = new Error('close listener failed');
        let calls = 0;
        watcher.on('close', () => {
            calls++;
            throw failure;
        });
        throws(() => watcher.close(), error => error === failure);
        strictEqual(calls, 1);
        watcher.close();
    }));

Deno.test('fs.watch: file writes report change with the selected filename encoding', () =>
    withTempDir('fs-watch-change', async (root) => {
        const target = path.join(root, 'file.txt');
        await fsp.writeFile(target, 'initial');
        for (const encoding of [undefined, 'buffer'] as const) {
            const change = Promise.withResolvers<[string, string | Buffer | null]>();
            const watcher = fs.watch(target, { encoding }, (type, name) => change.resolve([type, name]));
            watcher.once('error', change.reject);
            try {
                const [[type, name]] = await withTimeout(
                    Promise.all([change.promise, fsp.writeFile(target, encoding ?? 'modified')]),
                    3000, 'fs.watch change event',
                );
                strictEqual(type, 'change');
                if (name !== null) {
                    strictEqual(Buffer.isBuffer(name), encoding === 'buffer');
                    strictEqual(name.toString(), 'file.txt');
                }
            } finally {
                watcher.close();
            }
        }
    }));

Deno.test('fs.watch: ref/unref preserve identity and close detaches the abort listener', () =>
    withTempDir('fs-watch-close', async (root) => {
        const { signal } = new AbortController();
        const watcher = fs.watch(root, { signal });
        strictEqual(getEventListeners(signal, 'abort').length, 1);
        strictEqual(watcher.ref(), watcher);
        strictEqual(watcher.unref(), watcher);
        const closed = once(watcher, 'close');
        strictEqual(watcher.close(), undefined);
        await withTimeout(closed, 1000, 'fs.watch close event');
        strictEqual(getEventListeners(signal, 'abort').length, 0);
    }));

Deno.test('fs.watch: argument and native failures do not retain abort listeners', () =>
    withTempDir('fs-watch-failed', root => {
        const { signal } = new AbortController();
        throws(() => fs.watch(null as never, { signal }), TypeError);
        strictEqual(getEventListeners(signal, 'abort').length, 0);
        let watcher: fs.FSWatcher | undefined;
        try {
            throws(() => { watcher = fs.watch(path.join(root, 'missing'), { signal }); }, { code: 'ENOENT' });
            strictEqual(getEventListeners(signal, 'abort').length, 0);
        } finally {
            watcher?.close();
        }
    }));

Deno.test('fs.watchFile: an immediate mutation is compared with registration Stats', () =>
    withTempDir('fs-watch-file', async (root) => {
        const target = path.join(root, 'wf.txt');
        await fsp.writeFile(target, 'a');
        strictEqual(fs.unwatchFile(target), undefined);
        const changed = Promise.withResolvers<[fs.Stats, fs.Stats]>();
        let calls = 0;
        const listener = (curr: fs.Stats, prev: fs.Stats) => {
            calls++;
            changed.resolve([curr, prev]);
        };
        fs.watchFile(target, { interval: 20 }, listener);
        try {
            await fsp.appendFile(target, 'b');
            const [curr, prev] = await withTimeout(changed.promise, 2000, 'watchFile immediate mutation');
            strictEqual(calls, 1);
            ok(curr instanceof fs.Stats && prev instanceof fs.Stats);
            strictEqual(prev.size, 1);
            strictEqual(curr.size, 2);
        } finally {
            strictEqual(fs.unwatchFile(target, listener), undefined);
        }
    }));

Deno.test('fs.watchFile: bigint polling stops only the removed listener', () =>
    withTempDir('fs-watchfile-unwatch', async root => {
        const target = path.join(root, 'file.txt');
        await fsp.writeFile(target, 'a');
        const options = { interval: 20, bigint: true } as const;
        let removedCalls = 0;
        const removed = () => { removedCalls++; };
        const changed = Promise.withResolvers<fs.BigIntStats>();
        fs.watchFile(target, options, removed);
        try {
            fs.watchFile(target, options, changed.resolve);
            fs.unwatchFile(target, removed);
            await fsp.appendFile(target, 'b');
            const current = await withTimeout(changed.promise, 2000, 'remaining bigint listener');
            strictEqual(removedCalls, 0);
            strictEqual(current.size, 2n);
            strictEqual(typeof current.mtimeMs, 'bigint');
        } finally {
            fs.unwatchFile(target);
        }
    }));

Deno.test('fs.watchFile preserves the registration AsyncLocalStorage context', () =>
    withTempDir('fs-watch-context', async (root) => {
        const target = path.join(root, 'watch-file-async-context.txt');
        await fsp.writeFile(target, 'before');
        const storage = new AsyncLocalStorage<string>();
        let secondStore: string | undefined;
        const observedStore = Promise.withResolvers<string | undefined>();
        const listener = () => {
            observedStore.resolve(storage.getStore());
            fs.unwatchFile(target, listener);
        };

        storage.run('watch-file-context', () => {
            fs.watchFile(target, { interval: 10 }, listener);
        });
        storage.run('second-listener-context', () => {
            fs.watchFile(target, { interval: 10 }, () => { secondStore = storage.getStore(); });
        });
        try {
            await fsp.writeFile(target, 'after');
            const store = await withTimeout(observedStore.promise, 2000, 'watchFile callback context');
            strictEqual(store, 'watch-file-context');
            strictEqual(secondStore, 'watch-file-context');
        } finally {
            fs.unwatchFile(target);
        }
    }));

Deno.test('fs.watchFile: missing file reports zero stats once before creation', () =>
    withTempDir('fs-watch-missing', async (root) => {
        const target = path.join(root, 'missing-watch-file-baseline.txt');
        const staging = `${target}.staging`;
        for (const bigint of [false, true]) {
            const changes: Array<[fs.Stats | fs.BigIntStats, fs.Stats | fs.BigIntStats]> = [];
            let registering = true;
            let synchronous = false;
            const missing = Promise.withResolvers<void>();
            const created = Promise.withResolvers<void>();
            const listener = (curr: fs.Stats | fs.BigIntStats, prev: fs.Stats | fs.BigIntStats) => {
                synchronous ||= registering;
                changes.push([curr, prev]);
                if (curr.nlink === (bigint ? 0n : 0)) missing.resolve();
                else created.resolve();
            };
            if (bigint) fs.watchFile(target, { interval: 20, bigint: true }, listener);
            else fs.watchFile(target, { interval: 20 }, listener);
            registering = false;
            try {
                await withTimeout(missing.promise, 2000, 'watchFile initial missing state');
                strictEqual(synchronous, false);
                strictEqual(changes.length, 1);
                for (const stat of changes[0]) {
                    for (const key of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks', 'atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs'] as const) {
                        strictEqual(stat[key], bigint ? 0n : 0, key);
                    }
                    strictEqual(stat.mtime.getTime(), 0);
                }
                await fsp.writeFile(staging, 'created');
                await fsp.rename(staging, target);
                await withTimeout(created.promise, 2000, 'watchFile creation after missing state');
                strictEqual(changes.length, 2);
                strictEqual(changes[1][0].size, bigint ? 7n : 7);
                strictEqual(changes[1][1].size, bigint ? 0n : 0);
            } finally {
                fs.unwatchFile(target);
                await fsp.rm(target, { force: true });
                await fsp.rm(staging, { force: true });
            }
        }
    }));

Deno.test('fs.promises.watch: reports creation errors once and then ends', () =>
    withTempDir('fs-promises-watch-missing', async root => {
        const controller = new AbortController();
        const target = path.join(root, 'does-not-exist');
        const watcher = fsp.watch(target, { signal: controller.signal });
        await rejects(watcher.next(), { code: 'ENOENT', syscall: 'watch', path: target, filename: target });
        strictEqual((await watcher.next()).done, true);
        strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
    }));

Deno.test('fs.promises.watch: pre-abort and in-flight abort reject once with the original cause', () =>
    withTempDir('fs-promises-watch-abort', async root => {
        for (const preAborted of [true, false]) {
            const controller = new AbortController();
            const reason = new Error('stop');
            if (preAborted) controller.abort(reason);
            const watcher = fsp.watch(root, { signal: controller.signal });
            const pending = watcher.next();
            if (!preAborted) controller.abort(reason);
            await rejects(pending, error => {
                ok(error instanceof Error);
                strictEqual(error.name, 'AbortError');
                strictEqual((error as NodeJS.ErrnoException).code, 'ABORT_ERR');
                strictEqual(error.cause, reason);
                return true;
            });
            strictEqual((await watcher.next()).done, true);
            strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
        }
    }));

Deno.test('fs.promises.watch: validates options lazily and preserves Node validation order', async () => {
    const signal = AbortSignal.abort();
    for (const [target, options, message] of [
        [null, null, /"options"/],
        [null, [], /"options"/],
        [null, Object.assign([], { signal }), /"options"/],
        [null, { signal }, /"path"/],
        [null, { recursive: 'yes' }, /options\.recursive/],
        ['.', { persistent: 'yes' }, /options\.persistent/],
    ] as const) {
        const watcher = fsp.watch(target as never, options as never);
        await rejects(watcher.next(), { code: 'ERR_INVALID_ARG_TYPE', message });
        strictEqual((await watcher.next()).done, true);
    }
    const invalidEncoding = fsp.watch('.', { encoding: 'not-an-encoding' as never });
    await rejects(invalidEncoding.next(), { code: 'ERR_INVALID_ARG_VALUE' });
});

Deno.test('fs.promises.watch: abort cannot be stopped by an earlier listener', () =>
    withTempDir('fs-promises-watch-abort-protected', async root => {
        const controller = new AbortController();
        controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
        const watcher = fsp.watch(root, { signal: controller.signal });
        const pending = watcher.next();
        controller.abort('cancelled');
        await rejects(withTimeout(pending, 2000, 'protected abort'), { code: 'ABORT_ERR', cause: 'cancelled' });
        strictEqual(getEventListeners(controller.signal, 'abort').length, 1);
        strictEqual((await watcher.next()).done, true);
    }));

Deno.test('fs.promises.watch: queue overflow fails and closes the iterator', () =>
    withTempDir('fs-promises-watch-overflow', async root => {
        const controller = new AbortController();
        const watcher = fsp.watch(root, { signal: controller.signal, maxQueue: 0, overflow: 'error' as never });
        try {
            await withTimeout(Promise.all([
                rejects(watcher.next(), { code: 'ERR_FS_WATCH_QUEUE_OVERFLOW' }),
                fsp.writeFile(path.join(root, 'overflow.txt'), 'event'),
            ]), 2000, 'watch queue overflow');
            strictEqual((await watcher.next()).done, true);
        } finally {
            controller.abort();
        }
    }));

Deno.test('fs.promises.watch: concurrent next calls each receive an event', () =>
    withTempDir('fs-promises-watch-concurrent', async root => {
        const controller = new AbortController();
        const watcher = fsp.watch(root, { signal: controller.signal });
        const pending = [watcher.next(), watcher.next()];
        try {
            for (const [index, next] of pending.entries()) {
                await fsp.writeFile(path.join(root, String(index)), 'event');
                const result = await withTimeout(next, 2000, 'watch change');
                strictEqual(result.done, false);
            }
        } finally {
            controller.abort();
            await Promise.allSettled(pending);
            await watcher.return!();
        }
    }));
