/**
 * Object-store lifetime and pipe-RPC failure modes, both driven against the
 * working tree (`src/inspector/**`) rather than the CDP code baked into cno.exe.
 *
 * These two files are what a long DevTools session leans on: the store holds real
 * JS references behind obj:N ids, and the pipe carries every inspect RPC while the
 * program runs. A leak in the first grows without bound; a dropped reply in the
 * second wedges DevTools with no error shown.
 */

import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { Serializer } from '../../src/inspector/main/remote-object';
import { Inspector } from '../../src/inspector/main/inspector';
import { installInspectorBridge } from '../../src/inspector/bridge';
import { MainEndpoint } from '../../src/inspector/transport/main-endpoint';
import { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';
import { PipeKind } from '../../src/inspector/shared/wire';
import type { InspectorContextRegistry } from '../../src/inspector/main/context-registry';

const engine = import.meta.use('engine');

Deno.test('serializer: many distinct groups do not accumulate once released', () => {
    const serializer = new Serializer();
    const ids: string[] = [];
    for (let i = 0; i < 500; i++) ids.push(serializer.add({ i }, `group-${i}`));
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 500, objectGroupCount: 500 });

    for (const id of ids) serializer.release(id);
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });
});

Deno.test('serializer: releaseGroup clears both the entries and the group', () => {
    const serializer = new Serializer();
    const a = serializer.add({ a: 1 }, 'backtrace');
    const b = serializer.add({ b: 2 }, 'backtrace');
    const retained = { c: 3 };
    const keep = serializer.add(retained, 'console');

    serializer.releaseGroup('backtrace');
    for (const id of [a, b]) {
        strictEqual(serializer.has(id), false, `${id} must be gone`);
        strictEqual(serializer.resolve(id), undefined, `${id} must not resolve`);
        strictEqual(serializer.groupOf(id), undefined, `${id} must have no group`);
    }
    // Releasing one group must not touch another.
    strictEqual(serializer.resolve(keep), retained, 'an unrelated group must survive');
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 1, objectGroupCount: 1 });

    // Releasing an unknown group is a no-op, not a throw: DevTools sends stale ids.
    serializer.releaseGroup('never-existed');
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 1, objectGroupCount: 1 });
});

Deno.test('serializer: releasing an unknown id is a no-op', () => {
    const serializer = new Serializer();
    const id = serializer.add({ a: 1 }, 'g');
    serializer.release('obj:99999');
    serializer.release(id);
    serializer.release(id);
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });
});

Deno.test('serializer: the store is bounded and eviction keeps groups consistent', () => {
    const serializer = new Serializer();
    // MAX_STORE_SIZE is memory-tier dependent (1000/3000/10000), so drive well past
    // the largest tier and assert the invariant rather than a specific cap.
    for (let i = 0; i < 12_000; i++) serializer.add({ i }, `g-${i % 8}`);

    const { objectCount } = serializer.memoryUsage();
    ok(objectCount <= 10_000, `store must stay bounded, got ${objectCount}`);
    // Eviction goes through release(), so an evicted id must never be left behind in
    // a group Set — otherwise the group map grows even though the store is capped.
    const groups = Reflect.get(serializer, 'groups') as Map<string, Set<string>>;
    let tracked = 0;
    for (const ids of groups.values()) {
        for (const id of ids) {
            ok(serializer.has(id), `group holds ${id} which is no longer in the store`);
            tracked++;
        }
    }
    strictEqual(tracked, objectCount, 'group membership must match the store exactly');
});

/** Minimal MessagePipe stand-in; records what was posted and lets a test inject. */
class FakePipe {
    posted: unknown[] = [];
    onmessage: ((data: unknown) => void) | undefined;
    onmessageerror: ((data: unknown) => void) | undefined;
    onclose: (() => void) | undefined;
    throwOnPost: Error | null = null;

    postMessage(data: unknown): void {
        if (this.throwOnPost) throw this.throwOnPost;
        this.posted.push(data);
    }
    ref(): void {}
    unref(): void {}
    get [Symbol.toStringTag](): 'MessagePipe' { return 'MessagePipe'; }
}

