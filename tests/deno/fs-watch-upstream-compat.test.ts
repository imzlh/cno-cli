import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { watch as watchNodeFs } from 'node:fs';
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
    readinessFile: string,
    run: (watcher: Deno.FsWatcher) => Promise<void>,
): Promise<void> {
    try {
        let ready = false;
        const readiness = nextMatchingEvent(
            watcher,
            event => event.paths.includes(readinessFile),
            3000,
            'watcher did not acknowledge a readiness event',
        ).then(() => { ready = true; });
        let attempt = 0;
        while (!ready) {
            Deno.writeTextFileSync(readinessFile, `ready-${attempt++}`);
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
    await nextMatchingEvent(watcher, event => {
        seen.push(event);
        return event.paths.some(path => basename(path) === name);
    }, 3000, 'watcher did not report ' + name);
    return seen;
}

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
        let timer: ReturnType<typeof setTimeout>;
        const quiet = new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), waitMs);
        });
        const result = await Promise.race([iterator.next(), quiet]).finally(() => clearTimeout(timer));
        if (!result) {
            await iterator.return?.();
            return events;
        }
        if (result.done) return events;
        events.push(result.value);
    }
    await iterator.return?.();
    throw new Error('watcher did not stay quiet within the bounded post-barrier drain');
}

Deno.test({ name: 'deno fs upstream: watchFs ignore filters contained paths', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs', async (root) => {
        const ignored = join(root, 'ignored');
        Deno.mkdirSync(ignored);
        await withWatcher(Deno.watchFs(root, { ignore: ignored }), join(root, 'watch-ready'), async (watcher) => {
            Deno.writeTextFileSync(join(ignored, 'hidden.txt'), 'hidden');
            const visible = join(root, 'visible.txt');
            Deno.writeTextFileSync(visible, 'visible');
            const barrier = join(root, 'watch-barrier.txt');
            Deno.writeTextFileSync(barrier, 'barrier');

            const throughBarrier = await eventsThrough(watcher, 'watch-barrier.txt');
            const seen = throughBarrier.concat(await drainAfterBarrier(watcher));
            ok(seen.some(event => event.paths.some(path => basename(path) === 'visible.txt')));
            ok(seen.every(event => event.paths.every(path => !isWithinPath(ignored, path))));
        });
    });
});

Deno.test({ name: 'deno fs upstream: watchFs reports create and remove kinds', timeout: 12000 }, async () => {
    await withTempDir('deno-watchfs-create-remove', async root => {
        const file = join(root, 'made.txt');
        await withWatcher(Deno.watchFs(root), join(root, 'watch-ready'), async watcher => {
            await Deno.writeTextFile(file, 'a');
            await nextMatchingEvent(watcher, event => event.kind === 'create' && event.paths.includes(file));
            await Deno.remove(file);
            await nextMatchingEvent(watcher, event => event.kind === 'remove' && event.paths.includes(file));
        });
    });
});

