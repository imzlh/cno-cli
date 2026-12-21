import { ok, strictEqual, throws } from 'node:assert';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isWithinPath(parent: string, candidate: string): boolean {
    const path = relative(parent, candidate);
    return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

async function closeWatcher(watcher: Deno.FsWatcher): Promise<void> {
    const iterator = watcher[Symbol.asyncIterator]();
    watcher.close();
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
        const result = await withTimeout(
            iterator.next(),
            Math.max(1, deadline - Date.now()),
            'watcher close did not settle next()',
        );
        if (result.done) return;
    }
    throw new Error('watcher close did not finish draining queued events');
}

async function withWatcher(
    watcher: Deno.FsWatcher,
    prepareReadinessEvent: (attempt: number) => string,
    run: (watcher: Deno.FsWatcher) => Promise<void>,
): Promise<void> {
    try {
        const readinessNames = new Set<string>();
        let ready = false;
        const readiness = nextMatchingEvent(
            watcher,
            event => event.paths.some(path => readinessNames.has(basename(path))),
            3000,
            'watcher did not acknowledge a readiness event',
        ).then(() => { ready = true; });
        let attempt = 0;
        while (!ready) {
            const path = prepareReadinessEvent(attempt++);
            readinessNames.add(basename(path));
            await Promise.race([readiness, sleep(25)]);
        }
        await readiness;
        await run(watcher);
    } finally {
        await closeWatcher(watcher);
    }
}

async function nextEvent(watcher: Deno.FsWatcher, timeout = 3000): Promise<Deno.FsEvent> {
    const iterator = watcher[Symbol.asyncIterator]();
    const result = await withTimeout(iterator.next(), timeout);
    ok(!result.done, 'watcher should yield an event before closing');
    return result.value;
}

async function nextMatchingEvent(
    watcher: Deno.FsWatcher,
    matches: (event: Deno.FsEvent) => boolean,
    timeout = 3000,
    label = 'watcher did not report the expected event',
): Promise<Deno.FsEvent> {
    const iterator = watcher[Symbol.asyncIterator]();
    const matching = (async () => {
        while (true) {
            const result = await iterator.next();
            ok(!result.done, 'watcher should yield an event before closing');
            if (matches(result.value)) return result.value;
        }
    })();
    return await withTimeout(matching, timeout, label);
}

async function eventsThrough(watcher: Deno.FsWatcher, name: string): Promise<Deno.FsEvent[]> {
    const seen: Deno.FsEvent[] = [];
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        const event = await nextEvent(watcher, Math.max(200, deadline - Date.now()));
        seen.push(event);
        if (event.paths.some(path => basename(path) === name)) break;
    }
    return seen;
}

/**
 * A barrier event orders the writes that happened before it, but a separate
 * native watcher notification can still arrive afterwards. Collect events
 * until a bounded quiet window so the ignore assertion also covers that tail.
 */
async function drainAfterBarrier(
    watcher: Deno.FsWatcher,
    quietMs = 500,
    budgetMs = 2_000,
): Promise<Deno.FsEvent[]> {
    const iterator = watcher[Symbol.asyncIterator]();
    const events: Deno.FsEvent[] = [];
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
        const waitMs = Math.min(quietMs, deadline - Date.now());
        const result = await new Promise<
            { kind: 'event'; value: IteratorResult<Deno.FsEvent> } | { kind: 'quiet' }
        >((resolve, reject) => {
            const timer = setTimeout(() => resolve({ kind: 'quiet' }), waitMs);
            iterator.next().then(
                value => {
                    clearTimeout(timer);
                    resolve({ kind: 'event', value });
                },
                error => {
                    clearTimeout(timer);
                    reject(error);
                },
            );
        });
        if (result.kind === 'quiet') {
            await iterator.return?.();
            return events;
        }
        if (result.value.done) return events;
        events.push(result.value.value);
    }
    await iterator.return?.();
    throw new Error('watcher did not stay quiet within the bounded post-barrier drain');
}

Deno.test({ name: 'deno fs upstream: watchFs ignore filters contained paths', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs', async (root) => {
        const ignored = join(root, 'ignored');
        Deno.mkdirSync(ignored);
        await withWatcher(Deno.watchFs(root, { ignore: ignored }), (attempt) => {
            const ready = join(root, `watch-ready-${attempt}`);
            Deno.mkdirSync(ready);
            return ready;
        }, async (watcher) => {
            Deno.writeTextFileSync(join(ignored, 'hidden.txt'), 'hidden');
            const visible = join(root, 'visible.txt');
            Deno.writeTextFileSync(visible, 'visible');
            const barrier = join(root, 'watch-barrier.txt');
            Deno.writeTextFileSync(barrier, 'barrier');

            const throughBarrier = await eventsThrough(watcher, 'watch-barrier.txt');
            const seen = throughBarrier.concat(await drainAfterBarrier(watcher));
            ok(seen.some(event => event.paths.some(path => basename(path) === 'visible.txt')));
            ok(seen.some(event => event.paths.some(path => basename(path) === 'watch-barrier.txt')));
            ok(seen.every(event => event.paths.every(path => !isWithinPath(ignored, path))));
        });
    });
});

