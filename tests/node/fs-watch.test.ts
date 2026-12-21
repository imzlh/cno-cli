import { strictEqual, ok, rejects, throws } from 'node:assert';
import { getEventListeners } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

async function writeAndWaitForChange(
    watcher: fs.FSWatcher,
    write: () => Promise<unknown>,
): Promise<{ eventType: string; filename: string | Buffer | null }> {
    let onChange!: (eventType: string, filename: string | Buffer) => void;
    let onError!: (error: Error) => void;
    const change = new Promise<{ eventType: string; filename: string | Buffer | null }>((resolve, reject) => {
        onChange = (eventType, filename) => resolve({ eventType, filename: filename ?? null });
        onError = reject;
        watcher.once('change', onChange);
        watcher.once('error', onError);
    });

    try {
        await withTimeout(
            Promise.all([Promise.resolve().then(write), change]),
            3000,
            'fs.watch change event',
        );
        return await change;
    } finally {
        watcher.off('change', onChange);
        watcher.off('error', onError);
    }
}

Deno.test('fs.watch: invalid paths do not retain abort listeners', () => {
    const controller = new AbortController();
    throws(() => fs.watch(null as never, { signal: controller.signal }), TypeError);
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
});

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

Deno.test('fs.watch: emits change on file write', () =>
    withTempDir('fs-watch-change', async (root) => {
        const target = path.join(root, 'file.txt');
        await fsp.writeFile(target, 'initial');
        const watcher = fs.watch(target);
        try {
            const event = await writeAndWaitForChange(watcher, () => fsp.writeFile(target, 'modified'));
            strictEqual(event.eventType, 'change', 'fs.watch must report a file write as change');
        } finally {
            watcher.close();
        }
    }));

Deno.test('fs.watch: ref/unref return the watcher and close fires its event', () =>
    withTempDir('fs-watch-close', async (root) => {
        const w = fs.watch(root);
        strictEqual(w.ref(), w);
        strictEqual(w.unref(), w);
        const closed = new Promise<void>(resolve => w.once('close', resolve));
        strictEqual(w.close(), undefined);
        await withTimeout(closed, 1000, 'fs.watch close event');
    }));

Deno.test('fs.watch: encoding buffer yields Buffer filename when provided', () =>
    withTempDir('fs-watch-buffer', async (root) => {
        const target = path.join(root, 'buffer-name.txt');
        await fsp.writeFile(target, 'a');
        const watcher = fs.watch(target, { encoding: 'buffer' });
        try {
            const seen = await writeAndWaitForChange(watcher, () => fsp.writeFile(target, 'b'));
            strictEqual(seen.eventType, 'change');
            ok(seen.filename === null || Buffer.isBuffer(seen.filename));
            if (seen.filename) strictEqual(seen.filename.toString(), 'buffer-name.txt');
        } finally {
            watcher.close();
        }
    }));

Deno.test('fs.watchFile + unwatchFile', () =>
    withTempDir('fs-watch-file', async (root) => {
        const target = path.join(root, 'wf.txt');
        await fsp.writeFile(target, 'a');
        strictEqual(fs.unwatchFile(target), undefined);
        let changes = 0;
        let sawStatsObjects = false;
        let resolveChange!: () => void;
        const changed = new Promise<void>(resolve => { resolveChange = resolve; });
        const listener = (curr: fs.Stats, prev: fs.Stats) => {
            sawStatsObjects = curr instanceof fs.Stats && prev instanceof fs.Stats;
            changes++;
            resolveChange();
        };
        fs.watchFile(target, { interval: 50 }, listener);
        try {
            await fsp.writeFile(target, 'changed');
            await withTimeout(changed, 2000, 'watchFile change after write');
            strictEqual(fs.unwatchFile(target, listener), undefined);
            ok(sawStatsObjects, 'watchFile listener must receive fs.Stats objects');
            ok(changes >= 1, `watchFile must report the file write, got ${changes} callbacks`);
        } finally {
            fs.unwatchFile(target, listener);
        }
    }));

