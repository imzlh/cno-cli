import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { CDPError, CDPDispatcher } from '../../src/inspector/worker/dispatcher';
import { RuntimeDomain } from '../../src/inspector/domains/runtime';
import { InspectorContextRegistry } from '../../src/inspector/main/context-registry';
import { Hooks } from '../../src/inspector/main/hooks';
import { Serializer } from '../../src/inspector/main/remote-object';
import { Evaluator } from '../../src/inspector/main/evaluator';
import { PauseController } from '../../src/inspector/main/pause-controller';
import { createRpcHandlers } from '../../src/inspector/main/rpc-handlers';
import type { GetPropertiesResponse } from '../../src/inspector/shared/cdp';
import type { MainEndpoint } from '../../src/inspector/transport/main-endpoint';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';

const engine = import.meta.use('engine');
const debug = import.meta.use('debug');

function fakeRpc(calls: Array<{ method: string; params: unknown }>, paused = false): WorkerEndpoint {
    return {
        call: (method: string, params: unknown) => {
            calls.push({ method, params });
            return Promise.resolve({});
        },
        notify: () => {},
        isPaused: () => paused,
    } as unknown as WorkerEndpoint;
}

Deno.test('inspector context registry namespaces fallback and custom object ids', () => {
    const registry = new InspectorContextRegistry();
    const pageObject = { answer: 42 };
    const page = registry.register({
        name: 'page',
        origin: 'https://example.test',
        auxData: { isDefault: true, type: 'page' },
        evaluate: () => pageObject,
    });
    ok(registry.matches(page));
    ok(registry.matches(page, { contextId: page.id }));
    ok(registry.matches(page, { uniqueContextId: page.uniqueId }));
    strictEqual(registry.matches(page, { contextId: page.id + 1 }), false);
    strictEqual(registry.matches(page, { uniqueContextId: 'not-page' }), false);
    const isolated = registry.register({
        name: 'isolated',
        origin: '',
        auxData: {},
        evaluate: () => undefined,
    });
    strictEqual(registry.matches(isolated), false);
    isolated.dispose();
    strictEqual(registry.matches(isolated, { contextId: isolated.id }), false);

    const fallback = page.remoteObject!(pageObject, 'runtime');
    ok(fallback.objectId?.startsWith('cno.ctx.' + page.id + ':'));
    strictEqual(page.resolveObject!(fallback.objectId!), pageObject);
    const properties = page.getProperties!(fallback.objectId!);
    strictEqual(properties.result[0]?.name, 'answer');
    strictEqual(properties.result[0]?.value?.value, 42);

    const raw = { node: true };
    const rawKey = Symbol('custom');
    const custom = registry.register({
        name: 'custom',
        origin: '',
        auxData: {},
        evaluate: () => raw,
        remoteObject: () => ({ type: 'object', objectId: 'obj:1' }),
        resolveObject: (objectId) => objectId === 'obj:1' ? raw : objectId === 'symbol:1' ? rawKey : undefined,
        getProperties: () => ({ result: [{
            name: 'Symbol(custom)', symbol: { type: 'symbol', objectId: 'symbol:1' },
            value: { type: 'boolean', value: true },
        }] }),
    });
    const customObject = custom.remoteObject!(raw);
    strictEqual(customObject.objectId, 'cno.ctx.' + custom.id + ':obj:1');
    strictEqual(custom.resolveObject!(customObject.objectId!), raw);
    registry.trackObject(custom, customObject);
    strictEqual(registry.contextForObject(customObject.objectId!), custom);
    const customProperties = custom.getProperties!(customObject.objectId!);
    const symbol = customProperties.result[0].symbol;
    ok(symbol?.objectId);
    strictEqual(symbol.objectId, 'cno.ctx.' + custom.id + ':symbol:1');
    strictEqual(registry.contextForObject(symbol.objectId), custom);
    strictEqual(custom.resolveObject!(symbol.objectId), rawKey);
});

Deno.test('inspector native context properties retain prototypes, symbols and release ownership', async () => {
    const endpoint = { emit: () => true } as MainEndpoint;
    const serializer = new Serializer();
    const hooks = new Hooks(endpoint, serializer);
    const registry = new InspectorContextRegistry();
    const evaluator = new Evaluator(serializer, registry);
    const handlers = createRpcHandlers(serializer, evaluator, hooks,
        new PauseController(endpoint, serializer, () => false, () => ({ scriptId: '', url: '' })), registry);
    const sandbox = new engine.Sandbox();
    sandbox.call(`
        globalThis.getterCalls = 0;
        globalThis.sharedKey = Symbol('same');
        globalThis.otherKey = Symbol('same');
        globalThis.parent = Object.create(null);
        Object.defineProperties(parent, {
            inherited: { value: 21, enumerable: true },
            shadow: { get() { ++getterCalls; return 99; }, enumerable: true },
            computed: { get() { ++getterCalls; return 9; }, enumerable: true },
            inert: { get: undefined, set: undefined, enumerable: true },
        });
        parent[sharedKey] = 'parent-symbol';
        parent[otherKey] = 'other-symbol';
        globalThis.inspected = Object.create(parent);
        Object.defineProperty(inspected, 'shadow', { value: 7, enumerable: true });
        inspected.own = 42;
        inspected[sharedKey] = 'own-symbol';
    `, 'context-properties.js');
    registry.reconcile();
    const context = registry.contextForNativeContext(debug.getContextId(sandbox.global))!;
    ok(context);
    try {
        const root = await evaluator.evaluate({ contextId: context.id, expression: 'inspected', objectGroup: 'properties' });
        ok(root.result.objectId);
        const objectId = root.result.objectId;
        const own = await handlers.getProperties!({ objectId, ownProperties: true }) as GetPropertiesResponse;
        const all = await handlers.getProperties!({ objectId, ownProperties: false }) as GetPropertiesResponse;
        strictEqual(own.result.find(property => property.name === 'inherited'), undefined);
        strictEqual(all.result.find(property => property.name === 'inherited')?.value?.value, 21);
        strictEqual(all.result.find(property => property.name === 'inherited')?.isOwn, false);
        strictEqual(all.result.find(property => property.name === 'own')?.isOwn, true);
        strictEqual(all.result.filter(property => property.name === 'shadow').length, 1);
        strictEqual(all.result.find(property => property.name === 'shadow')?.value?.value, 7);
        const symbols = all.result.filter(property => property.symbol);
        strictEqual(symbols.length, 2);
        const shared = symbols.find(property => property.isOwn)!;
        ok(shared?.symbol?.objectId);
        strictEqual(shared.value?.value, 'own-symbol');
        strictEqual(symbols.find(property => !property.isOwn)?.value?.value, 'other-symbol');
        notStrictEqual(symbols[0].symbol!.objectId, symbols[1].symbol!.objectId);
        const prototype = own.internalProperties?.find(property => property.name === '[[Prototype]]')?.value;
        ok(prototype?.objectId);
        const childIds = [...symbols.map(property => property.symbol!.objectId!), prototype.objectId];
        for (const id of childIds) {
            ok(id.startsWith('cno.ctx.' + context.id + ':'));
            strictEqual(registry.contextForObject(id), context);
        }
        const called = await evaluator.callFunctionOn({
            objectId, returnByValue: true,
            functionDeclaration: "function(key, prototype) { return key === sharedKey && prototype === Object.getPrototypeOf(this) && this[key] === 'own-symbol'; }",
            arguments: [{ objectId: shared.symbol.objectId }, { objectId: prototype.objectId }],
        });
        strictEqual(called.exceptionDetails, undefined);
        strictEqual(called.result.value, true);
        const accessors = await handlers.getProperties!({ objectId, accessorPropertiesOnly: true }) as GetPropertiesResponse;
        deepStrictEqual(accessors.result.map(property => property.name), ['computed', 'inert']);
        strictEqual(accessors.result[0].get?.type, 'function');
        strictEqual(accessors.result[0].set?.type, 'undefined');
        strictEqual(accessors.result[1].get?.type, 'undefined');
        strictEqual(accessors.result[1].set?.type, 'undefined');
        strictEqual(accessors.internalProperties, undefined);
        strictEqual(sandbox.call('getterCalls'), 0);
        const parent = await handlers.getProperties!({ objectId: prototype.objectId, ownProperties: true }) as GetPropertiesResponse;
        strictEqual(parent.internalProperties?.length ?? 0, 0);
        const retained = await evaluator.evaluate({ contextId: context.id, expression: '({ retained: true })', objectGroup: 'retained' });
        ok(retained.result.objectId);
        registry.releaseObjectGroup('properties');
        for (const id of [objectId, ...childIds]) {
            strictEqual(registry.contextForObject(id), null);
            strictEqual(context.resolveObject!(id), undefined);
        }
        strictEqual(registry.contextForObject(retained.result.objectId), context);
        context.dispose();
        strictEqual(registry.contextForObject(retained.result.objectId), null);
        strictEqual(context.resolveObject!(retained.result.objectId), undefined);
    } finally {
        registry.disposeAll();
        hooks.teardown();
    }
});