Deno.test({ name: 'deno fs: watchFs preserves queued Linux event kinds beside Node watchers', ignore: Deno.build.os !== 'linux', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-history', async root => {
        const transient = join(root, 'transient.txt');
        const recreated = join(root, 'recreated.txt');
        const original = join(root, 'original.txt');
        const renamed = join(root, 'renamed.txt');
        const barrier = join(root, 'history-barrier.txt');
        Deno.writeTextFileSync(recreated, 'before');
        Deno.writeTextFileSync(original, 'before');
        const nodeEvents: Array<{ kind: string; name: string | null }> = [];
        const nodeBarrier = Promise.withResolvers<void>();
        const legacy = watchNodeFs(root, (kind, filename) => {
            const name = filename === null ? null : filename.toString();
            nodeEvents.push({ kind, name });
            if (name === basename(barrier)) nodeBarrier.resolve();
        });
        legacy.once('error', nodeBarrier.reject);
        try {
            await withWatcher(Deno.watchFs(root, { recursive: false }), join(root, 'watch-ready'), async watcher => {
                Deno.writeTextFileSync(transient, 'transient');
                Deno.removeSync(transient);
                Deno.removeSync(recreated);
                Deno.writeTextFileSync(recreated, 'after');
                Deno.renameSync(original, renamed);
                Deno.writeTextFileSync(barrier, 'barrier');
                const [seen] = await Promise.all([
                    eventsThrough(watcher, basename(barrier)),
                    withTimeout(nodeBarrier.promise, 3000, 'Node watcher barrier'),
                ]);
                const expectations: Array<[string, Deno.FsEvent['kind'][]]> = [
                    [transient, ['create', 'modify', 'remove']],
                    [recreated, ['remove', 'create', 'modify']],
                    [original, ['rename']],
                    [renamed, ['rename']],
                ];
                for (const [path, expected] of expectations) {
                    const kinds = seen.filter(event => event.paths.includes(path)).map(event => event.kind);
                    let matched = 0;
                    for (const kind of kinds) {
                        if (kind === expected[matched]) matched++;
                    }
                    strictEqual(matched, expected.length, `${basename(path)} event order: ${kinds.join(',')}`);
                }
                ok(nodeEvents.every(event => event.kind === 'rename' || event.kind === 'change'));
                ok(nodeEvents.some(event => event.name === basename(transient) && event.kind === 'rename'));
                ok(nodeEvents.some(event => event.name === basename(transient) && event.kind === 'change'));
            });
        } finally {
            legacy.close();
        }
    });
});

Deno.test({ name: 'deno fs upstream: recursive watchFs replaces moved-out directory subscriptions', ignore: Deno.build.os !== 'linux', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-directory-history', async temporary => {
        const root = join(temporary, 'watched');
        const nested = join(root, 'nested');
        const moved = join(temporary, 'moved-out');
        Deno.mkdirSync(nested, { recursive: true });
        await withWatcher(Deno.watchFs(root), join(nested, 'watch-ready'), async watcher => {
            Deno.renameSync(nested, moved);
            Deno.mkdirSync(nested);
            Deno.writeTextFileSync(join(root, 'parent-barrier.txt'), 'barrier');
            await eventsThrough(watcher, 'parent-barrier.txt');

            const visible = join(nested, 'replacement-child.txt');
            Deno.writeTextFileSync(join(moved, 'detached-child.txt'), 'outside');
            Deno.writeTextFileSync(visible, 'inside');
            Deno.writeTextFileSync(join(nested, 'replacement-barrier.txt'), 'barrier');
            const seen = await eventsThrough(watcher, 'replacement-barrier.txt');
            ok(seen.some(event => event.paths.includes(visible) && event.kind === 'create'));
            ok(seen.every(event => event.paths.every(path => basename(path) !== 'detached-child.txt')));
        });
    });
});