function workerChannel(): CModuleDebug.DebugChannelWorker {
    return { waitRecv: () => {}, recv: () => null, stop: () => {}, send: () => true } as unknown as CModuleDebug.DebugChannelWorker;
}

function mainChannel(): CModuleDebug.DebugChannelMain {
    return { notify: () => true, reply: () => true } as unknown as CModuleDebug.DebugChannelMain;
}

function fakeWorker(): {
    worker: CModuleWorker.Worker;
    stopCount: () => number;
    terminateCount: () => number;
} {
    let stops = 0;
    let terminations = 0;
    const pipe = new FakePipe();
    const value = {
        messagePipe: pipe,
        stop: () => { stops++; },
        terminate: () => { terminations++; },
    } as unknown as CModuleWorker.Worker;
    return {
        worker: value,
        stopCount: () => stops,
        terminateCount: () => terminations,
    };
}

Deno.test('inspector: completed entries release the debug worker loop hold', () => {
    const inspector = Object.create(Inspector.prototype) as Inspector;
    let unrefs = 0;
    Reflect.set(inspector, 'worker', {
        messagePipe: { unref: () => { unrefs++; } },
    });

    inspector.allowProcessExit();
    strictEqual(unrefs, 1, 'the debug pipe must not keep a completed program alive');
});

Deno.test('inspector: stopping rejects a new attach and lifecycle waiters', async () => {
    const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
    Reflect.set(inspector, 'state', 'stopping');

    await rejects(() => inspector.attach(), /already stopping/);
    await rejects(() => inspector.waitForConnection(), /Inspector is stopping/);
    await rejects(() => inspector.waitForDebugger(), /Inspector is stopping/);
});

Deno.test('inspector: shutdown revokes all context handles and releases custom and fallback stores', async () => {
    for (const active of [false, true]) {
        for (const forced of [false, true]) {
            const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
            const sandbox = new engine.Sandbox();
            const discovered = inspector.getExecutionContexts().filter(context => context.id !== 1);
            ok(discovered.length > 0);
            const released: string[] = [];
            const observations: Array<{ live: boolean; rejected: boolean }> = [];
            const custom = inspector.registerContext({
                name: 'custom', evaluate: () => undefined,
                remoteObject: value => ({ type: 'object', objectId: String(value) }),
                releaseObject(id) {
                    released.push(id);
                    let rejected = false;
                    try { inspector.registerContext({ name: 'reentrant', evaluate: () => undefined }); }
                    catch (error) { rejected = error instanceof Error && /stopping/.test(error.message); }
                    observations.push({ live: custom.matches({ contextId: custom.id }), rejected });
                    inspector.getExecutionContexts();
                    inspector.forceStop();
                    if (id === 'runtime') throw new Error('host cleanup failed');
                },
            });
            const fallback = inspector.registerContext({ name: 'fallback', evaluate: () => undefined });
            const object = fallback.remoteObject({ retained: true });
            custom.remoteObject('runtime', 'runtime');
            custom.console('log', 'console');
            strictEqual((Reflect.get(inspector, 'contextConsoleBacklog') as Map<number, unknown>).size, 1);
            if (active) Reflect.set(inspector, 'state', 'active');
            if (forced) inspector.forceStop();
            else await inspector.detach();
            deepStrictEqual(released, ['runtime', 'console']);
            deepStrictEqual(observations, [{ live: false, rejected: true }, { live: false, rejected: true }]);
            strictEqual(custom.matches({ contextId: custom.id }), false);
            strictEqual(fallback.matches({ contextId: fallback.id }), false);
            strictEqual(fallback.resolveObject(object.objectId!), undefined);
            throws(() => custom.remoteObject('new'));
            throws(() => fallback.remoteObject({}));
            strictEqual((Reflect.get(inspector, 'contextConsoleBacklog') as Map<number, unknown>).size, 0);
            deepStrictEqual((Reflect.get(inspector, 'contextRegistry') as InspectorContextRegistry).list(), []);
            strictEqual(typeof sandbox.global, 'object');
            await inspector.detach();
            inspector.forceStop();
            deepStrictEqual(released, ['runtime', 'console']);
        }
    }
});