Deno.test('inspector discovers a native Context before its first pause', () => {
    let paused: { callFrames: Array<{ executionContextId: number }> } | undefined;
    const endpoint = {
        emit: (_event: number, payload: { callFrames: Array<{ executionContextId: number }> }) => {
            paused = payload;
            return true;
        },
        serviceWhilePaused: () => 0,
    } as unknown as MainEndpoint;
    const registry = new InspectorContextRegistry();
    const serializer = new Serializer();
    const controller = new PauseController(endpoint, serializer, () => true,
        (_file, executionContextId) => ({ scriptId: 'context:' + executionContextId, url: 'context.js' }), registry);
    const sandbox = new engine.Sandbox();
    const nativeContextId = debug.getContextId(sandbox.global);
    debug.start((...args) => controller.onBreak(...args));
    try {
        strictEqual(sandbox.call('debugger; 42', 'first-context-pause.js'), 42);
        ok(paused);
        const context = registry.contextForNativeContext(nativeContextId);
        ok(context);
        strictEqual(paused.callFrames[0].executionContextId, context.id);
    } finally {
        debug.stop();
        registry.disposeAll();
    }
});

Deno.test('inspector queryObjects retains distinct non-Proxy descendants in its Context store', async () => {
    const endpoint = { emit: () => true } as MainEndpoint;
    const serializer = new Serializer();
    const hooks = new Hooks(endpoint, serializer);
    const registry = new InspectorContextRegistry();
    const evaluator = new Evaluator(serializer, registry);
    const handlers = createRpcHandlers(serializer, evaluator, hooks,
        new PauseController(endpoint, serializer, () => false, () => ({ scriptId: '', url: '' })), registry);
    const context = registry.register({ name: 'query-page', origin: '', auxData: {}, evaluate: () => undefined });
    const prototype = { kind: 'prototype' };
    const first = Object.create(prototype);
    const second = Object.create(prototype);
    const descendant = Object.create(second);
    let prototypeTraps = 0;
    const proxy = new Proxy(Object.create(prototype), {
        getPrototypeOf() { prototypeTraps++; return prototype; },
    });
    const unrelated = {};
    const prototypeRemote = registry.trackObject(context, context.remoteObject!(prototype, 'prototype'), 'prototype');
    const firstRemote = registry.trackObject(context, context.remoteObject!(first, 'objects'), 'objects');
    const secondRemote = registry.trackObject(context, context.remoteObject!(second, 'objects'), 'objects');
    registry.trackObject(context, context.remoteObject!(first, 'objects'), 'objects');
    registry.trackObject(context, context.remoteObject!(descendant, 'objects'), 'objects');
    registry.trackObject(context, context.remoteObject!(proxy, 'objects'), 'objects');
    registry.trackObject(context, context.remoteObject!(Object.create(proxy), 'objects'), 'objects');
    Object.defineProperty(descendant, 'constructor', { value: new Proxy(function QueryConstructor() {}, {
        getOwnPropertyDescriptor() { prototypeTraps++; throw new Error('query constructor trap'); },
    }) });
    registry.trackObject(context, context.remoteObject!(unrelated, 'objects'), 'objects');
    prototypeTraps = 0;
    const response = await handlers.queryObjects!({ prototypeObjectId: prototypeRemote.objectId!, objectGroup: 'objects' });
    const objects = context.resolveObject(response.objects.objectId!);
    ok(Array.isArray(objects));
    strictEqual(objects.length, 3);
    strictEqual(objects[0], first);
    strictEqual(objects[1], second);
    strictEqual(objects[2], descendant);
    strictEqual(prototypeTraps, 0);
    strictEqual(registry.contextForObject(firstRemote.objectId!), context);
    strictEqual(registry.contextForObject(secondRemote.objectId!), context);
    registry.releaseObjectGroup('objects');
    strictEqual(registry.contextForObject(firstRemote.objectId!), null);
    strictEqual(registry.contextForObject(secondRemote.objectId!), null);
    strictEqual(registry.contextForObject(response.objects.objectId!), null);
    strictEqual(registry.contextForObject(prototypeRemote.objectId!), context);
    context.dispose();
    const customRawPrototype = { custom: true };
    const custom = registry.register({
        name: 'query-custom', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: value => ({ type: 'object', objectId: value === customRawPrototype ? 'prototype' : 'result' }),
        resolveObject: objectId => objectId === 'prototype' ? customRawPrototype : objectId === 'result' ? [customRawPrototype] : undefined,
        queryObjects: objectId => {
            strictEqual(objectId, 'prototype');
            return { type: 'object', objectId: 'result' };
        },
        releaseObject: () => {},
    });
    const customPrototype = registry.trackObject(custom, custom.remoteObject!(customRawPrototype), 'custom');
    const customResponse = await handlers.queryObjects!({ prototypeObjectId: customPrototype.objectId!, objectGroup: 'custom' });
    strictEqual(customResponse.objects.objectId, 'cno.ctx.' + custom.id + ':result');
    strictEqual(registry.contextForObject(customResponse.objects.objectId), custom);
    custom.dispose();
    const sandbox = new engine.Sandbox();
    const nativeContextId = debug.getContextId(sandbox.global);
    registry.reconcile();
    const nativeContext = registry.contextForNativeContext(nativeContextId)!;
    const nativePrototype = sandbox.call('globalThis.queryPrototype = {}; queryPrototype');
    const nativeInstance = sandbox.call('Object.create(queryPrototype)');
    const nativePrototypeRemote = registry.trackObject(nativeContext, nativeContext.remoteObject!(nativePrototype, 'native'), 'native');
    registry.trackObject(nativeContext, nativeContext.remoteObject!(nativeInstance, 'native'), 'native');
    const nativeResponse = await handlers.queryObjects!({ prototypeObjectId: nativePrototypeRemote.objectId!, objectGroup: 'native' });
    const nativeObjects = nativeContext.resolveObject!(nativeResponse.objects.objectId!);
    strictEqual(sandbox.call<(value: unknown) => boolean>('value => value instanceof Array')(nativeObjects), true);
    ok(Array.isArray(nativeObjects));
    strictEqual(nativeObjects[0], nativeInstance);
    nativeContext.dispose();
    registry.disposeAll();
    hooks.teardown();
});

