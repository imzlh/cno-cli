import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { registerProtocolHandlers } from '../../src/inspector/domains/protocol';
import { Evaluator } from '../../src/inspector/main/evaluator';
import { Hooks } from '../../src/inspector/main/hooks';
import { PauseController } from '../../src/inspector/main/pause-controller';
import { Serializer } from '../../src/inspector/main/remote-object';
import { createRpcHandlers } from '../../src/inspector/main/rpc-handlers';
import { RPC_TRANSPORT } from '../../src/inspector/shared/rpc-contract';
import type { PausedEvent } from '../../src/inspector/shared/cdp';
import type { MainEndpoint, RpcHandlerTable } from '../../src/inspector/transport/main-endpoint';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';
import { CDPDispatcher, CDPError, CdpErrorCode } from '../../src/inspector/worker/dispatcher';

const engine = import.meta.use('engine');
const debug = import.meta.use('debug');
const os = import.meta.use('os');

function mainHandlers(): { handlers: RpcHandlerTable; serializer: Serializer; hooks: Hooks } {
    const endpoint = {} as unknown as MainEndpoint;
    const serializer = new Serializer();
    const hooks = new Hooks(endpoint, serializer);
    const handlers = createRpcHandlers(
        serializer,
        new Evaluator(serializer),
        hooks,
        new PauseController(endpoint, serializer, () => false, () => ({ scriptId: '', url: '' })),
    );
    return { handlers, serializer, hooks };
}

Deno.test('cdp memory: replaced object stores and pause controllers reject previous identities', () => {
    const previous = mainHandlers();
    const staleObjectId = previous.serializer.add({ value: 'previous' });
    previous.serializer.clear();
    const current = mainHandlers();
    const replacement = { value: 'current' };
    const currentObjectId = current.serializer.add(replacement);
    notStrictEqual(currentObjectId, staleObjectId);
    throws(() => current.handlers.getProperties!({ objectId: staleObjectId }), CDPError);
    current.serializer.release(staleObjectId);
    strictEqual(current.serializer.resolve(currentObjectId), replacement);
    current.serializer.clear();

    const frameIds: string[] = [];
    const observations: Array<{ live: boolean; stale: boolean }> = [];
    const controllers: PauseController[] = [];
    const sandbox = new engine.Sandbox();
    for (let index = 0; index < 2; index++) {
        let controller: PauseController;
        const endpoint = {
            emit(_event: number, payload: PausedEvent) {
                const frame = payload.callFrames[0];
                if (!frame) return true;
                frameIds.push(frame.callFrameId);
                let live = false;
                let stale = false;
                try { live = controller.frame(frame.callFrameId).depth > 0; } catch {}
                if (index > 0) {
                    try { controller.frame(frameIds[0]); stale = true; } catch {}
                }
                observations.push({ live, stale });
                return true;
            },
            serviceWhilePaused: () => debug.STEP_NONE,
        } as unknown as MainEndpoint;
        controller = new PauseController(endpoint, new Serializer(), () => true,
            file => ({ scriptId: file, url: file }));
        controllers.push(controller);
        debug.start((...args) => controller.onBreak(...args));
        try {
            strictEqual(sandbox.call('(function probe() { debugger; return 42; })()', 'identity-frame.js'), 42);
        } finally {
            debug.stop();
        }
    }
    strictEqual(frameIds.length, 2);
    notStrictEqual(frameIds[0], frameIds[1]);
    deepStrictEqual(observations, [{ live: true, stale: false }, { live: true, stale: false }]);
    for (const controller of controllers) {
        for (const id of frameIds) throws(() => controller.frame(id), CDPError);
    }
});