Deno.test({ name: 'deno fs upstream: watchFs supports multiple roots and iterator return', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-multi', async (root) => {
        const file = join(root, 'watched.txt');
        const directory = join(root, 'directory');
        Deno.writeTextFileSync(file, 'existing');
        Deno.mkdirSync(directory);

        const watcher = Deno.watchFs([file, directory]);
        const iterator = watcher[Symbol.asyncIterator]();
        await withWatcher(watcher, (attempt) => {
            const ready = join(directory, `watch-ready-${attempt}`);
            Deno.mkdirSync(ready);
            return ready;
        }, async () => {
            const created = join(directory, 'created.txt');
            Deno.writeTextFileSync(created, 'created');

            const createdEvents = await eventsThrough(watcher, 'created.txt');
            const createdEvent = createdEvents.find(event => event.paths.includes(created));
            ok(createdEvent, `watcher should report ${created}`);
            strictEqual(createdEvent.kind, 'create');

            Deno.removeSync(file);
            const removed = (await eventsThrough(watcher, 'watched.txt')).at(-1);
            strictEqual(removed?.kind, 'remove');
            strictEqual(removed?.paths[0], file);

            const returned = await iterator.return?.();
            strictEqual(returned?.done, true);
            const closed = await iterator.next();
            strictEqual(closed.done, true);
        });
    });
});

Deno.test({ name: 'deno fs upstream: watcher exposes next and close resolves a pending next', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-next-close', async (root) => {
        const watcher = Deno.watchFs(root);
        strictEqual(watcher[Symbol.asyncIterator](), watcher);

        const pending = [watcher.next(), watcher.next()];
        watcher.close();

        const results = await withTimeout(Promise.all(pending), 2000, 'concurrent next calls did not close');
        strictEqual(results.every(result => result.done), true);
        strictEqual((await watcher.next()).done, true);
        strictEqual((await watcher.return!()).done, true);
    });
});

Deno.test({ name: 'deno fs upstream: watchFs handles delayed events and terminal native errors', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-native-error', async (root) => {
        const fswatch = import.meta.use('fswatch');
        const nativeError = import.meta.use('error');
        type ErrorCallback = NonNullable<Parameters<typeof fswatch.watch>[3]>;
        const originalWatch = Object.getOwnPropertyDescriptor(fswatch, 'watch');
        ok(originalWatch?.configurable, 'the cached fswatch namespace must permit a scoped watch stub');

        const nativeWatchers: Array<{
            emit: Parameters<typeof fswatch.watch>[1];
            fail(error: CModuleError.Error): void;
            closeCalls: number;
        }> = [];
        const watchStub = (
            _path: string,
            emit: Parameters<typeof fswatch.watch>[1],
            _recursive?: boolean,
            errorCallback?: ErrorCallback,
        ): ReturnType<typeof fswatch.watch> => {
            if (!errorCallback) throw new Error('Deno.watchFs did not provide the native error callback');
            const nativeWatcher = {
                emit,
                closeCalls: 0,
                fail(error: CModuleError.Error) { errorCallback(error); },
                close() { nativeWatcher.closeCalls++; },
            };
            nativeWatchers.push(nativeWatcher);
            return nativeWatcher as ReturnType<typeof fswatch.watch>;
        };

        try {
            Object.defineProperty(fswatch, 'watch', { ...originalWatch, value: watchStub });

            const transient = join(root, 'transient.txt');
            const delayed = Deno.watchFs(root);
            try {
                Deno.writeTextFileSync(transient, 'transient');
                Deno.removeSync(transient);
                nativeWatchers[0]!.emit('transient.txt', 'rename');
                nativeWatchers[0]!.emit(transient, 'change');
                for (const event of [await nextEvent(delayed), await nextEvent(delayed)]) {
                    strictEqual(event.kind, 'remove');
                    strictEqual(event.paths[0], transient);
                }
            } finally {
                delayed.close();
            }

            async function verifyFailure(deliverWhilePending: boolean, suffix: string) {
                const roots = [join(root, `${suffix}-one`), join(root, `${suffix}-two`)];
                for (const path of roots) Deno.mkdirSync(path);
                const start = nativeWatchers.length;
                const watcher = Deno.watchFs(roots);
                const iterator = watcher[Symbol.asyncIterator]();
                const pair = nativeWatchers.slice(start);
                strictEqual(pair.length, 2);

                let errorResult: Promise<{ error: unknown } | { result: IteratorResult<Deno.FsEvent> }>;
                if (deliverWhilePending) {
                    errorResult = iterator.next().then(
                        result => ({ result }),
                        error => ({ error }),
                    );
                    pair[0]!.fail(nativeError.Error(nativeError.errno.ENOENT));
                } else {
                    pair[0]!.fail(nativeError.Error(nativeError.errno.ENOENT));
                    await sleep(0);
                    strictEqual(pair.every(nativeWatcher => nativeWatcher.closeCalls === 1), true);
                    errorResult = iterator.next().then(
                        result => ({ result }),
                        error => ({ error }),
                    );
                }

                const [first, second, third] = await withTimeout(Promise.all([
                    errorResult,
                    iterator.next(),
                    iterator.next(),
                ]), 2000, 'terminal watcher error did not settle iteration');
                ok('error' in first, 'the terminal error must reject exactly one next call');
                ok(first.error instanceof Deno.errors.NotFound);
                strictEqual(second.done, true);
                strictEqual(third.done, true);
                strictEqual(pair.every(nativeWatcher => nativeWatcher.closeCalls === 1), true);
            }

            await verifyFailure(true, 'pending');
            await verifyFailure(false, 'future');
        } finally {
            Object.defineProperty(fswatch, 'watch', originalWatch);
        }
    });
});