Deno.test('inspector queryObjects does not resurrect released asynchronous adapter results', async () => {
    const endpoint = { emit: () => true } as MainEndpoint;
    const serializer = new Serializer();
    const hooks = new Hooks(endpoint, serializer);
    const registry = new InspectorContextRegistry();
    const handlers = createRpcHandlers(serializer, new Evaluator(serializer, registry), hooks,
        new PauseController(endpoint, serializer, () => false, () => ({ scriptId: '', url: '' })), registry);
    const raw = new Map<string, object>([['prototype', {}], ['result', []]]);
    let pending = Promise.withResolvers<{ type: 'object'; objectId: string }>();
    const context = registry.register({
        name: 'async-query', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'prototype' }),
        resolveObject: objectId => raw.get(objectId),
        queryObjects: () => pending.promise,
        releaseObject: objectId => { raw.delete(objectId); },
    });
    const prototype = registry.trackObject(context, context.remoteObject!(raw.get('prototype'), 'prototype'), 'prototype');
    try {
        for (const phase of ['pending', 'published'] as const) {
            pending = Promise.withResolvers<{ type: 'object'; objectId: string }>();
            raw.set('result', []);
            const completion = handlers.queryObjects!({ prototypeObjectId: prototype.objectId!, objectGroup: 'results' });
            const rejected = rejects(Promise.resolve(completion));
            if (phase === 'pending') registry.releaseObjectGroup('results');
            pending.resolve({ type: 'object', objectId: 'result' });
            if (phase === 'published') {
                await Promise.resolve();
                await Promise.resolve();
                registry.releaseObjectGroup('results');
            }
            await rejected;
            strictEqual(raw.has('result'), false);
            strictEqual(registry.contextForObject('cno.ctx.' + context.id + ':result'), null);
            strictEqual(registry.contextForObject(prototype.objectId!), context);
        }
    } finally {
        registry.disposeAll();
        hooks.teardown();
    }
});

Deno.test('inspector context promotion preserves scripts and invalidates old context objects', () => {
    const hooks = new Hooks({ emit: () => true } as MainEndpoint, new Serializer());
    const registry = new InspectorContextRegistry(
        (id) => hooks.disposeContext(id),
        (previousId, id) => hooks.replaceContext(previousId, id),
    );
    const channel = debug.createDebugChannel();
    const workerChannel = debug.getDebugChannel(channel.handle);
    const sandbox = new engine.Sandbox();
    const nativeContextId = debug.getContextId(sandbox.global);
    const file = 'https://context.test/promoted.js';
    const source = 'globalThis.answer = 42;\n({ answer: globalThis.answer });';
    debug.start(() => 0);
    try {
        const value = sandbox.call<object>(source, file);
        registry.reconcile();
        const previous = registry.contextForNativeContext(nativeContextId)!;
        ok(previous);
        const original = hooks.drainScripts(registry).find((script) => script.sourcePath === file)!;
        ok(original);
        strictEqual(original.executionContextId, previous.id);
        strictEqual(hooks.contextScript(original.scriptId)?.source, source);
        const object = registry.trackObject(previous, previous.remoteObject!(value));
        ok(object.objectId);
        strictEqual(registry.contextForObject(object.objectId), previous);
        for (let index = 0; index < 256; index++) sandbox.call(String(index), 'https://context.test/cache-' + index + '.js');
        const cached = hooks.drainScripts(registry);
        strictEqual(cached.length, 256);
        strictEqual(hooks.contextScript(original.scriptId)?.source, undefined);

        const replacement = registry.register({
            name: 'promoted page',
            origin: 'https://context.test',
            auxData: {},
            nativeContextId,
            evaluate: (expression, sourceURL) => sandbox.call(expression, sourceURL),
        }, 'promoted-native-page');
        notStrictEqual(replacement.id, previous.id);
        notStrictEqual(replacement.uniqueId, previous.uniqueId);
        strictEqual(registry.isLive(previous), false);
        strictEqual(registry.contextForObject(object.objectId), null);
        strictEqual(replacement.resolveObject!(object.objectId), undefined);
        throws(() => registry.select({ contextId: previous.id }), CDPError);
        throws(() => registry.select({ uniqueContextId: previous.uniqueId }), CDPError);
        strictEqual(hooks.contextScript(original.scriptId), undefined);
        registry.reconcile();
        strictEqual(registry.contextForNativeContext(nativeContextId), replacement);
        const migrated = hooks.drainScripts(registry);
        strictEqual(migrated.length, cached.length + 1);
        const promoted = migrated.find((script) => script.sourcePath === file);
        ok(promoted);
        notStrictEqual(promoted.scriptId, original.scriptId);
        deepStrictEqual(promoted, { ...original, scriptId: promoted.scriptId, executionContextId: replacement.id });
        strictEqual(hooks.contextScript(promoted.scriptId)?.source, undefined);
        for (const [index, script] of cached.entries()) {
            const retained = migrated.find((item) => item.sourcePath === script.sourcePath);
            ok(retained);
            deepStrictEqual(retained, { ...script, scriptId: retained.scriptId, executionContextId: replacement.id });
            strictEqual(hooks.contextScript(retained.scriptId)?.source, String(index));
        }
        deepStrictEqual(hooks.drainScripts(registry), []);
        replacement.dispose();
        registry.reconcile();
        strictEqual(registry.contextForNativeContext(nativeContextId), null);
        strictEqual(hooks.contextScript(promoted.scriptId), undefined);
        deepStrictEqual(hooks.drainScripts(registry), []);
    } finally {
        debug.stop();
        channel.dc.stop();
        workerChannel.stop();
        hooks.teardown();
    }
});