Deno.test('fs.watchFile preserves the registration AsyncLocalStorage context', () =>
    withTempDir('fs-watch-context', async (root) => {
        const target = path.join(root, 'watch-file-async-context.txt');
        await fsp.writeFile(target, 'before');
        const storage = new AsyncLocalStorage<string>();
        let secondStore: string | undefined;
        let resolveStore!: (value: string | undefined) => void;
        const observedStore = withTimeout(
            new Promise<string | undefined>(resolve => { resolveStore = resolve; }),
            2000,
            'watchFile callback context',
        );
        const listener = () => {
            resolveStore(storage.getStore());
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
            const store = await observedStore;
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
            let resolveMissing!: () => void;
            let resolveCreated!: () => void;
            const missing = new Promise<void>(resolve => { resolveMissing = resolve; });
            const created = new Promise<void>(resolve => { resolveCreated = resolve; });
            fs.watchFile(target, { interval: 20, bigint }, (curr, prev) => {
                synchronous ||= registering;
                changes.push([curr, prev]);
                if (curr.nlink === (bigint ? 0n : 0)) resolveMissing();
                else resolveCreated();
            });
            registering = false;
            try {
                await withTimeout(missing, 2000, 'watchFile initial missing state');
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
                await withTimeout(created, 2000, 'watchFile creation after missing state');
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

Deno.test('fs.watchFile: an immediate mutation is compared with registration state', () =>
    withTempDir('fs-watch-immediate', async (root) => {
        const target = path.join(root, 'watch-file-immediate-mutation.txt');
        await fsp.writeFile(target, 'before');
        let calls = 0;
        let resolveChange!: () => void;
        const changed = new Promise<void>(resolve => { resolveChange = resolve; });
        const listener = () => {
            calls++;
            resolveChange();
        };
        fs.watchFile(target, { interval: 20 }, listener);
        try {
            await fsp.writeFile(target, 'after-registration');
            await withTimeout(changed, 2000, 'watchFile immediate mutation');
            strictEqual(calls, 1);
        } finally {
            fs.unwatchFile(target, listener);
        }
    }));

Deno.test('fs.watch: close removes its AbortSignal listener', () =>
    withTempDir('fs-watch-signal', (root) => {
        const { signal } = new AbortController();
        const watcher = fs.watch(root, { signal });
        strictEqual(getEventListeners(signal, 'abort').length, 1, 'watch must register one abort listener');
        watcher.close();
        strictEqual(getEventListeners(signal, 'abort').length, 0, 'close must detach the abort listener');
    }));

Deno.test('fs.watch: failed native creation removes its AbortSignal listener', () =>
    withTempDir('fs-watch-failed', (root) => {
        const { signal } = new AbortController();
        let watcher: ReturnType<typeof fs.watch> | undefined;
        try {
            throws(() => { watcher = fs.watch(path.join(root, 'does-not-exist'), { signal }); });
        } finally {
            watcher?.close();
        }
        strictEqual(getEventListeners(signal, 'abort').length, 0, 'failed watch must detach the abort listener');
    }));

Deno.test('fs.promises.watch: reports creation errors once and then ends', () =>
    withTempDir('fs-promises-watch-missing', async root => {
        const controller = new AbortController();
        const target = path.join(root, 'does-not-exist');
        const watcher = fsp.watch(target, { signal: controller.signal });
        await rejects(watcher.next(), error => {
            const failure = error as NodeJS.ErrnoException & { filename?: string };
            strictEqual(failure.code, 'ENOENT');
            strictEqual(failure.syscall, 'watch');
            strictEqual(failure.path, target);
            strictEqual(failure.filename, target);
            return true;
        });
        strictEqual((await watcher.next()).done, true);
        strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
    }));

Deno.test('fs.promises.watch: abort rejects once and then ends', async () =>
    withTempDir('fs-promises-watch-abort', async root => {
        const controller = new AbortController();
        const reason = new Error('stop');
        const watcher = fsp.watch(root, { signal: controller.signal });
        const pending = watcher.next();
        controller.abort(reason);
        await rejects(pending, error => {
            strictEqual((error as NodeJS.ErrnoException).name, 'AbortError');
            strictEqual((error as NodeJS.ErrnoException).code, 'ABORT_ERR');
            strictEqual((error as NodeJS.ErrnoException & { cause?: unknown }).cause, reason);
            return true;
        });
        strictEqual((await watcher.next()).done, true);
        strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
    }));

Deno.test('fs.promises.watch: pre-aborted signal rejects lazily after path validation', async () => {
    const controller = new AbortController();
    const reason = new Error('already stopped');
    controller.abort(reason);
    const watcher = fsp.watch(path.resolve('.'), { signal: controller.signal });
    await rejects(watcher.next(), error => {
        strictEqual((error as NodeJS.ErrnoException).name, 'AbortError');
        strictEqual((error as NodeJS.ErrnoException).code, 'ABORT_ERR');
        strictEqual((error as NodeJS.ErrnoException & { cause?: unknown }).cause, reason);
        return true;
    });
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
});

Deno.test('fs.promises.watch: validates options lazily and preserves Node validation order', async () => {
    for (const options of [null, [], Object.assign([], { signal: AbortSignal.abort() })]) {
        const invalidOptions = fsp.watch(null as never, options as never);
        await rejects(invalidOptions.next(), error => {
            strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
            strictEqual((error as Error).message.includes('"options"'), true);
            return true;
        });
        strictEqual((await invalidOptions.next()).done, true);
    }

    const invalidPath = fsp.watch(null as never, { signal: AbortSignal.abort() });
    await rejects(invalidPath.next(), error => {
        strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
        strictEqual((error as Error).message.includes('"path"'), true);
        return true;
    });

    const invalidRecursive = fsp.watch(null as never, { recursive: 'yes' as never });
    await rejects(invalidRecursive.next(), error => {
        strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
        strictEqual((error as Error).message.includes('options.recursive'), true);
        return true;
    });

    const invalidPersistent = fsp.watch(path.resolve('.'), { persistent: 'yes' as never });
    await rejects(invalidPersistent.next(), error => {
        strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
        strictEqual((error as Error).message.includes('options.persistent'), true);
        return true;
    });

    const invalidEncoding = fsp.watch(path.resolve('.'), { encoding: 'not-an-encoding' as never });
    await rejects(invalidEncoding.next(), error => {
        strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_VALUE');
        return true;
    });
});

Deno.test('fs.promises.watch: abort cannot be stopped by an earlier listener', async () =>
    await withTempDir('fs-promises-watch-abort-protected', async root => {
        const controller = new AbortController();
        controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
        const watcher = fsp.watch(root, { signal: controller.signal });
        const pending = watcher.next();
        controller.abort('cancelled');
        await rejects(pending, error => {
            strictEqual((error as NodeJS.ErrnoException).code, 'ABORT_ERR');
            strictEqual((error as NodeJS.ErrnoException & { cause?: unknown }).cause, 'cancelled');
            return true;
        });
        strictEqual(getEventListeners(controller.signal, 'abort').length, 1);
        await watcher.next();
    }));

Deno.test('fs.promises.watch: queue overflow fails and closes the iterator', async () =>
    await withTempDir('fs-promises-watch-overflow', async root => {
        const watcher = fsp.watch(root, { maxQueue: 0, overflow: 'error' });
        const failure = rejects(watcher.next(), error => {
            strictEqual((error as NodeJS.ErrnoException).code, 'ERR_FS_WATCH_QUEUE_OVERFLOW');
            return true;
        });
        await fsp.writeFile(path.join(root, 'overflow.txt'), 'event');
        await failure;
        strictEqual((await watcher.next()).done, true);
    }));

Deno.test('fs.promises.watch: concurrent next calls each receive an event', async () =>
    withTempDir('fs-promises-watch-concurrent', async root => {
        const watcher = fsp.watch(root);
        const first = watcher.next();
        const second = watcher.next();
        try {
            await fsp.writeFile(path.join(root, 'first.txt'), 'first');
            strictEqual((await first).done, false);
            await fsp.writeFile(path.join(root, 'second.txt'), 'second');
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                const result = await Promise.race([
                    second,
                    new Promise<never>((_, reject) => {
                        timeout = setTimeout(() => reject(new Error('watch timed out')), 2000);
                    }),
                ]);
                strictEqual(result.done, false);
            } finally {
                if (timeout !== undefined) clearTimeout(timeout);
            }
        } finally {
            await watcher.return();
        }
    }));