Deno.test('inspector: context cleanup blocks registration and discovery until detach settles', async () => {
    for (const forced of [false, true]) {
        const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
        const cleanup = Promise.withResolvers<void>();
        inspector.registerContext({
            name: 'delayed', evaluate: () => undefined,
            remoteObject: () => ({ type: 'object', objectId: 'pending' }),
            releaseObject: () => cleanup.promise,
        }).remoteObject({});
        Reflect.set(inspector, 'state', 'active');
        if (forced) inspector.forceStop();
        const stopped = inspector.detach();
        let didStop = false;
        void stopped.then(() => { didStop = true; });
        const sandbox = new engine.Sandbox();
        await Promise.resolve();
        strictEqual(didStop, false);
        strictEqual(Reflect.get(inspector, 'state'), 'idle');
        throws(() => inspector.registerContext({ name: 'late', evaluate: () => undefined }), /stopping/);
        throws(() => inspector.registerDomain('Late', { ready: () => true }), /stopping/);
        await rejects(() => inspector.attach(), /stopping/);
        await rejects(() => inspector.waitForConnection(), /stopping/);
        await rejects(() => inspector.waitForDebugger(), /stopping/);
        deepStrictEqual(inspector.getExecutionContexts().map(context => context.id), [1]);
        cleanup.resolve();
        await stopped;
        const live = inspector.registerContext({ name: 'next', evaluate: () => undefined });
        ok(live.id > 1);
        ok(inspector.getExecutionContexts().length > 2);
        strictEqual(typeof sandbox.global, 'object');
        await inspector.detach();
    }
});

Deno.test('inspector: reopening retains registrations without reusing context or object identities', async () => {
    const bus = import.meta.use('evbus');
    const published = bus.get('cno.inspector', 'bridge');
    let mounted: Inspector | undefined;
    const bridge = installInspectorBridge({ entryFile: import.meta.url, onOpen: inspector => { mounted = inspector; } });
    const keepAlive = setInterval(() => {}, 1000);
    const context = bridge.registerContext({ name: 'page', evaluate: () => undefined });
    const released: string[] = [];
    let reopening: Promise<string> | undefined;
    let reentrantClose: Promise<void> | undefined;
    const custom = bridge.registerContext({
        name: 'custom', evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'same' }),
        releaseObject(id) {
            released.push(id);
            reentrantClose ??= bridge.close();
            reopening ??= bridge.open({ port: 0 });
        },
    });
    try {
        await bridge.open({ port: 0 });
        const previousId = context.id;
        const previousUniqueId = context.uniqueId;
        const previous = context.remoteObject({ value: 1 });
        const previousCustom = custom.remoteObject({ value: 1 });
        const raw = new Set<string>();
        const cleanup = Promise.withResolvers<void>();
        const delayed = bridge.registerContext({
            name: 'delayed', evaluate: () => undefined,
            remoteObject() { raw.add('same'); return { type: 'object', objectId: 'same' }; },
            releaseObject: () => cleanup.promise.then(() => { raw.clear(); }),
        });
        delayed.remoteObject({ value: 1 });
        const stopped = bridge.close();
        strictEqual(bridge.url(), undefined);
        strictEqual(context.matches({ contextId: previousId }), false);
        strictEqual(context.matches({ uniqueContextId: previousUniqueId }), false);
        strictEqual(context.resolveObject(previous.objectId!), undefined);
        throws(() => context.remoteObject({ value: 'closed' }));
        strictEqual(reentrantClose, stopped);
        let didStop = false;
        void stopped.then(() => { didStop = true; });
        await new Promise(resolve => setTimeout(resolve, 20));
        strictEqual(didStop, false);
        deepStrictEqual([...raw], ['same']);
        const oldInspector = mounted!;
        const lateReleased: string[] = [];
        const late = bridge.registerContext({
            name: 'late', evaluate: () => undefined,
            remoteObject: () => ({ type: 'object', objectId: 'late' }),
            releaseObject(id) { lateReleased.push(id); },
        });
        const lateDomain = bridge.registerDomain('Late', { ready: () => true });
        throws(() => late.remoteObject({}), /not active/);
        throws(() => late.id, /not active/);
        strictEqual(lateDomain.emit('ready'), false);
        deepStrictEqual((Reflect.get(oldInspector, 'contextRegistry') as InspectorContextRegistry).list(), []);
        strictEqual(oldInspector.getDomains().some(domain => domain.name === 'Late'), false);
        cleanup.resolve();
        await stopped;
        deepStrictEqual(released, ['same']);
        ok(reopening);
        ok((await reopening).startsWith('ws://'));
        strictEqual(bridge.isActive(), true);
        notStrictEqual(mounted, oldInspector);
        ok(late.id > 1);
        const lateObject = late.remoteObject({});
        ok(lateObject.objectId);
        strictEqual(mounted!.getDomains().some(domain => domain.name === 'Late'), true);
        const value = { value: 2 };
        const next = context.remoteObject(value);
        const nextCustom = custom.remoteObject(value);
        delayed.remoteObject(value);
        deepStrictEqual([...raw], ['same']);
        notStrictEqual(context.id, previousId);
        notStrictEqual(context.uniqueId, previousUniqueId);
        notStrictEqual(next.objectId, previous.objectId);
        notStrictEqual(nextCustom.objectId, previousCustom.objectId);
        strictEqual(context.matches({ contextId: previousId }), false);
        strictEqual(context.matches({ uniqueContextId: previousUniqueId }), false);
        strictEqual(context.resolveObject(previous.objectId!), undefined);
        strictEqual(context.resolveObject(next.objectId!), value);
        await bridge.close();
        deepStrictEqual(released, ['same', 'same']);
        deepStrictEqual(lateReleased, ['late']);
    } finally {
        await bridge.dispose();
        clearInterval(keepAlive);
        if (published === undefined) bus.delete('cno.inspector', 'bridge');
        else bus.set('cno.inspector', 'bridge', published);
    }
});