Deno.test('inspector context disposal releases only its adapter objects despite cleanup reentry', () => {
    const registry = new InspectorContextRegistry(id => {
        if (id !== context.id) return;
        strictEqual(registry.contextForObject(first.objectId!), null);
        strictEqual(registry.contextForObject(second.objectId!), null);
        throw new Error('host cleanup failed');
    });
    const released: string[] = [];
    const context = registry.register({
        name: 'page', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: (value) => ({ type: 'object', objectId: String(value) }),
        releaseObject(id) {
            released.push(id);
            context.dispose();
            if (id === 'first') throw new Error('host object is already gone');
        },
    });
    const sibling = registry.register({
        name: 'sibling', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'first' }),
        releaseObject(id) { released.push('sibling:' + id); },
    });
    const first = registry.trackObject(context, context.remoteObject!('first'), 'shared');
    const second = registry.trackObject(context, context.remoteObject!('second'), 'shared');
    const retained = registry.trackObject(sibling, sibling.remoteObject!({}), 'shared');
    throws(() => context.dispose(), /host cleanup failed/);
    context.dispose();
    deepStrictEqual(released, ['first', 'second']);
    strictEqual(registry.contextForObject(first.objectId!), null);
    strictEqual(registry.contextForObject(second.objectId!), null);
    strictEqual(registry.contextForObject(retained.objectId!), sibling);
    sibling.dispose();
    deepStrictEqual(released, ['first', 'second', 'sibling:first']);
    const grouped = registry.register({
        name: 'grouped', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: (value) => ({ type: 'object', objectId: String(value) }),
        releaseObjectGroup(group) { released.push('group:' + group); },
    });
    registry.trackObject(grouped, grouped.remoteObject!('first'), 'one');
    registry.trackObject(grouped, grouped.remoteObject!('second'), 'one');
    registry.trackObject(grouped, grouped.remoteObject!('third'), 'two');
    grouped.dispose();
    deepStrictEqual(released.slice(-2), ['group:one', 'group:two']);
});

Deno.test('inspector release commands honor partial adapter cleanup capabilities and group isolation', async () => {
    const registry = new InspectorContextRegistry();
    const released: string[] = [];
    const observations: boolean[] = [];
    const individual = registry.register({
        name: 'individual', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: value => ({ type: 'object', objectId: String(value) }),
        releaseObject(id) {
            released.push('individual:' + id);
            observations.push(registry.releaseObject(first.objectId!));
            if (id === 'same') throw new Error('already released');
        },
    });
    const grouped = registry.register({
        name: 'grouped', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: value => ({ type: 'object', objectId: String(value) }),
        releaseObjectGroup(group) {
            released.push('grouped:' + group);
            observations.push(registry.releaseObject(siblingOther.objectId!));
            grouped.dispose();
        },
    });
    const first = registry.trackObject(individual, individual.remoteObject!('same'), 'backtrace');
    const second = registry.trackObject(individual, individual.remoteObject!('other'), 'backtrace');
    const retained = registry.trackObject(individual, individual.remoteObject!('retained'), 'runtime');
    const sibling = registry.trackObject(grouped, grouped.remoteObject!('same'), 'runtime');
    const siblingOther = registry.trackObject(grouped, grouped.remoteObject!('other'), 'runtime');
    registry.releaseObjectGroup('backtrace');
    deepStrictEqual(released, ['individual:same', 'individual:other']);
    strictEqual(registry.contextForObject(first.objectId!), null);
    strictEqual(registry.contextForObject(second.objectId!), null);
    strictEqual(registry.contextForObject(retained.objectId!), individual);
    strictEqual(registry.contextForObject(sibling.objectId!), grouped);
    strictEqual(registry.releaseObject(sibling.objectId!), true);
    deepStrictEqual(released, ['individual:same', 'individual:other']);
    strictEqual(registry.contextForObject(siblingOther.objectId!), grouped);
    strictEqual(registry.releaseObject(siblingOther.objectId!), true);
    deepStrictEqual(released, ['individual:same', 'individual:other', 'grouped:runtime']);
    strictEqual(registry.releaseObject(siblingOther.objectId!), false);
    strictEqual(registry.contextForObject(retained.objectId!), individual);
    individual.dispose();
    grouped.dispose();
    deepStrictEqual(released, ['individual:same', 'individual:other', 'grouped:runtime', 'individual:retained']);
    deepStrictEqual(observations, [false, false, false, false]);
    for (const grouped of [false, true]) {
        let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox();
        let added: ReturnType<InspectorContextRegistry['trackObject']> | undefined;
        let rejected = false;
        const live = registry.register({
            name: 'live', origin: '', auxData: {}, evaluate: () => undefined,
            remoteObject: value => ({ type: 'object', objectId: String(value) }),
            releaseObject: grouped ? undefined : id => { released.push('live:' + id); },
            releaseObjectGroup: grouped ? group => { released.push('live:' + group); } : undefined,
        });
        const dead = registry.register({
            name: 'dead', origin: '', auxData: {}, nativeContextId: debug.getContextId(sandbox.global),
            evaluate: () => undefined,
            remoteObject: () => ({ type: 'object', objectId: 'dead' }),
            releaseObject(id) {
                released.push('dead:' + id);
                try { added = registry.trackObject(live, live.remoteObject!('new', 'same-group'), 'same-group'); }
                catch (error) { rejected = error instanceof CDPError; }
            },
        });
        registry.trackObject(dead, dead.remoteObject!({}), 'same-group');
        registry.trackObject(live, live.remoteObject!('existing'), 'same-group');
        sandbox = null;
        engine.gc.run();
        registry.releaseObjectGroup('same-group');
        deepStrictEqual(released.slice(-2), ['dead:dead', grouped ? 'live:same-group' : 'live:existing']);
        strictEqual(added, undefined);
        strictEqual(rejected, true);
        registry.disposeAll();
        strictEqual(released.at(-1), grouped ? 'live:same-group' : 'live:existing');
    }
    for (const asynchronous of [false, true]) {
        for (const individual of [false, true]) {
            const pending = Promise.withResolvers<void>();
            const finished = Promise.withResolvers<void>();
            const raw = new Set<string>();
            const blocked: boolean[] = [];
            const context = registry.register({
                name: 'releasing', origin: '', auxData: {}, evaluate: () => undefined,
                remoteObject(value) {
                    const objectId = String(value);
                    raw.add(objectId);
                    return { type: 'object', objectId };
                },
                resolveObject: objectId => raw.has(objectId) ? objectId : undefined,
                releaseObjectGroup() {
                    try { registry.trackObject(context, context.remoteObject!('reentrant', 'owned'), 'owned'); blocked.push(false); }
                    catch (error) { blocked.push(error instanceof CDPError); }
                    registry.releaseObjectGroup('owned');
                    if (asynchronous) return pending.promise.then(() => { raw.clear(); finished.resolve(); });
                    raw.clear();
                },
            });
            const first = registry.trackObject(context, context.remoteObject!('first', 'owned'), 'owned');
            if (individual) registry.releaseObject(first.objectId!);
            else registry.releaseObjectGroup('owned');
            deepStrictEqual(blocked, [true]);
            strictEqual(registry.contextForObject(first.objectId!), null);
            if (asynchronous) {
                throws(() => context.remoteObject!('while-releasing', 'owned'), CDPError);
                pending.resolve();
                await finished.promise;
                await Promise.resolve();
            }
            deepStrictEqual([...raw], []);
            const next = registry.trackObject(context, context.remoteObject!('next', 'owned'), 'owned');
            strictEqual(registry.contextForObject(next.objectId!), context);
            strictEqual(context.resolveObject!(next.objectId!), 'next');
            registry.disposeAll();
        }
    }
});

