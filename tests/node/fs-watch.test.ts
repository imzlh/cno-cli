import { strictEqual, ok, throws } from 'node:assert';
import { getEventListeners } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withTempDir } from '../_helpers/temp.ts';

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
        let sawChange = false;
        const watcher = fs.watch(target, (eventType) => {
            if (eventType === 'change') sawChange = true;
        });
        try {
            await new Promise((r) => setTimeout(r, 150));
            await fsp.writeFile(target, 'modified');
            await new Promise((r) => setTimeout(r, 300));
            ok(sawChange, 'fs.watch must emit change event on file write');
        } finally {
            watcher.close();
        }
    }));

Deno.test('fs.watch: recursive option accepted', () =>
    withTempDir('fs-watch-recursive', (root) => {
        let watcher: ReturnType<typeof fs.watch> | undefined;
        try {
            watcher = fs.watch(root, { recursive: true });
            ok(watcher, 'recursive watch must be accepted');
        } catch (error) {
            ok(error instanceof Error && /not support|ENO/i.test(error.message), 'unsupported recursive must throw cleanly');
        } finally {
            watcher?.close();
        }
    }));

Deno.test('fs.watch: ref/unref return the watcher and close fires its event', () =>
    withTempDir('fs-watch-close', async (root) => {
        const w = fs.watch(root);
        strictEqual(w.ref(), w);
        strictEqual(w.unref(), w);
        let closed = false;
        w.on('close', () => { closed = true; });
        strictEqual(w.close(), undefined);
        await new Promise((r) => setTimeout(r, 30));
        ok(closed, 'close must emit');
    }));

Deno.test('fs.watch: encoding buffer yields Buffer filename when provided', () =>
    withTempDir('fs-watch-buffer', async (root) => {
        const target = path.join(root, 'buffer-name.txt');
        await fsp.writeFile(target, 'a');
        const seen = await new Promise<{ eventType: string; filename: Buffer | null }>((resolve, reject) => {
            const watcher = fs.watch(target, { encoding: 'buffer' }, (eventType, filename) => {
                watcher.close();
                resolve({
                    eventType,
                    filename: filename ?? null,
                });
            });
            watcher.once('error', reject);
            setTimeout(() => reject(new Error('timeout')), 3000);
            setTimeout(() => {
                fsp.writeFile(target, 'b').catch(reject);
            }, 150);
        });
        strictEqual(seen.eventType, 'change');
        ok(seen.filename === null || Buffer.isBuffer(seen.filename));
        if (seen.filename) strictEqual(seen.filename.toString(), 'buffer-name.txt');
    }));

Deno.test('fs.watchFile + unwatchFile', () =>
    withTempDir('fs-watch-file', async (root) => {
        const target = path.join(root, 'wf.txt');
        await fsp.writeFile(target, 'a');
        let changes = 0;
        let sawStatsObjects = false;
        const listener = (curr: fs.Stats, prev: fs.Stats) => {
            sawStatsObjects = curr instanceof fs.Stats && prev instanceof fs.Stats;
            if (curr.mtimeMs !== prev.mtimeMs) changes++;
        };
        fs.watchFile(target, { interval: 50 }, listener);
        try {
            await new Promise((r) => setTimeout(r, 100));
            await fsp.writeFile(target, 'b');
            await new Promise((r) => setTimeout(r, 200));
            strictEqual(fs.unwatchFile(target, listener), undefined);
            ok(sawStatsObjects, 'watchFile listener must receive fs.Stats objects');
            ok(changes >= 1, `watchFile must report >=1 change, got ${changes}`);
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
        const observedStore = new Promise<string | undefined>(resolve => { resolveStore = resolve; });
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
            await new Promise(resolve => setTimeout(resolve, 40));
            await fsp.writeFile(target, 'after');
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                const store = await Promise.race([
                    observedStore,
                    new Promise<undefined>((_, reject) => {
                        timeout = setTimeout(() => reject(new Error('watchFile timed out')), 2000);
                    }),
                ]);
                strictEqual(store, 'watch-file-context');
                strictEqual(secondStore, 'watch-file-context');
            } finally {
                if (timeout !== undefined) clearTimeout(timeout);
            }
        } finally {
            fs.unwatchFile(target);
        }
    }));

Deno.test('fs.watchFile: missing file reports zero stats once before creation', () =>
    withTempDir('fs-watch-missing', async (root) => {
        const target = path.join(root, 'missing-watch-file-baseline.txt');
        for (const bigint of [false, true]) {
            const changes: Array<[fs.Stats | fs.BigIntStats, fs.Stats | fs.BigIntStats]> = [];
            let registering = true;
            let synchronous = false;
            fs.watchFile(target, { interval: 20, bigint }, (curr, prev) => {
                synchronous ||= registering;
                changes.push([curr, prev]);
            });
            registering = false;
            try {
                await new Promise(resolve => setTimeout(resolve, 250));
                strictEqual(synchronous, false);
                strictEqual(changes.length, 1);
                for (const stat of changes[0]) {
                    for (const key of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks', 'atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs'] as const) {
                        strictEqual(stat[key], bigint ? 0n : 0, key);
                    }
                    strictEqual(stat.mtime.getTime(), 0);
                }
                await fsp.writeFile(target, 'created');
                await new Promise(resolve => setTimeout(resolve, 250));
                strictEqual(changes.length, 2);
                strictEqual(changes[1][0].size, bigint ? 7n : 7);
                strictEqual(changes[1][1].size, bigint ? 0n : 0);
            } finally {
                fs.unwatchFile(target);
                await fsp.rm(target, { force: true });
            }
        }
    }));

Deno.test('fs.watchFile: an immediate mutation is compared with registration state', () =>
    withTempDir('fs-watch-immediate', async (root) => {
        const target = path.join(root, 'watch-file-immediate-mutation.txt');
        await fsp.writeFile(target, 'before');
        let calls = 0;
        const listener = () => { calls++; };
        fs.watchFile(target, { interval: 20 }, listener);
        try {
            await fsp.writeFile(target, 'after-registration');
            await new Promise(resolve => setTimeout(resolve, 250));
            strictEqual(calls, 1);
        } finally {
            fs.unwatchFile(target, listener);
        }
    }));

Deno.test('fs.unwatchFile without prior watch is safe', () =>
    withTempDir('fs-unwatch-file', async (root) => {
        const target = path.join(root, 'wf2.txt');
        await fsp.writeFile(target, 'x');
        strictEqual(fs.unwatchFile(target), undefined);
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
