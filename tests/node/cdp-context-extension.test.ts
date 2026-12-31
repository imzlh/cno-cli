import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { CDPError, CDPDispatcher } from '../../src/inspector/worker/dispatcher';
import { RuntimeDomain } from '../../src/inspector/domains/runtime';
import { InspectorContextRegistry } from '../../src/inspector/main/context-registry';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';

function fakeRpc(calls: Array<{ method: string; params: unknown }>): WorkerEndpoint {
    return {
        call: (method: string, params: unknown) => {
            calls.push({ method, params });
            return Promise.resolve({});
        },
        notify: () => {},
        isPaused: () => false,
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

Deno.test('Runtime routes selectors and emits context lifecycle events', async () => {
    const dispatcher = new CDPDispatcher();
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const calls: Array<{ method: string; params: unknown }> = [];
    const runtime = new RuntimeDomain(
        dispatcher,
        (method, params) => events.push({ method, params: params as Record<string, unknown> }),
        fakeRpc(calls),
    );
    runtime.setHostState({
        target: null,
        domains: [],
        contexts: [
            { id: 1, uniqueId: '1', origin: '', name: 'cno', auxData: { isDefault: true } },
            { id: 2, uniqueId: 'page-1', origin: 'https://example.test', name: 'page', auxData: { type: 'page' } },
        ],
    });

    await dispatcher.dispatch('Runtime.enable', {});
    deepStrictEqual(
        events.filter((event) => event.method === 'Runtime.executionContextCreated')
            .map((event) => (event.params.context as { id: number }).id),
        [1, 2],
    );
    await dispatcher.dispatch('Runtime.evaluate', { uniqueContextId: 'page-1', expression: '1' });
    strictEqual((calls.at(-1)?.params as { contextId?: number }).contextId, undefined);
    strictEqual((calls.at(-1)?.params as { uniqueContextId: string }).uniqueContextId, 'page-1');

    try {
        await dispatcher.dispatch('Runtime.evaluate', { contextId: 99, expression: '1' });
        throw new Error('unknown context was accepted');
    } catch (error) {
        ok(error instanceof CDPError);
    }

    runtime.setHostState({
        target: null,
        domains: [],
        contexts: [{ id: 1, uniqueId: '1', origin: '', name: 'cno', auxData: { isDefault: true } }],
    });
    ok(events.some((event) => event.method === 'Runtime.executionContextDestroyed'
        && event.params.executionContextId === 2));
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