Deno.test('inspector released object groups drain pending adapter operations before reuse', async () => {
    const registry = new InspectorContextRegistry();
    for (const individual of [false, true]) {
        let first = true;
        const raw = new Set<string>();
        const context = registry.register({
            name: 'self-release', origin: '', auxData: {}, evaluate: () => undefined,
            remoteObject(value) {
                const objectId = String(value);
                raw.add(objectId);
                if (first) { first = false; registry.releaseObjectGroup('owned'); }
                return { type: 'object', objectId };
            },
            resolveObject: objectId => raw.has(objectId) ? objectId : undefined,
            releaseObject: individual ? objectId => { raw.delete(objectId); } : undefined,
            releaseObjectGroup: individual ? undefined : () => { raw.clear(); },
        });
        throws(() => context.remoteObject!('first', 'owned'), CDPError);
        deepStrictEqual([...raw], []);
        const next = registry.trackObject(context, context.remoteObject!('next', 'owned'), 'owned');
        strictEqual(registry.contextForObject(next.objectId!), context);
        strictEqual(context.resolveObject!(next.objectId!), 'next');
        context.dispose();
    }
    for (const individual of [false, true]) {
        for (const asynchronous of [false, true]) {
            const raw = new Set<string>();
            const properties = Promise.withResolvers<{ result: [{ name: string; value: { type: 'object'; objectId: string } }] }>();
            const failure = Promise.withResolvers<{ result: [] }>();
            const released = Promise.withResolvers<void>();
            const completed = Promise.withResolvers<void>();
            let calls = 0;
            const context = registry.register({
                name: 'pending-properties', origin: '', auxData: {}, evaluate: () => undefined,
                remoteObject(value) {
                    const objectId = String(value);
                    raw.add(objectId);
                    return { type: 'object', objectId };
                },
                resolveObject: objectId => raw.has(objectId) ? objectId : undefined,
                getProperties() { return ++calls === 1 ? properties.promise : failure.promise; },
                releaseObject: individual ? objectId => { raw.delete(objectId); } : undefined,
                releaseObjectGroup: individual ? undefined : () => {
                    if (asynchronous) return released.promise.then(() => { raw.clear(); completed.resolve(); });
                    raw.clear();
                },
            });
            const root = registry.trackObject(context, context.remoteObject!('root', 'owned'), 'owned');
            const pendingProperties = Promise.resolve(context.getProperties!(root.objectId!, { objectGroup: 'owned' }));
            const rejectedProperties = Promise.resolve(context.getProperties!(root.objectId!, { objectGroup: 'owned' }));
            void pendingProperties.catch(() => {});
            void rejectedProperties.catch(() => {});
            registry.releaseObjectGroup('owned');
            strictEqual(registry.contextForObject(root.objectId!), null);
            if (asynchronous && !individual) {
                released.resolve();
                await completed.promise;
                await Promise.resolve();
            }
            throws(() => context.remoteObject!('premature', 'owned'), CDPError);
            raw.add('child');
            properties.resolve({ result: [{ name: 'child', value: { type: 'object', objectId: 'child' } }] });
            await rejects(pendingProperties, CDPError);
            throws(() => context.remoteObject!('still-pending', 'owned'), CDPError);
            failure.reject(new Error('host property read failed'));
            await rejects(rejectedProperties, /host property read failed/);
            await Promise.resolve();
            await Promise.resolve();
            deepStrictEqual([...raw], []);
            const next = registry.trackObject(context, context.remoteObject!('child', 'owned'), 'owned');
            strictEqual(registry.contextForObject(next.objectId!), context);
            strictEqual(context.resolveObject!(next.objectId!), 'child');
            if (individual) {
                const removing = Promise.withResolvers<void>();
                const originalRelease = context.releaseObject!;
                context.releaseObject = objectId => removing.promise.then(() => originalRelease(objectId));
                registry.releaseObject(next.objectId!);
                let drained = false;
                const cleanup = registry.waitForCleanup().then(() => { drained = true; });
                await Promise.resolve();
                strictEqual(drained, false);
                throws(() => context.remoteObject!('child', 'owned'), CDPError);
                removing.resolve();
                await cleanup;
                deepStrictEqual([...raw], []);
                const reused = registry.trackObject(context, context.remoteObject!('child', 'owned'), 'owned');
                strictEqual(registry.contextForObject(reused.objectId!), context);
            }
            context.dispose();
        }
    }
    const retained = new Set<string>();
    const failing = Promise.withResolvers<{ result: [] }>();
    const context = registry.register({
        name: 'failed-properties', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'root' }),
        getProperties: () => failing.promise,
        releaseObjectGroup: () => { retained.clear(); },
    });
    const root = registry.trackObject(context, context.remoteObject!({}, 'owned'), 'owned');
    const response = Promise.resolve(context.getProperties!(root.objectId!, { objectGroup: 'owned' }));
    void response.catch(() => {});
    registry.releaseObjectGroup('owned');
    retained.add('allocated-before-reject');
    failing.reject(new Error('failed'));
    await rejects(response, /failed/);
    await registry.waitForCleanup();
    deepStrictEqual([...retained], []);
    context.dispose();
});