Deno.test('inspector: stale worker callbacks cannot stop or reap a newer session', () => {
    const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
    const oldSession = fakeWorker();
    const currentSession = fakeWorker();
    Reflect.set(inspector, 'generation', 2);
    Reflect.set(inspector, 'state', 'active');
    Reflect.set(inspector, 'worker', currentSession.worker);

    const handleClosed = Reflect.get(inspector, 'handleWorkerClosed') as (
        generation: number,
        worker: CModuleWorker.Worker,
    ) => void;
    handleClosed.call(inspector, 1, oldSession.worker);

    const beginStop = Reflect.get(inspector, 'beginStop') as (
        generation: number,
        worker: CModuleWorker.Worker,
        error: Error,
    ) => Promise<void> | null;
    void beginStop.call(inspector, 1, oldSession.worker, new Error('old worker failed'));

    strictEqual(Reflect.get(inspector, 'worker'), currentSession.worker);
    strictEqual(Reflect.get(inspector, 'state'), 'active');
    strictEqual(oldSession.stopCount(), 0);
    strictEqual(oldSession.terminateCount(), 0);
    strictEqual(currentSession.stopCount(), 0);
    strictEqual(currentSession.terminateCount(), 0);
});

Deno.test('inspector: disconnect makes a pending debugger wait fail immediately', async () => {
    const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
    Reflect.set(inspector, 'state', 'active');
    Reflect.set(inspector, 'connected', false);
    Reflect.set(inspector, 'runtimeReady', false);
    Reflect.set(inspector, 'everConnected', true);
    Reflect.set(inspector, 'disconnectError', new Error('DevTools client disconnected'));

    await rejects(() => inspector.waitForDebugger(), /DevTools client disconnected/);
});

