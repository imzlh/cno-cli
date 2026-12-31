import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { CDPError, CDPDispatcher } from '../../src/inspector/worker/dispatcher';
import { RuntimeDomain } from '../../src/inspector/domains/runtime';
import { InspectorContextRegistry } from '../../src/inspector/main/context-registry';
import { Hooks } from '../../src/inspector/main/hooks';
import { Serializer } from '../../src/inspector/main/remote-object';
import { Evaluator } from '../../src/inspector/main/evaluator';
import { PauseController } from '../../src/inspector/main/pause-controller';
import { createRpcHandlers } from '../../src/inspector/main/rpc-handlers';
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
    const custom = registry.register({
        name: 'custom',
        origin: '',
        auxData: {},
        evaluate: () => raw,
        remoteObject: () => ({ type: 'object', objectId: 'obj:1' }),
        resolveObject: (objectId) => objectId === 'obj:1' ? raw : undefined,
    });
    const customObject = custom.remoteObject!(raw);
    strictEqual(customObject.objectId, 'cno.ctx.' + custom.id + ':obj:1');
    strictEqual(custom.resolveObject!(customObject.objectId!), raw);
    registry.trackObject(custom, customObject);
    strictEqual(registry.contextForObject(customObject.objectId!), custom);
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
            deepStrictEqual(released, grouped ? ['group:owned', 'group:owned'] : ['root', 'late', 'getter', 'setter']);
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
    hooks.teardown();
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