Deno.test('inspector source, lexical and property callbacks cannot publish after context revocation', async () => {
    const endpoint = { emit: () => true } as MainEndpoint;
    const serializer = new Serializer();
    const hooks = new Hooks(endpoint, serializer);
    const registry = new InspectorContextRegistry(id => hooks.disposeContext(id));
    const evaluator = new Evaluator(serializer, registry);
    const pause = new PauseController(endpoint, serializer, () => false, () => ({ scriptId: '', url: '' }));
    const handlers = createRpcHandlers(serializer, evaluator, hooks, pause, registry);
    for (const asynchronous of [false, true]) {
        for (const operation of ['source', 'lexical', 'properties'] as const) {
            const source = Promise.withResolvers<string>();
            const lexical = Promise.withResolvers<string[]>();
            const properties = Promise.withResolvers<{ result: [] }>();
            const context = registry.register({
                name: operation, origin: '', auxData: {}, evaluate: () => undefined,
                remoteObject: () => ({ type: 'object', objectId: 'object' }),
                getScriptSource() {
                    if (asynchronous) return source.promise;
                    context.dispose();
                    return '42';
                },
                globalLexicalScopeNames() {
                    if (asynchronous) return lexical.promise;
                    context.dispose();
                    return ['answer'];
                },
                getProperties() {
                    if (asynchronous) return properties.promise;
                    context.dispose();
                    return { result: [] };
                },
            });
            const script = hooks.frameLocationFor('https://context.test/revoked.js', context.id);
            const object = registry.trackObject(context, context.remoteObject!({}));
            const request = () => operation === 'source'
                ? handlers.getScriptSource!({ scriptId: script.scriptId })
                : operation === 'lexical'
                    ? handlers.globalLexicalScopeNames!({ contextId: context.id })
                    : handlers.getProperties!({ objectId: object.objectId! });
            if (asynchronous) {
                const pending = request();
                context.dispose();
                source.resolve('42');
                lexical.resolve(['answer']);
                properties.resolve({ result: [] });
                await rejects(Promise.resolve(pending), CDPError);
            } else throws(request, CDPError);
        }
    }
    for (const asynchronous of [false, true]) {
        for (const grouped of [false, true]) {
            const released: string[] = [];
            const properties = {
                result: [{
                    name: 'late', value: { type: 'object' as const, objectId: 'late' },
                    get: { type: 'function' as const, objectId: 'getter' },
                    set: { type: 'function' as const, objectId: 'setter' },
                    symbol: { type: 'symbol' as const, objectId: 'symbol' },
                }],
                internalProperties: [{ name: '[[Prototype]]', value: { type: 'object' as const, objectId: 'late' } }],
            };
            const pending = Promise.withResolvers<typeof properties>();
            const context = registry.register({
                name: 'late-properties', origin: '', auxData: {}, evaluate: () => undefined,
                remoteObject: () => ({ type: 'object', objectId: 'root' }),
                releaseObject: grouped ? undefined : id => { released.push(id); },
                releaseObjectGroup: group => { released.push('group:' + group); },
                getProperties() {
                    if (asynchronous) return pending.promise;
                    context.dispose();
                    return properties;
                },
            });
            const object = registry.trackObject(context, context.remoteObject!({}), 'owned');
            const request = () => handlers.getProperties!({ objectId: object.objectId! });
            if (asynchronous) {
                const response = request();
                context.dispose();
                pending.resolve(properties);
                await rejects(Promise.resolve(response), CDPError);
            } else throws(request, CDPError);
            deepStrictEqual(released, grouped ? ['group:owned', 'group:owned'] : ['root', 'symbol', 'late', 'getter', 'setter']);
        }
    }
    const released: string[] = [];
    const pending = Promise.withResolvers<{ result: [{ name: string; value: { type: 'object'; objectId: string } }] }>();
    const context = registry.register({
        name: 'settling-properties', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'root' }),
        releaseObject(id) { released.push(id); },
        getProperties: () => pending.promise,
    });
    const object = registry.trackObject(context, context.remoteObject!({}));
    const response = handlers.getProperties!({ objectId: object.objectId! });
    pending.resolve({ result: [{ name: 'child', value: { type: 'object', objectId: 'child' } }] });
    await Promise.resolve();
    await Promise.resolve();
    context.dispose();
    await rejects(Promise.resolve(response), CDPError);
    deepStrictEqual(released, ['root', 'child']);
    const settling = Promise.withResolvers<{ result: [{ name: string; value: { type: 'object'; objectId: string } }] }>();
    const grouped = registry.register({
        name: 'settling-group', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'group-root' }),
        getProperties: () => settling.promise,
        releaseObject(id) { released.push(id); },
    });
    const groupObject = registry.trackObject(grouped, grouped.remoteObject!({}), 'settling');
    const groupResponse = handlers.getProperties!({ objectId: groupObject.objectId! });
    settling.resolve({ result: [{ name: 'child', value: { type: 'object', objectId: 'group-child' } }] });
    await Promise.resolve();
    await Promise.resolve();
    registry.releaseObjectGroup('settling');
    await rejects(Promise.resolve(groupResponse), CDPError);
    deepStrictEqual(released.slice(-2), ['group-root', 'group-child']);
    const late = Promise.withResolvers<{ result: [{ name: string; value: { type: 'object'; objectId: string } }] }>();
    const owner = registry.register({
        name: 'released-root', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'released-root' }),
        getProperties: () => late.promise,
        releaseObject(id) { released.push(id); },
    });
    const parent = registry.trackObject(owner, owner.remoteObject!({}, 'late'), 'late');
    const orphan = handlers.getProperties!({ objectId: parent.objectId! });
    registry.releaseObject(parent.objectId!);
    late.resolve({ result: [{ name: 'child', value: { type: 'object', objectId: 'unpublished-child' } }] });
    await rejects(Promise.resolve(orphan), CDPError);
    deepStrictEqual(released.slice(-2), ['released-root', 'unpublished-child']);
    strictEqual(registry.contextForObject('cno.ctx.' + owner.id + ':unpublished-child'), null);
    const between = Promise.withResolvers<{ result: [{ name: string; value: { type: 'object'; objectId: string } }] }>();
    const handoff = registry.register({
        name: 'released-handoff', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'handoff-root' }),
        getProperties: () => between.promise,
        releaseObject(id) { released.push(id); },
    });
    const handoffObject = registry.trackObject(handoff, handoff.remoteObject!({}, 'handoff'), 'handoff');
    const handoffResponse = handlers.getProperties!({ objectId: handoffObject.objectId! });
    between.resolve({ result: [{ name: 'child', value: { type: 'object', objectId: 'handoff-child' } }] });
    await Promise.resolve();
    await Promise.resolve();
    registry.releaseObject(handoffObject.objectId!);
    await rejects(Promise.resolve(handoffResponse), CDPError);
    deepStrictEqual(released.slice(-2), ['handoff-root', 'handoff-child']);
    strictEqual(registry.contextForObject('cno.ctx.' + handoff.id + ':handoff-child'), null);
    hooks.teardown();
});

Deno.test('inspector rejects completions when native contexts are destroyed before reconciliation', async () => {
    const registry = new InspectorContextRegistry();
    const evaluator = new Evaluator(new Serializer(), registry);
    for (const asynchronous of [false, true]) {
        let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox();
        const nativeContextId = debug.getContextId(sandbox.global);
        const pending = Promise.withResolvers<number>();
        const released: string[] = [];
        const context = registry.register({
            name: 'native-lifetime', origin: '', auxData: {}, nativeContextId,
            evaluate() {
                if (asynchronous) return pending.promise;
                sandbox = null;
                engine.gc.run();
                return 42;
            },
            remoteObject: () => ({ type: 'object', objectId: 'retained' }),
            releaseObject(id) { released.push(id); },
        });
        const object = registry.trackObject(context, context.remoteObject!({}));
        const response = asynchronous
            ? evaluator.evaluate({ contextId: context.id, expression: '42', returnByValue: true, awaitPromise: true })
            : evaluator.evaluateSync({ contextId: context.id, expression: '42', returnByValue: true });
        if (asynchronous) {
            sandbox = null;
            engine.gc.run();
            pending.resolve(42);
        }
        strictEqual(debug.getContextIds().includes(nativeContextId), false);
        strictEqual(registry.isLive(context), false);
        ok((await response).exceptionDetails);
        registry.reconcile();
        strictEqual(registry.contextForObject(object.objectId!), null);
        deepStrictEqual(released, ['retained']);
    }
    let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox();
    const nativeContextId = debug.getContextId(sandbox.global);
    let calls = 0;
    const released: string[] = [];
    const context = registry.register({
        name: 'destroyed-native', origin: '', auxData: {}, nativeContextId,
        evaluate() { calls++; return 42; },
        callFunctionOn() { calls++; return 42; },
        awaitPromise() { calls++; return Promise.resolve(42); },
        remoteObject: () => ({ type: 'object', objectId: 'retained' }),
        releaseObject(id) { released.push(id); },
    });
    const object = registry.trackObject(context, context.remoteObject!({}));
    sandbox = null;
    engine.gc.run();
    throws(() => evaluator.evaluateSync({ contextId: context.id, expression: '42' }), CDPError);
    ok((await evaluator.callFunctionOn({ objectId: object.objectId!, functionDeclaration: 'function() {}' })).exceptionDetails);
    ok((await evaluator.awaitPromise({ promiseObjectId: object.objectId! })).exceptionDetails);
    strictEqual(calls, 0);
    deepStrictEqual(released, ['retained']);
    for (const paused of [false, true]) {
        let target: CModuleEngine.Sandbox | null = new engine.Sandbox();
        const targetId = debug.getContextId(target.global);
        let calls = 0;
        target.global.revoke = () => { target = null; engine.gc.run(); };
        target.global.probe = () => { calls++; };
        registry.reconcile();
        const record = registry.contextForNativeContext(targetId)!;
        ok(record);
        const options = {
            contextId: record.id, functionDeclaration: '(revoke(), function() { probe(); return 42; })', returnByValue: true,
        };
        const response = paused ? evaluator.callFunctionOnSync(options) : await evaluator.callFunctionOn(options);
        strictEqual(debug.getContextIds().includes(targetId), false);
        ok(response.exceptionDetails);
        strictEqual(calls, 0, 'a revoked declaration must not invoke its returned function');
        registry.reconcile();
    }
});