for (const { name, operation, count, stop } of [
    {
        name: 'inspector: detach rejects every concurrent connection and debugger waiter', operation: 'detach', count: 3,
        stop: (inspector: Inspector) => inspector.detach(),
    },
    {
        name: 'inspector: forceStop rejects every concurrent connection and debugger waiter', operation: 'forceStop', count: 2,
        stop: (inspector: Inspector) => inspector.forceStop(),
    },
    {
        name: 'inspector: reset rejects pending waiters instead of reporting success', operation: 'reset', count: 1,
        stop: (inspector: Inspector) =>
            (Reflect.get(inspector, 'reset') as (generation: number, worker: CModuleWorker.Worker | null) => void)
                .call(inspector, 0, null),
    },
]) {
    Deno.test(name, async () => {
        const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
        const waiters = [
            ...Array.from({ length: count }, () => inspector.waitForConnection()),
            ...Array.from({ length: count }, () => inspector.waitForDebugger()),
        ].map(promise => promise.then(
            () => 'resolved',
            (error: unknown) => error instanceof Error ? error.message : String(error),
        ));
        const stopped = stop(inspector);
        if (operation === 'detach') await stopped;
        for (const result of await Promise.all(waiters)) {
            ok(result.includes('Inspector stopped'), `waiter must reject on ${operation}, got ${result}`);
        }
        strictEqual((Reflect.get(inspector, 'connectedWaiters') as Set<unknown>).size, 0);
        strictEqual((Reflect.get(inspector, 'runtimeReadyWaiters') as Set<unknown>).size, 0);
    });
}

Deno.test('inspector: a worker error tears down hooks before the worker is reaped', async () => {
    const inspector = new Inspector({ port: 0, entryFile: 'entry.ts' });
    const waiters = [inspector.waitForConnection(), inspector.waitForDebugger()].map(promise => promise.then(
        () => 'resolved',
        (error: unknown) => error instanceof Error ? error.message : String(error),
    ));
    let stopped = 0;
    let terminated = 0;
    let unrefs = 0;
    let teardowns = 0;
    const pipe: {
        onclose?: () => void;
        onmessage?: (data: unknown) => void;
        onmessageerror?: (error: unknown) => void;
        unref(): void;
    } = {
        unref: () => { unrefs++; },
    };
    const debugWorker = {
        messagePipe: pipe,
        stop: () => { stopped++; },
        terminate: () => { terminated++; },
    } as unknown as CModuleWorker.Worker;
    Reflect.set(inspector, 'worker', debugWorker);
    Reflect.set(inspector, 'hooks', { teardown: () => { teardowns++; } });

    void (Reflect.get(inspector, 'beginStop') as (
        generation: number,
        worker: CModuleWorker.Worker,
        error: Error,
    ) => Promise<void> | null).call(inspector, 0, debugWorker, new Error('debug worker failed'));

    strictEqual(stopped, 1, 'failure must request a non-blocking worker stop');
    strictEqual(terminated, 0, 'failure callback must not synchronously join the worker');
    strictEqual(unrefs, 1, 'the failed worker pipe must not hold the process open');
    strictEqual(teardowns, 1, 'hooks must be torn down before waiting for worker EOF');
    for (const result of await Promise.all(waiters)) {
        ok(result.includes('debug worker failed'), `waiter must receive the worker error, got ${result}`);
    }

    (Reflect.get(inspector, 'handleWorkerClosed') as (generation: number, worker: CModuleWorker.Worker) => void)
        .call(inspector, 0, debugWorker);
    strictEqual(terminated, 1, 'worker is joined only after its pipe closes');
    strictEqual(Reflect.get(inspector, 'worker'), null);
});

Deno.test('pipe-rpc: a pipe error rejects everything in flight', async () => {
    const pipe = new FakePipe();
    const client = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, workerChannel());

    // Attach the rejection handlers BEFORE faulting the pipe. failAllPending
    // rejects synchronously, and a promise with no handler at that instant is
    // reported as an unhandled rejection even though a later await would catch it.
    const first = client.call('evaluate', { expression: '1' });
    const second = client.call('getProperties', { objectId: 'obj:1' });
    const settled = Promise.all([
        first.then(() => 'resolved', (e: unknown) => String(e)),
        second.then(() => 'resolved', (e: unknown) => String(e)),
    ]);

    // Without this, a pipe fault leaves both promises pending forever and every CDP
    // command waiting on one hangs — DevTools shows a spinner and no error. This is
    // the same contract ChannelClient.setActive(false) already had.
    pipe.onmessageerror?.('EPIPE');

    const [a, b] = await settled;
    ok(a.includes('inspector pipe error'), `first must reject with the pipe error, got ${a}`);
    ok(b.includes('inspector pipe error'), `second must reject with the pipe error, got ${b}`);

    // Idempotent: a second fault on a drained map must not throw.
    pipe.onmessageerror?.('EPIPE again');
});