Deno.test('cdp memory: counters and collection route to the inspected runtime', async () => {
    const dispatcher = new CDPDispatcher();
    const calls: string[] = [];
    const sample = { runtime: 'QuickJS', memory: { 'vm.used': 1234, 'os.rss': 5678 } };
    const rpc = {
        call: async (method: string) => {
            calls.push(method);
            return method === 'getMemoryUsage' ? sample : {};
        },
    } as unknown as WorkerEndpoint;
    registerProtocolHandlers(dispatcher, rpc);

    strictEqual(await dispatcher.dispatch('CNO.getMemoryUsage', {}), sample);
    deepStrictEqual(await dispatcher.dispatch('HeapProfiler.collectGarbage', {}), {});
    deepStrictEqual(calls, ['getMemoryUsage', 'collectGarbage']);
    strictEqual(RPC_TRANSPORT.getMemoryUsage, 'inspect');
    strictEqual(RPC_TRANSPORT.collectGarbage, 'inspect');
});

Deno.test('cdp memory: unsupported heap snapshots and tracking return an explicit error', async () => {
    const dispatcher = new CDPDispatcher();
    registerProtocolHandlers(dispatcher, { call: () => ({}) } as unknown as WorkerEndpoint);
    for (const method of ['takeHeapSnapshot', 'startTrackingHeapObjects', 'stopTrackingHeapObjects']) {
        await rejects(() => dispatcher.dispatch(`HeapProfiler.${method}`, {}), (error: unknown) =>
            error instanceof CDPError && error.code === CdpErrorCode.ServerError && /not supported by QuickJS/.test(error.message));
    }
});

Deno.test('cdp memory: collection really reclaims unreachable cycles', () => {
    const { handlers } = mainHandlers();
    const threshold = engine.gc.getThreshold();
    engine.gc.run();
    engine.gc.setThreshold(1_000_000_000);
    try {
        function discardCycle(): void {
            const cycle: { payload: Uint8Array; self?: unknown } = { payload: new Uint8Array(64 * 1024) };
            cycle.self = cycle;
        }
        const before = os.memoryUsage()['vm.used'];
        for (let i = 0; i < 64; i++) discardCycle();
        const allocated = os.memoryUsage()['vm.used'];
        ok(allocated - before > 3 * 1024 * 1024, 'the unreclaimed cycles must retain their payloads');
        deepStrictEqual(handlers.collectGarbage!({}), {});
        const collected = os.memoryUsage()['vm.used'];
        ok(allocated - collected > 3 * 1024 * 1024, 'CDP collection must release cycles in the main runtime');
    } finally {
        engine.gc.setThreshold(threshold);
        engine.gc.run();
    }
});