Deno.test('inspector invalidates cached source when a native script batch overflows', () => {
    const hooks = new Hooks({ emit: () => true } as MainEndpoint, new Serializer());
    const registry = new InspectorContextRegistry((id) => hooks.disposeContext(id));
    const channel = debug.createDebugChannel();
    const workerChannel = debug.getDebugChannel(channel.handle);
    const sandbox = new engine.Sandbox();
    const file = 'https://context.test/overflow.js';
    debug.start(() => 0);
    try {
        sandbox.call('1', file);
        registry.reconcile();
        const original = hooks.drainScripts(registry).find(script => script.sourcePath === file)!;
        ok(original);
        strictEqual(hooks.contextScript(original.scriptId)?.source, '1');
        sandbox.call('2', file);
        for (let index = 0; index < 256; index++) sandbox.call(String(index), 'https://context.test/overflow-' + index + '.js');
        hooks.drainScripts(registry);
        strictEqual(hooks.contextScript(original.scriptId)?.source, undefined);
        sandbox.call('42', file);
        hooks.drainScripts(registry);
        strictEqual(hooks.contextScript(original.scriptId)?.source, '42');
        sandbox.call('1;/*' + 'x'.repeat(8 * 1024 * 1024) + '*/', file);
        hooks.drainScripts(registry);
        strictEqual(hooks.contextScript(original.scriptId)?.source, undefined);
    } finally {
        debug.stop();
        channel.dc.stop();
        workerChannel.stop();
        hooks.teardown();
    }
});

Deno.test('Runtime routes selectors and emits context lifecycle events', async () => {
    const dispatcher = new CDPDispatcher();
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const calls: Array<{ method: string; params: unknown }> = [];
    const runtime = new RuntimeDomain(
        dispatcher,
        (method, params) => events.push({ method, params: params as Record<string, unknown> }),
        fakeRpc(calls, true),
    );
    const snapshot = {
        contextRevision: 2,
        contexts: [
            { id: 1, uniqueId: '1', origin: '', name: 'cno', auxData: { isDefault: false } },
            { id: 2, uniqueId: 'page-1', origin: 'https://example.test', name: 'page', auxData: { type: 'page', isDefault: true } },
        ],
    };
    strictEqual(runtime.setHostState(snapshot), true);

    await dispatcher.dispatch('Runtime.enable', {});
    deepStrictEqual(
        events.filter((event) => event.method === 'Runtime.executionContextCreated')
            .map((event) => event.params.context),
        snapshot.contexts,
    );
    strictEqual(runtime.setHostState({ contextRevision: 1, contexts: [] }), false);
    strictEqual(events.length, 2);
    await dispatcher.dispatch('Runtime.evaluate', { expression: 'this' });
    const paused = calls.at(-1)?.params as Record<string, unknown>;
    strictEqual(paused.paused, true);
    strictEqual('callFrameId' in paused, false);
    strictEqual(paused.contextId, 2);
    await dispatcher.dispatch('Runtime.evaluate', { contextId: 1, expression: 'this' });
    strictEqual((calls.at(-1)?.params as { contextId: number }).contextId, 1);
    await dispatcher.dispatch('Runtime.evaluate', { uniqueContextId: 'page-1', expression: '1' });
    strictEqual((calls.at(-1)?.params as { contextId?: number }).contextId, undefined);
    strictEqual((calls.at(-1)?.params as { uniqueContextId: string }).uniqueContextId, 'page-1');

    await dispatcher.dispatch('Runtime.callFunctionOn', { objectId: 'obj:1', functionDeclaration: 'function () {}' });
    strictEqual((calls.at(-1)?.params as { contextId?: number }).contextId, undefined);
    await dispatcher.dispatch('Runtime.globalLexicalScopeNames', { executionContextId: 1 });
    strictEqual((calls.at(-1)?.params as { contextId: number }).contextId, 1);
    await rejects(dispatcher.dispatch('Runtime.evaluate', { contextId: 99, expression: '1' }), CDPError);
    await rejects(dispatcher.dispatch('Runtime.compileScript', { contextId: 1, executionContextId: 2, expression: '1' }), CDPError);

    runtime.setHostState({
        target: null,
        domains: [],
        contextRevision: 3,
        contexts: [{ id: 1, uniqueId: '1', origin: '', name: 'cno', auxData: { isDefault: true } }],
    });
    ok(events.some((event) => event.method === 'Runtime.executionContextDestroyed'
        && event.params.executionContextId === 2));
    strictEqual(runtime.setHostState(snapshot), false);
    await rejects(dispatcher.dispatch('Runtime.evaluate', { uniqueContextId: 'page-1', expression: '1' }), CDPError);
});