Deno.test('pipe-rpc: server forwards pipe lifecycle failures and close', () => {
    const pipe = new FakePipe();
    const errors: unknown[] = [];
    let closes = 0;
    new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, mainChannel(), {
        onMessageError: (error) => errors.push(error),
        onClose: () => { closes++; },
    });

    pipe.onmessageerror?.('EPIPE');
    pipe.onclose?.();
    strictEqual(errors.length, 1);
    strictEqual(errors[0], 'EPIPE');
    strictEqual(closes, 1);
});

Deno.test('pipe-rpc: a failed post does not leak the pending entry', async () => {
    const pipe = new FakePipe();
    const client = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, workerChannel());
    pipe.throwOnPost = new Error('pipe is closed');

    await rejects(() => client.call('evaluate', { expression: '1' }), /pipe is closed/);
    // The promise rejected, so the map entry must go with it; otherwise it is leaked
    // for the life of the worker and a later reply reusing the id resolves a dead one.
    strictEqual((Reflect.get(client, 'pipePending') as Map<number, unknown>).size, 0);
    client.dispose();
});

Deno.test('pipe-rpc: an unknown method still gets a reply', async () => {
    const pipe = new FakePipe();
    new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, mainChannel());

    // Silently dropping this would strand the caller's promise: it is keyed on the
    // id and nothing else will ever settle it.
    await pipe.onmessage?.({ kind: PipeKind.RpcReq, id: 7, method: 'notARealMethod', params: {} });
    const reply = pipe.posted.find((m) => Reflect.get(m as object, 'id') === 7) as Record<string, unknown>;
    ok(reply, 'an unknown method must still produce a reply for its id');
    strictEqual(reply.kind, PipeKind.RpcRes);
    ok(String(reply.error).includes('unknown rpc method'), `got ${String(reply.error)}`);
});

Deno.test('pipe-rpc: a request with no usable id is dropped, not answered', async () => {
    const pipe = new FakePipe();
    new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, mainChannel());

    // No id means no pending promise to strand, and replying would be malformed.
    await pipe.onmessage?.({ kind: PipeKind.RpcReq, method: 'evaluate', params: {} });
    await pipe.onmessage?.({ kind: PipeKind.RpcReq, id: 'not-a-number', method: 'evaluate' });
    strictEqual(pipe.posted.length, 0);
});

Deno.test('pipe-rpc: a handler throw becomes an error reply, not an unhandled rejection', async () => {
    const pipe = new FakePipe();
    const server = new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, mainChannel());
    server.registerMany({ evaluate: () => { throw new Error('handler exploded'); } });

    await pipe.onmessage?.({ kind: PipeKind.RpcReq, id: 3, method: 'evaluate', params: {} });
    const reply = pipe.posted.find((m) => Reflect.get(m as object, 'id') === 3) as Record<string, unknown>;
    ok(reply, 'a throwing handler must still answer');
    strictEqual(reply.error, 'handler exploded');
});

Deno.test('pipe-rpc: garbage messages are ignored without throwing', async () => {
    const pipe = new FakePipe();
    const server = new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, mainChannel());
    let handled = 0;
    server.registerMany({ evaluate: () => { handled++; return {}; } });

    // A hostile or buggy peer must not be able to crash the runtime from here.
    for (const junk of [null, undefined, 42, 'string', [], {}, { kind: 999 }, { kind: PipeKind.RpcReq }]) {
        await pipe.onmessage?.(junk);
    }
    strictEqual(handled, 0);
    strictEqual(pipe.posted.length, 0);
});

Deno.test('pipe-rpc: a reply for an unknown id is ignored', () => {
    const pipe = new FakePipe();
    const client = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, workerChannel());
    // A late or forged reply must not throw; there is simply nothing to settle.
    pipe.onmessage?.({ kind: PipeKind.RpcRes, id: 4242, result: {} });
    strictEqual((Reflect.get(client, 'pipePending') as Map<number, unknown>).size, 0);
    client.dispose();
});
