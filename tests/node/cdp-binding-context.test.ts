import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { InspectorContextRegistry } from '../../src/inspector/main/context-registry';
import { Hooks } from '../../src/inspector/main/hooks';
import { Serializer } from '../../src/inspector/main/remote-object';
import { WorkerEvent, type BindingCalledPayload } from '../../src/inspector/shared/wire';
import type { MainEndpoint } from '../../src/inspector/transport/main-endpoint';

const engine = import.meta.use('engine');
const debug = import.meta.use('debug');


function newBindingHooks() {
    const registry = new InspectorContextRegistry();
    const events: BindingCalledPayload[] = [];
    const publications: number[][] = [];
    const endpoint = {
        emit(event: WorkerEvent, params: unknown) {
            if (event === WorkerEvent.BindingCalled) events.push(params as BindingCalledPayload);
            return true;
        },
    } as MainEndpoint;
    const hooks = new Hooks(endpoint, new Serializer(), registry, () => {
        publications.push(registry.list().map(context => context.id));
    });
    return { hooks, registry, events, publications };
}

Deno.test('binding hooks target native realms and publish their CDP identities without altering application replacements', () => {
    const { hooks, registry, events, publications } = newBindingHooks();
    const sandbox = new engine.Sandbox();
    const other = new engine.Sandbox();
    const name = '__cno_hooks_scoped_binding__';
    const hostName = '__cno_hooks_host_binding__';
    const page = registry.register({
        name: 'page', origin: '', auxData: { isDefault: true },
        nativeContextId: debug.getContextId(sandbox.global),
        evaluate: (source, filename) => sandbox.call(source, filename),
    });
    const unsupported = registry.register({
        name: 'external', origin: '', auxData: {}, evaluate: () => undefined,
    });
    try {
        hooks.installBinding(name, { executionContextId: page.id });
        strictEqual(Reflect.has(globalThis, name), false);
        strictEqual(other.call('typeof ' + name), 'undefined');
        strictEqual(sandbox.call(`Object.getPrototypeOf(${name}) === Function.prototype`), true);
        const saved = sandbox.call<(payload: string) => void>(name);
        saved('page');
        deepStrictEqual(events, [{ name, payload: 'page', executionContextId: page.id }]);
        ok(publications[0].includes(page.id));
        sandbox.call(name + ' = 42');
        hooks.removeBinding(name);
        saved('removed');
        strictEqual(sandbox.call(name), 42);
        strictEqual(events.length, 1);

        hooks.installBinding(hostName, { executionContextId: 1 });
        const hostBinding = Reflect.get(globalThis, hostName) as (payload: string) => void;
        hostBinding('host');
        strictEqual(sandbox.call('typeof ' + hostName), 'undefined');
        deepStrictEqual(events.at(-1), { name: hostName, payload: 'host', executionContextId: 1 });
        hooks.clearBindings();
        hostBinding('detached');
        strictEqual(events.length, 2);
        throws(() => hooks.installBinding(name, { executionContextId: Number.MAX_SAFE_INTEGER }));
        throws(() => hooks.installBinding(name, { executionContextId: page.id, executionContextName: 'page' }));
        throws(() => hooks.installBinding(name, { executionContextId: unsupported.id }), /not supported/);
    } finally {
        hooks.teardown();
        registry.disposeAll();
        debug.stop();
        Reflect.deleteProperty(globalThis, hostName);
    }
});