Deno.test('deno fs upstream: watchFs throws for missing paths', async () => {
    await withTempDir('deno-watchfs-missing', async (root) => {
        throws(() => Deno.watchFs(join(root, 'missing')), Deno.errors.NotFound);
    });
});

Deno.test({ name: 'deno fs upstream: watchFs is recursive by default', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-recursive', async (root) => {
        const nested = join(root, 'nested');
        Deno.mkdirSync(nested);
        await withWatcher(Deno.watchFs(root), (attempt) => {
            const ready = join(nested, `watch-ready-${attempt}`);
            Deno.mkdirSync(ready);
            return ready;
        }, async (watcher) => {
            Deno.writeTextFileSync(join(nested, 'deep.txt'), 'deep');

            const events = await eventsThrough(watcher, 'deep.txt');
            const event = events.find(event => event.paths.some(path => basename(path) === 'deep.txt'));
            ok(event, 'recursive watcher should report the nested file');
            ok(['any', 'rename', 'modify', 'create', 'remove', 'other'].includes(event.kind));
            ok(event.paths.every(path => typeof path === 'string' && path.length > 0));
        });
    });
});

Deno.test({ name: 'deno fs upstream: watchFs recursive false excludes nested file events', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-nonrecursive', async (root) => {
        const nested = join(root, 'nested');
        Deno.mkdirSync(nested);
        await withWatcher(Deno.watchFs(root, { recursive: false }), (attempt) => {
            const ready = join(root, `watch-ready-${attempt}`);
            Deno.mkdirSync(ready);
            return ready;
        }, async (watcher) => {
            Deno.writeTextFileSync(join(nested, 'hidden.txt'), 'hidden');
            Deno.writeTextFileSync(join(root, 'visible.txt'), 'visible');

            const seen = await eventsThrough(watcher, 'visible.txt');
            ok(seen.some(event => event.paths.some(path => basename(path) === 'visible.txt')));
            ok(seen.every(event => event.paths.every(path => basename(path) !== 'hidden.txt')));
        });
    });
});

Deno.test({ name: 'deno fs upstream: watchFs maps single-file replacement and symlink removal', ignore: Deno.build.os !== 'linux', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-replacement', async (root) => {
        const file = join(root, 'file.txt');
        const replacement = join(root, 'replacement.txt');
        Deno.writeTextFileSync(file, 'before');
        await withWatcher(Deno.watchFs(file), (attempt) => {
            Deno.writeTextFileSync(file, `ready-${attempt}`);
            return file;
        }, async (watcher) => {
            Deno.renameSync(file, replacement);
            Deno.writeTextFileSync(file, 'after');
            const event = await nextMatchingEvent(
                watcher,
                event => event.paths.includes(file) && (event.kind === 'remove' || event.kind === 'rename'),
            );
            ok(event.kind === 'remove' || event.kind === 'rename', `unexpected replacement event: ${event.kind}`);
            strictEqual(event.paths[0], file);
        });

        const target = join(root, 'target');
        const link = join(root, 'link');
        Deno.mkdirSync(target);
        await withWatcher(Deno.watchFs(root), (attempt) => {
            const ready = join(root, `watch-ready-${attempt}`);
            Deno.mkdirSync(ready);
            return ready;
        }, async (watcher) => {
            Deno.symlinkSync(target, link);
            const created = await nextMatchingEvent(
                watcher,
                event => event.paths.includes(link) && event.kind === 'create',
            );
            strictEqual(created.kind, 'create');
            strictEqual(created.paths[0], link);
            Deno.removeSync(link);
            const event = await nextMatchingEvent(
                watcher,
                event => event.paths.includes(link) && event.kind === 'remove',
            );
            strictEqual(event.kind, 'remove');
            strictEqual(event.paths[0], link);
        });
    });
});