Deno.test('Runtime bindings preserve selectors and transactional session subscriptions', async () => {
    const dispatcher = new CDPDispatcher();
    const calls: Array<{ method: string; params: unknown }> = [];
    const bindings: Array<{ name: string; payload: string; executionContextId: number }> = [];
    let operation: () => Promise<unknown> = () => Promise.resolve({});
    const rpc = {
        call(method: string, params: unknown) {
            calls.push({ method, params });
            return operation();
        },
        notify() {},
        isPaused: () => false,
    } as unknown as WorkerEndpoint;
    const runtime = new RuntimeDomain(dispatcher, (method, params) => {
        if (method === 'Runtime.bindingCalled') bindings.push(params as typeof bindings[number]);
    }, rpc);
    runtime.setHostState({
        contexts: [
            { id: 1, uniqueId: '1', origin: '', name: 'cno', auxData: { isDefault: false } },
            { id: 2, uniqueId: 'page-1', origin: '', name: 'page', auxData: { isDefault: true } },
        ],
    });
    for (const params of [
        { name: 'emit' },
        { name: 'emit', executionContextId: 2 },
        { name: 'emit', executionContextName: 'future-page' },
        { name: 'emit', executionContextName: '' },
    ]) {
        await dispatcher.dispatch('Runtime.addBinding', params);
        deepStrictEqual(calls.at(-1), { method: 'addBinding', params });
    }
    const validCalls = calls.length;
    for (const params of [
        { name: 'emit', executionContextId: 2, executionContextName: 'page' },
        { name: 'emit', executionContextId: 0 },
        { name: 'emit', executionContextId: -1 },
        { name: 'emit', executionContextId: 1.5 },
        { name: 'emit', executionContextId: '2' },
        { name: 'emit', executionContextName: null },
        { name: 'emit', executionContextName: 2 },
    ]) await rejects(dispatcher.dispatch('Runtime.addBinding', params), CDPError);
    strictEqual(calls.length, validCalls);
    runtime.onBindingCalled('emit', 'page', 2);
    runtime.onBindingCalled('emit', 'gone', 99);
    deepStrictEqual(bindings, [{ name: 'emit', payload: 'page', executionContextId: 2 }]);

    operation = () => Promise.reject(new Error('native install failed'));
    await rejects(dispatcher.dispatch('Runtime.addBinding', { name: 'failed' }), /native install failed/);
    runtime.onBindingCalled('failed', 'not subscribed', 2);
    await rejects(dispatcher.dispatch('Runtime.removeBinding', { name: 'emit' }), /native install failed/);
    runtime.onBindingCalled('emit', 'retained', 2);
    strictEqual(bindings.at(-1)?.payload, 'retained');
    strictEqual(bindings.length, 2);

    const pending = Promise.withResolvers<unknown>();
    operation = () => pending.promise;
    const adding = dispatcher.dispatch('Runtime.addBinding', { name: 'pending', executionContextId: 2 });
    runtime.onBindingCalled('pending', 'before reply', 2);
    strictEqual(bindings.at(-1)?.payload, 'before reply');
    runtime.setConnected(false);
    pending.resolve({});
    await adding;
    runtime.onBindingCalled('pending', 'detached', 2);
    runtime.onBindingCalled('emit', 'detached', 2);
    strictEqual(bindings.length, 3);

    operation = () => Promise.resolve({});
    await dispatcher.dispatch('Runtime.addBinding', { name: 'emit' });
    const removal = Promise.withResolvers<unknown>();
    operation = () => removal.promise;
    const removing = dispatcher.dispatch('Runtime.removeBinding', { name: 'emit' });
    runtime.onBindingCalled('emit', 'removing', 2);
    strictEqual(bindings.length, 3);
    operation = () => Promise.resolve({});
    await dispatcher.dispatch('Runtime.addBinding', { name: 'emit', executionContextName: 'page' });
    removal.resolve({});
    await removing;
    runtime.onBindingCalled('emit', 'replacement', 2);
    strictEqual(bindings.at(-1)?.payload, 'replacement');
    strictEqual(bindings.length, 4);
});

Deno.test('Runtime binding events reject queued generations from an earlier addBinding', async () => {
    const dispatcher = new CDPDispatcher();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const events: Record<string, unknown>[] = [];
    const rpc = {
        call: (method: string, params: Record<string, unknown>) => {
            calls.push({ method, params });
            return Promise.resolve({});
        },
        notify: () => {},
        isPaused: () => false,
    } as unknown as WorkerEndpoint;
    const runtime = new RuntimeDomain(dispatcher, (method, params) => {
        if (method === 'Runtime.bindingCalled') events.push(params as Record<string, unknown>);
    }, rpc);
    const session = { connectionId: 41, isCurrent: () => true };
    await dispatcher.dispatch('Runtime.addBinding', { name: 'generation' }, session);
    const firstGeneration = calls.at(-1)!.params.bindingGeneration as number;
    await dispatcher.dispatch('Runtime.addBinding', { name: 'generation' }, session);
    const secondGeneration = calls.at(-1)!.params.bindingGeneration as number;
    strictEqual(secondGeneration > firstGeneration, true);
    runtime.onBindingCalled('generation', 'stale', 1, 41, firstGeneration);
    runtime.onBindingCalled('generation', 'current', 1, 41, secondGeneration);
    deepStrictEqual(events, [{ name: 'generation', payload: 'current', executionContextId: 1 }]);
    runtime.onBindingCalled('generation', 'other-connection', 1, 42, secondGeneration);
    strictEqual(events.length, 1);
});

Deno.test('Runtime binding rollback drops a failed chain of overlapping add/remove commands', async () => {
    const dispatcher = new CDPDispatcher();
    const pending: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    const events: unknown[] = [];
    const rpc = {
        call: () => new Promise<unknown>((resolve, reject) => pending.push({ resolve, reject })),
        notify: () => {},
        isPaused: () => false,
    } as unknown as WorkerEndpoint;
    const runtime = new RuntimeDomain(dispatcher, (_method, params) => events.push(params), rpc);
    const first = dispatcher.dispatch('Runtime.addBinding', { name: 'overlap' });
    const second = dispatcher.dispatch('Runtime.removeBinding', { name: 'overlap' });
    const third = dispatcher.dispatch('Runtime.removeBinding', { name: 'overlap' });
    runtime.onBindingCalled('overlap', 'provisional', 1);
    pending[1]!.reject(new Error('remove 1 failed'));
    pending[0]!.reject(new Error('add failed'));
    pending[2]!.reject(new Error('remove 2 failed'));
    await rejects(first, /add failed/);
    await rejects(second, /remove 1 failed/);
    await rejects(third, /remove 2 failed/);
    runtime.onBindingCalled('overlap', 'after rollback', 1);
    strictEqual(events.length, 0);
});

Deno.test('application Runtime commands overlay built-ins while preserving lifecycle preludes', async () => {
    const dispatcher = new CDPDispatcher();
    const calls: string[] = [];
    dispatcher.register('Runtime.enable', () => { calls.push('builtin-enable'); return {}; });
    dispatcher.register('Runtime.evaluate', () => { calls.push('builtin-evaluate'); return { value: 'builtin' }; });
    strictEqual(dispatcher.registerExternalDomain('Runtime', ['enable', 'evaluate'], (command) => {
        calls.push('app-' + command);
        return { value: 'app' };
    }), true);

    const enabled = await dispatcher.dispatch('Runtime.enable', {});
    const evaluated = await dispatcher.dispatch('Runtime.evaluate', {});
    deepStrictEqual(enabled, { value: 'app' });
    deepStrictEqual(evaluated, { value: 'app' });
    deepStrictEqual(calls, ['builtin-enable', 'app-enable', 'app-evaluate']);

    dispatcher.unregisterExternalDomain('Runtime');
    const restored = await dispatcher.dispatch('Runtime.evaluate', {});
    deepStrictEqual(restored, { value: 'builtin' });
});