Deno.test({ name: 'deno fs: nonrecursive watchFs detaches moved directory roots', ignore: Deno.build.os !== 'linux', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-moved-roots', async temporary => {
        const directory = join(temporary, 'watched');
        const surviving = join(temporary, 'surviving');
        const movedDirectory = join(temporary, 'moved-out');
        Deno.mkdirSync(directory);
        Deno.mkdirSync(surviving);
        const watcher = Deno.watchFs([directory, surviving], { recursive: false });
        await withWatcher(watcher, join(surviving, 'watch-ready'), async () => {
            Deno.renameSync(directory, movedDirectory);
            await nextMatchingEvent(watcher, event => event.paths.includes(directory)
                && (event.kind === 'remove' || event.kind === 'rename'));

            Deno.mkdirSync(directory);
            Deno.writeTextFileSync(join(movedDirectory, 'detached-child.txt'), 'outside');
            Deno.writeTextFileSync(join(directory, 'replacement-child.txt'), 'replacement');
            const sentinel = join(surviving, 'surviving-barrier.txt');
            Deno.writeTextFileSync(sentinel, 'barrier');
            const seen = (await eventsThrough(watcher, basename(sentinel))).concat(await drainAfterBarrier(watcher));
            ok(seen.some(event => event.kind === 'create' && event.paths.includes(sentinel)));
            deepStrictEqual(seen.filter(event => event.paths.some(path => isWithinPath(directory, path))), []);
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
        await withWatcher(watcher, join(directory, 'watch-ready'), async () => {
            const created = join(directory, 'created.txt');
            Deno.writeTextFileSync(created, 'created');

            const createdEvent = await nextMatchingEvent(
                watcher, event => event.paths.includes(created), 3000, 'directory watcher did not report creation',
            );
            strictEqual(createdEvent.kind, 'create');

            Deno.removeSync(file);
            const removed = await nextMatchingEvent(
                watcher, event => event.kind === 'remove' && event.paths.includes(file), 3000, 'file watcher did not report removal',
            );
            strictEqual(removed.kind, 'remove');
            strictEqual(removed.paths[0], file);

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
            path: string;
            emit: Parameters<typeof fswatch.watch>[1];
            fail(error: CModuleError.Error): void;
            closeCalls: number;
        }> = [];
        let failWatchPath: string | undefined;
        const watchStub = (
            path: string,
            emit: Parameters<typeof fswatch.watch>[1],
            _recursive?: boolean,
            errorCallback?: ErrorCallback,
            detailed?: boolean,
        ): ReturnType<typeof fswatch.watch> => {
            if (!errorCallback) throw new Error('Deno.watchFs did not provide the native error callback');
            strictEqual(detailed, true);
            if (path === failWatchPath) throw nativeError.Error(nativeError.errno.EACCES);
            const nativeWatcher = {
                path,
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
            const nested = join(root, 'nested');
            Deno.mkdirSync(nested);
            const delayed = Deno.watchFs(root);
            try {
                Deno.writeTextFileSync(transient, 'transient');
                Deno.removeSync(transient);
                nativeWatchers[0]!.emit('transient.txt', 'rename');
                nativeWatchers[0]!.emit(transient, 'change');
                nativeWatchers[1]!.emit(null, 'change');
                for (const event of [await nextEvent(delayed), await nextEvent(delayed)]) {
                    strictEqual(event.kind, 'remove');
                    strictEqual(event.paths[0], transient);
                }
                strictEqual((await nextEvent(delayed)).paths[0], nested);

                Deno.removeSync(nested);
                nativeWatchers[0]!.emit('nested', 'rename');
                strictEqual((await nextEvent(delayed)).kind, 'remove');
                strictEqual(nativeWatchers[1]!.closeCalls, 1);
                Deno.mkdirSync(nested);
                nativeWatchers[0]!.emit('nested', 'rename');
                strictEqual((await nextEvent(delayed)).kind, 'create');
                nativeWatchers[2]!.emit('child.txt', 'change');
                strictEqual((await nextEvent(delayed)).paths[0], join(nested, 'child.txt'));

                const {
                    CREATE: createDetail, REMOVE: removeDetail,
                    MOVE_FROM: moveFromDetail, MOVE_TO: moveToDetail,
                    MODIFY: modifyDetail, DIRECTORY: directoryDetail, SELF: selfDetail,
                } = fswatch;
                nativeWatchers[0]!.emit(basename(root), 'change', modifyDetail | selfDetail);
                const self = await nextEvent(delayed);
                strictEqual(self.kind, 'modify');
                strictEqual(self.paths[0], root);
                for (const [event, detail, kind] of [
                    ['rename', createDetail, 'create'],
                    ['change', modifyDetail, 'modify'],
                    ['rename', removeDetail, 'remove'],
                    ['rename', moveFromDetail, 'rename'],
                    ['rename', moveToDetail, 'rename'],
                ] as const) {
                    nativeWatchers[0]!.emit('transient.txt', event, detail);
                    const observed = await nextEvent(delayed);
                    strictEqual(observed.kind, kind);
                    strictEqual(observed.paths[0], transient);
                }

                Deno.removeSync(nested);
                Deno.mkdirSync(nested);
                nativeWatchers[0]!.emit('nested', 'rename', removeDetail | directoryDetail);
                strictEqual((await nextEvent(delayed)).kind, 'remove');
                strictEqual(nativeWatchers[2]!.closeCalls, 1);
                nativeWatchers[0]!.emit('nested', 'rename', createDetail | directoryDetail);
                strictEqual((await nextEvent(delayed)).kind, 'create');
                nativeWatchers[2]!.emit('detached-child.txt', 'change', modifyDetail);
                nativeWatchers[3]!.emit('replacement.txt', 'rename', createDetail);
                const replacement = await nextEvent(delayed);
                strictEqual(replacement.kind, 'create');
                strictEqual(replacement.paths[0], join(nested, 'replacement.txt'));
            } finally {
                delayed.close();
            }

            async function verifySelfRemoval(detail: number, suffix: string) {
                const directory = join(root, `${suffix}-directory`);
                const file = join(root, `${suffix}-file.txt`);
                const surviving = join(root, `${suffix}-surviving`);
                Deno.mkdirSync(directory);
                Deno.mkdirSync(surviving);
                Deno.writeTextFileSync(file, 'before');
                const start = nativeWatchers.length;
                const watcher = Deno.watchFs([directory, file, surviving], { recursive: false });
                const [directoryWatcher, fileWatcher, survivingWatcher] = nativeWatchers.slice(start);
                ok(directoryWatcher && fileWatcher && survivingWatcher);
                strictEqual(nativeWatchers.length, start + 3);
                try {
                    for (const childDetail of [fswatch.MOVE_FROM, fswatch.REMOVE]) {
                        directoryWatcher.emit('child.txt', 'rename', childDetail | fswatch.DIRECTORY);
                        const child = await nextEvent(watcher);
                        strictEqual(child.paths[0], join(directory, 'child.txt'));
                        strictEqual(directoryWatcher.closeCalls, 0);
                    }
                    directoryWatcher.emit(basename(directory), 'rename', detail | fswatch.SELF);
                    fileWatcher.emit(basename(file), 'rename', detail | fswatch.SELF);
                    for (const path of [directory, file]) {
                        const removed = await nextEvent(watcher);
                        strictEqual(removed.kind, detail === fswatch.MOVE_SELF ? 'rename' : 'remove');
                        deepStrictEqual(removed.paths, [path]);
                    }
                    strictEqual(directoryWatcher.closeCalls, 1);
                    strictEqual(fileWatcher.closeCalls, 0);
                    directoryWatcher.emit('detached-child.txt', 'change', fswatch.MODIFY);
                    fileWatcher.emit(null, 'change', fswatch.MODIFY | fswatch.SELF);
                    const fileChange = await nextEvent(watcher);
                    strictEqual(fileChange.kind, 'modify');
                    deepStrictEqual(fileChange.paths, [file]);
                    survivingWatcher.emit('sentinel.txt', 'rename', fswatch.CREATE);
                    const resumed = await nextEvent(watcher);
                    strictEqual(resumed.kind, 'create');
                    deepStrictEqual(resumed.paths, [join(surviving, 'sentinel.txt')]);
                    strictEqual(survivingWatcher.closeCalls, 0);
                } finally {
                    watcher.close();
                }
                ok(nativeWatchers.slice(start).every(nativeWatcher => nativeWatcher.closeCalls === 1));
            }

            await verifySelfRemoval(fswatch.MOVE_SELF, 'self-move');
            await verifySelfRemoval(fswatch.REMOVE, 'self-remove');

            async function verifyOverflow(deliverWhilePending: boolean, suffix: string) {
                const roots = [join(root, `${suffix}-one`), join(root, `${suffix}-two`)];
                const nested = join(roots[0]!, 'nested');
                const ignored = join(roots[0]!, 'ignored');
                const discovered = join(roots[0]!, 'discovered', 'deep');
                Deno.mkdirSync(nested, { recursive: true });
                Deno.mkdirSync(ignored);
                Deno.mkdirSync(roots[1]!);
                const start = nativeWatchers.length;
                const watcher = Deno.watchFs(roots, { ignore: ignored });
                const original = nativeWatchers.slice(start);
                const obsolete = original.find(nativeWatcher => nativeWatcher.path === nested);
                ok(obsolete);
                const active = (path: string) => {
                    const matches = nativeWatchers.slice(start).filter(nativeWatcher =>
                        nativeWatcher.path === path && nativeWatcher.closeCalls === 0);
                    strictEqual(matches.length, 1, `active subscriptions for ${path}`);
                    return matches[0]!;
                };
                try {
                    Deno.renameSync(nested, join(root, `${suffix}-moved`));
                    Deno.mkdirSync(nested);
                    Deno.mkdirSync(discovered, { recursive: true });
                    Deno.mkdirSync(join(ignored, 'hidden'));
                    const pending = deliverWhilePending ? watcher.next() : undefined;
                    const subsequent = deliverWhilePending ? watcher.next() : undefined;
                    for (const nativeWatcher of original) nativeWatcher.emit(null, 'change', fswatch.OVERFLOW);
                    const rescan = await withTimeout(pending ?? watcher.next(), 2000, 'watcher rescan notice');
                    deepStrictEqual(rescan, {
                        done: false, value: { kind: 'other', paths: [], flag: 'rescan' },
                    });
                    strictEqual(obsolete.closeCalls, 1);
                    for (const path of [...roots, nested, join(roots[0]!, 'discovered'), discovered]) active(path);
                    ok(nativeWatchers.slice(start).every(nativeWatcher => !isWithinPath(ignored, nativeWatcher.path)));
                    obsolete.emit('detached.txt', 'change', fswatch.MODIFY);
                    active(discovered).emit('resumed.txt', 'rename', fswatch.CREATE);
                    const resumed = await withTimeout(subsequent ?? watcher.next(), 2000, 'watcher event after rescan');
                    strictEqual(resumed.done, false);
                    strictEqual(resumed.value.kind, 'create');
                    deepStrictEqual(resumed.value.paths, [join(discovered, 'resumed.txt')]);
                    const priorRecovery = nativeWatchers.slice(start).filter(nativeWatcher => nativeWatcher.closeCalls === 0);
                    Deno.removeSync(roots[1]!);
                    const nextRescan = watcher.next();
                    for (const nativeWatcher of priorRecovery) nativeWatcher.emit(null, 'change', fswatch.OVERFLOW);
                    deepStrictEqual(await withTimeout(nextRescan, 2000, 'repeated watcher rescan'), {
                        done: false, value: { kind: 'other', paths: [], flag: 'rescan' },
                    });
                    ok(priorRecovery.every(nativeWatcher => nativeWatcher.closeCalls === 1));
                    ok(nativeWatchers.slice(start).every(nativeWatcher =>
                        nativeWatcher.path !== roots[1] || nativeWatcher.closeCalls === 1));
                    active(discovered).emit('after-repeat.txt', 'change', fswatch.MODIFY);
                    const afterRepeat = await nextEvent(watcher);
                    strictEqual(afterRepeat.kind, 'modify');
                    deepStrictEqual(afterRepeat.paths, [join(discovered, 'after-repeat.txt')]);
                } finally {
                    watcher.close();
                }
                ok(nativeWatchers.slice(start).every(nativeWatcher => nativeWatcher.closeCalls === 1));
            }

            await verifyOverflow(true, 'overflow-pending');
            await verifyOverflow(false, 'overflow-future');

            const closeRoot = join(root, 'overflow-close');
            Deno.mkdirSync(closeRoot);
            const closeStart = nativeWatchers.length;
            const closed = Deno.watchFs(closeRoot);
            nativeWatchers[closeStart]!.emit(null, 'change', fswatch.OVERFLOW);
            closed.close();
            await Promise.resolve();
            strictEqual((await closed.next()).done, true);
            strictEqual(nativeWatchers.length, closeStart + 1);
            strictEqual(nativeWatchers[closeStart]!.closeCalls, 1);

            const failureRoot = join(root, 'overflow-failure');
            Deno.mkdirSync(failureRoot);
            const failureStart = nativeWatchers.length;
            const incomplete = Deno.watchFs(failureRoot);
            const inaccessible = join(failureRoot, 'inaccessible');
            Deno.mkdirSync(inaccessible);
            failWatchPath = inaccessible;
            try {
                const failed = rejects(incomplete.next(), Deno.errors.PermissionDenied);
                nativeWatchers[failureStart]!.emit(null, 'change', fswatch.OVERFLOW);
                await withTimeout(failed, 2000, 'watcher recovery registration error');
                strictEqual((await incomplete.next()).done, true);
                ok(nativeWatchers.slice(failureStart).every(nativeWatcher => nativeWatcher.closeCalls === 1));
            } finally {
                failWatchPath = undefined;
                incomplete.close();
            }

            async function verifyFailure(deliverWhilePending: boolean, suffix: string) {
                const roots = [join(root, `${suffix}-one`), join(root, `${suffix}-two`)];
                for (const path of roots) Deno.mkdirSync(path);
                const start = nativeWatchers.length;
                const watcher = Deno.watchFs(roots);
                const iterator = watcher[Symbol.asyncIterator]();
                const pair = nativeWatchers.slice(start);
                strictEqual(pair.length, 2);

                const pending = deliverWhilePending ? iterator.next() : undefined;
                pair[0]!.fail(nativeError.Error(nativeError.errno.ENOENT));
                if (!pending) {
                    await sleep(0);
                    strictEqual(pair.every(nativeWatcher => nativeWatcher.closeCalls === 1), true);
                }
                const [, second, third] = await withTimeout(Promise.all([
                    rejects(pending ?? iterator.next(), Deno.errors.NotFound),
                    iterator.next(),
                    iterator.next(),
                ]), 2000, 'terminal watcher error did not settle iteration');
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
        await withWatcher(Deno.watchFs(root), join(nested, 'watch-ready'), async (watcher) => {
            Deno.writeTextFileSync(join(nested, 'deep.txt'), 'deep');

            const event = await nextMatchingEvent(watcher, event => event.paths.some(path => basename(path) === 'deep.txt'));
            ok(['any', 'rename', 'modify', 'create', 'remove', 'other'].includes(event.kind));
            ok(event.paths.every(path => typeof path === 'string' && path.length > 0));
        });
    });
});

Deno.test({ name: 'deno fs upstream: watchFs recursive false excludes nested file events', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-nonrecursive', async (root) => {
        const nested = join(root, 'nested');
        Deno.mkdirSync(nested);
        await withWatcher(Deno.watchFs(root, { recursive: false }), join(root, 'watch-ready'), async (watcher) => {
            Deno.writeTextFileSync(join(nested, 'hidden.txt'), 'hidden');
            Deno.writeTextFileSync(join(root, 'visible.txt'), 'visible');

            const seen = await eventsThrough(watcher, 'visible.txt');
            ok(seen.every(event => event.paths.every(path => basename(path) !== 'hidden.txt')));
        });
    });
});

Deno.test({ name: 'deno fs upstream: watchFs maps single-file replacement and symlink removal', ignore: Deno.build.os !== 'linux', timeout: 10000 }, async () => {
    await withTempDir('deno-watchfs-replacement', async (root) => {
        const file = join(root, 'file.txt');
        const replacement = join(root, 'replacement.txt');
        Deno.writeTextFileSync(file, 'before');
        await withWatcher(Deno.watchFs(file), file, async (watcher) => {
            Deno.renameSync(file, replacement);
            Deno.writeTextFileSync(file, 'after');
            const event = await nextMatchingEvent(
                watcher,
                event => event.paths.includes(file) && (event.kind === 'remove' || event.kind === 'rename'),
            );
            strictEqual(event.paths[0], file);
        });

        const target = join(root, 'target');
        const link = join(root, 'link');
        Deno.mkdirSync(target);
        await withWatcher(Deno.watchFs(root), join(root, 'watch-ready'), async (watcher) => {
            Deno.symlinkSync(target, link);
            const created = await nextMatchingEvent(
                watcher,
                event => event.paths.includes(link) && event.kind === 'create',
            );
            strictEqual(created.paths[0], link);
            Deno.removeSync(link);
            const event = await nextMatchingEvent(
                watcher,
                event => event.paths.includes(link) && event.kind === 'remove',
            );
            strictEqual(event.paths[0], link);
        });
    });
});