Deno.test('binding hooks match duplicate and future Context names while rejecting revoked execution IDs', () => {
    const { hooks, registry, events } = newBindingHooks();
    const name = '__cno_hooks_named_binding__';
    const scopedName = '__cno_hooks_promoted_binding__';
    const first = new engine.Sandbox();
    const second = new engine.Sandbox();
    const isolated = new engine.Sandbox();
    try {
        hooks.installBinding(name, { executionContextName: 'page' });
        const firstPage = registry.register({
            name: 'page', origin: '', auxData: {}, nativeContextId: debug.getContextId(first.global),
            evaluate: (source, filename) => first.call(source, filename),
        });
        const secondPage = registry.register({
            name: 'page', origin: '', auxData: {}, nativeContextId: debug.getContextId(second.global),
            evaluate: (source, filename) => second.call(source, filename),
        });
        hooks.reconcileBindings();
        first.call(name + '("first")');
        second.call(name + '("second")');
        strictEqual(isolated.call('typeof ' + name), 'undefined');
        deepStrictEqual(events.map(event => [event.payload, event.executionContextId]), [
            ['first', firstPage.id], ['second', secondPage.id],
        ]);
        const future = new engine.Sandbox();
        const futurePage = registry.register({
            name: 'page', origin: '', auxData: {}, nativeContextId: debug.getContextId(future.global),
            evaluate: (source, filename) => future.call(source, filename),
        });
        hooks.reconcileBindings();
        future.call(name + '("future")');
        deepStrictEqual(events.at(-1), { name, payload: 'future', executionContextId: futurePage.id });

        registry.reconcile();
        const discovered = registry.contextForNativeContext(debug.getContextId(isolated.global))!;
        hooks.installBinding(scopedName, { executionContextId: discovered.id });
        const saved = isolated.call<(payload: string) => void>(scopedName);
        saved('before promotion');
        const promoted = registry.register({
            name: 'page', origin: '', auxData: {}, nativeContextId: debug.getContextId(isolated.global),
            evaluate: (source, filename) => isolated.call(source, filename),
        });
        hooks.reconcileBindings();
        const beforeRevokedCall = events.length;
        saved('revoked ID');
        strictEqual(events.length, beforeRevokedCall);
        throws(() => hooks.installBinding(scopedName, { executionContextId: discovered.id }));
        isolated.call(name + '("promoted")');
        deepStrictEqual(events.at(-1), { name, payload: 'promoted', executionContextId: promoted.id });
        const retained = isolated.call<(payload: string) => void>(name);
        promoted.dispose();
        hooks.reconcileBindings();
        const beforeDisposedCall = events.length;
        retained('disposed registration');
        strictEqual(events.length, beforeDisposedCall);
    } finally {
        hooks.teardown();
        registry.disposeAll();
        debug.stop();
    }
});

Deno.test('unscoped binding hooks discover a future Context before its first binding notification and revoke old sessions', () => {
    const { hooks, registry, events, publications } = newBindingHooks();
    const name = '__cno_hooks_all_binding__';
    try {
        hooks.installBinding(name);
        const hostBinding = Reflect.get(globalThis, name) as (payload: string) => void;
        hostBinding('host');
        const future = new engine.Sandbox();
        future.call(name + '("first statement")');
        const context = registry.contextForNativeContext(debug.getContextId(future.global))!;
        ok(context);
        deepStrictEqual(events, [
            { name, payload: 'host', executionContextId: 1 },
            { name, payload: 'first statement', executionContextId: context.id },
        ]);
        ok(publications.at(-1)?.includes(context.id));
        const retained = future.call<(payload: string) => void>(name);
        hooks.clearBindings();
        hooks.installBinding(name);
        retained('old session');
        hostBinding('old host session');
        strictEqual(events.length, 2);
        future.call(name + '("replacement")');
        deepStrictEqual(events.at(-1), { name, payload: 'replacement', executionContextId: context.id });
        hooks.teardown();
        future.call(name + '("stopped")');
        strictEqual(events.length, 3);
    } finally {
        hooks.teardown();
        registry.disposeAll();
        debug.stop();
        Reflect.deleteProperty(globalThis, name);
    }
});

Deno.test('failed named binding installation preserves every target global and prior subscription', () => {
    const { hooks, registry, events } = newBindingHooks();
    const first = new engine.Sandbox();
    const blocked = new engine.Sandbox();
    const name = '__cno_hooks_atomic_binding__';
    const firstPage = registry.register({
        name: 'page', origin: '', auxData: {}, nativeContextId: debug.getContextId(first.global),
        evaluate: (source, filename) => first.call(source, filename),
    });
    registry.register({
        name: 'page', origin: '', auxData: {}, nativeContextId: debug.getContextId(blocked.global),
        evaluate: (source, filename) => blocked.call(source, filename),
    });
    first.call(`Object.defineProperty(globalThis, '${name}', { value: 17, configurable: true, writable: true })`);
    blocked.call(`Object.defineProperty(globalThis, '${name}', { value: 23 })`);
    try {
        throws(() => hooks.installBinding(name, { executionContextName: 'page' }));
        deepStrictEqual(Object.getOwnPropertyDescriptor(first.global, name), {
            value: 17, configurable: true, enumerable: false, writable: true,
        });
        strictEqual(blocked.call(name), 23);
        strictEqual(events.length, 0);
        hooks.installBinding(name, { executionContextId: firstPage.id });
        const retained = first.call<(payload: string) => void>(name);
        throws(() => hooks.installBinding(name, { executionContextName: 'page' }));
        strictEqual(first.call(name), retained);
        retained('survives failed extension');
        deepStrictEqual(events, [{ name, payload: 'survives failed extension', executionContextId: firstPage.id }]);
    } finally {
        hooks.teardown();
        registry.disposeAll();
        debug.stop();
    }
});