Deno.test('cdp memory: counters track returned properties and retained stream previews', () => {
    const { handlers, serializer, hooks } = mainHandlers();
    serializer.add({ retained: true }, 'memory-test');
    hooks.enableStreamingForRequest('live-fetch', 'fetch');
    hooks.enableStreamingForRequest('live-serve', 'serve');
    const bodySources = Reflect.get(hooks, 'bodySources') as Record<'fetch' | 'serve', {
        completed: Map<string, { data: Uint8Array; createdAt: number }>;
    }>;
    bodySources.fetch.completed.set('preview', { data: new Uint8Array(321), createdAt: Date.now() });
    bodySources.serve.completed.set('preview', { data: new Uint8Array(123), createdAt: Date.now() });
    const sample = handlers.getMemoryUsage!({}) as {
        runtime: string;
        scope: string;
        timestamp: number;
        memory: CModuleOS.MemoryUsage;
        referencedHandleCount: number;
        inspector: Record<string, number>;
    };
    strictEqual(sample.runtime, 'QuickJS');
    strictEqual(sample.scope, 'main');
    ok(sample.timestamp > 0);
    ok(sample.memory['vm.used'] > 0);
    ok(sample.memory['os.rss'] > 0);
    strictEqual(sample.referencedHandleCount, os.refHandleCount());
    strictEqual(sample.inspector.objectCount, 1);
    strictEqual(sample.inspector.objectGroupCount, 1);
    strictEqual(sample.inspector.completedFetchBodyCount, 1);
    strictEqual(sample.inspector.completedFetchBodyBytes, 321);
    strictEqual(sample.inspector.completedServeBodyCount, 1);
    strictEqual(sample.inspector.completedServeBodyBytes, 123);
    strictEqual(sample.inspector.completedFetchBodyBytes + sample.inspector.completedServeBodyBytes, 444);
    strictEqual(sample.inspector.liveFetchStreamCount, 1);
    strictEqual(sample.inspector.liveServeStreamCount, 1);

    serializer.releaseGroup('memory-test');
    hooks.teardown();
    const after = handlers.getMemoryUsage!({}) as { inspector: Record<string, number> };
    for (const [name, value] of Object.entries(after.inspector)) strictEqual(value, 0, `${name} must clear after teardown`);

    let metadataReads = 0;
    let getterCalls = 0;
    const properties = Object.create(null);
    for (let index = 0; index < 600; index++) {
        properties['data' + index] = Object.defineProperty({}, 'constructor', {
            get() { metadataReads++; return Object; },
        });
    }
    const getValue = () => { getterCalls++; return 3; };
    const setValue = (_value: unknown) => { getterCalls++; };
    Object.defineProperties(properties, {
        computed: { configurable: true, enumerable: true, get: getValue },
        assigned: { set: setValue },
        inert: { get: undefined, set: undefined },
    });
    const remote = serializer.serialize(properties, 'accessors');
    const request = { objectId: remote.objectId!, accessorPropertiesOnly: true };
    const selected = handlers.getProperties!(request) as ReturnType<Serializer['getProperties']>;
    deepStrictEqual(selected.result.map(property => property.name), ['computed', 'assigned', 'inert']);
    strictEqual(serializer.resolve(selected.result[0].get!.objectId!), getValue);
    strictEqual(serializer.resolve(selected.result[1].set!.objectId!), setValue);
    strictEqual(selected.result[0].set!.type, 'undefined');
    strictEqual(selected.result[1].get!.type, 'undefined');
    strictEqual(selected.result[2].get!.type, 'undefined');
    strictEqual(selected.result[2].set!.type, 'undefined');
    strictEqual(selected.internalProperties, undefined);
    strictEqual(metadataReads, 0);
    strictEqual(getterCalls, 0);
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 3, objectGroupCount: 1 });
    serializer.releaseGroup('accessors');
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });
    throws(() => handlers.getProperties!(request), (error: unknown) =>
        error instanceof CDPError && error.code === CdpErrorCode.ServerError
        && error.message === 'Could not find object with given id');

    const ordinary = serializer.serialize({ child: properties.data0, empty: undefined }, 'ordinary');
    const all = handlers.getProperties!({ objectId: ordinary.objectId!, ownProperties: true, accessorPropertiesOnly: false }) as ReturnType<Serializer['getProperties']>;
    deepStrictEqual(all.result.map(property => property.name), ['child', 'empty']);
    strictEqual(serializer.resolve(all.result[0].value!.objectId!), properties.data0);
    strictEqual(all.result[1].value!.type, 'undefined');
    strictEqual(serializer.resolve(all.internalProperties![0].value!.objectId!), Object.prototype);
    strictEqual(metadataReads, 0, 'property inspection must not invoke constructor getters');
    serializer.releaseGroup('ordinary');
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });

    const symbol = Symbol('shared');
    const ownSymbol = Symbol('shared');
    const root = Object.create(null);
    Object.defineProperties(root, {
        hidden: { get: getValue },
        inherited: { value: 7, enumerable: true },
        inert: { get: undefined, set: undefined },
    });
    root[symbol] = 'shadowed symbol';
    const prototype = Object.create(root);
    Object.defineProperty(prototype, 'hidden', { value: 'shadowed accessor' });
    const target = Object.create(prototype);
    Object.defineProperty(target, 'own', { value: 42, writable: false });
    target[symbol] = 'nearest symbol';
    target[ownSymbol] = 'other symbol';
    const inherited = serializer.serialize(target, 'inheritance');
    const inheritedProperties = handlers.getProperties!({ objectId: inherited.objectId! }) as ReturnType<Serializer['getProperties']>;
    const named = inheritedProperties.result.filter(property => !property.symbol);
    deepStrictEqual(named.map(property => [property.name, property.isOwn]), [
        ['own', true], ['hidden', false], ['inherited', false], ['inert', false],
    ]);
    strictEqual(named[0].writable, false);
    const symbols = inheritedProperties.result.filter(property => property.symbol);
    strictEqual(symbols.length, 2);
    deepStrictEqual(symbols.map(property => serializer.resolve(property.symbol!.objectId!)), [symbol, ownSymbol]);
    deepStrictEqual(symbols.map(property => property.value!.value), ['nearest symbol', 'other symbol']);
    strictEqual(serializer.resolve(inheritedProperties.internalProperties![0].value!.objectId!), prototype);
    const accessorProperties = handlers.getProperties!({ objectId: inherited.objectId!, accessorPropertiesOnly: true }) as ReturnType<Serializer['getProperties']>;
    deepStrictEqual(accessorProperties.result.map(property => property.name), ['inert']);
    strictEqual(accessorProperties.internalProperties, undefined);
    strictEqual(getterCalls, 0);
    serializer.releaseGroup('inheritance');
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });

    const manyAccessors = Object.create(null);
    for (let index = 0; index < 510; index++) {
        Object.defineProperty(manyAccessors, 'accessor' + index, { get: getValue });
    }
    const capped = serializer.serialize(manyAccessors, 'capped');
    const cappedResult = handlers.getProperties!({ objectId: capped.objectId!, accessorPropertiesOnly: true }) as ReturnType<Serializer['getProperties']>;
    strictEqual(cappedResult.result.length, 500);
    strictEqual(cappedResult.result[0].name, 'accessor0');
    strictEqual(cappedResult.result[499].name, 'accessor499');
    strictEqual(getterCalls, 0);
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 501, objectGroupCount: 1 });
    serializer.releaseGroup('capped');
    deepStrictEqual(serializer.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });

    const bounded = new Serializer();
    for (let index = 0; index < 9000; index++) bounded.add({ index }, 'filler');
    const symbolTarget = Object.create(null);
    for (let index = 0; index < 500; index++) {
        const key = Symbol('bounded-' + index);
        Object.defineProperty(symbolTarget, key, { get() { return index; }, set(_value) {} });
    }
    const symbolRoot = bounded.serialize(symbolTarget, 'bounded');
    const boundedProperties = bounded.getProperties(symbolRoot.objectId!, 'bounded', true);
    ok(boundedProperties.result.length > 0 && boundedProperties.result.length < 500);
    for (const property of boundedProperties.result) {
        ok(property.symbol?.objectId && bounded.has(property.symbol.objectId));
        ok(property.get?.objectId && bounded.has(property.get.objectId));
        ok(property.set?.objectId && bounded.has(property.set.objectId));
    }
    ok(bounded.has(symbolRoot.objectId!));
    bounded.releaseGroup('bounded');
    bounded.releaseGroup('filler');
    deepStrictEqual(bounded.memoryUsage(), { objectCount: 0, objectGroupCount: 0 });
});

Deno.test('cdp memory: heap total reports allocated memory instead of an unlimited heap limit', () => {
    const { handlers } = mainHandlers();
    const heap = handlers.getHeapUsage!({}) as { usedSize: number; totalSize: number };
    ok(heap.usedSize > 0);
    ok(heap.totalSize >= heap.usedSize);
    ok(Number.isFinite(heap.totalSize));
    const memory = os.memoryUsage();
    ok(Math.abs(heap.usedSize - memory['vm.used']) < 64 * 1024);
    ok(Math.abs(heap.totalSize - Math.max(memory.used, memory['vm.used'])) < 64 * 1024);
});
