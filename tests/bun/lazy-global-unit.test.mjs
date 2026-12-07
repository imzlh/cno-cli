// Run with: node --test tests/bun/lazy-global-unit.test.mjs
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { bundleTest } from '../_helpers/bundle.mjs';

const result = await bundleTest('cno/src/bun/_internal/inject.ts', {
    format: 'cjs',
    metafile: true,
    define: { 'import.meta.use': '__test_use__' },
});
const source = result.outputFiles[0].text;

// Publish Bun only after CTS reports its canonical module as loaded.
function realm(requireImpl, { loaded = () => true, context = {} } = {}) {
    const bridge = {
        getModule(id) {
            assert.equal(id, 'bun');
            return { loaded: loaded() };
        },
    };
    const evbus = {
        get(namespace, key) {
            assert.equal(namespace, 'cts.internal');
            assert.equal(key, 'bridge');
            return bridge;
        },
        set() { assert.fail('The injector must not publish a CTS bridge'); },
    };
    context.require = Object.assign(requireImpl, {
        resolve(id) {
            assert.equal(id, 'bun:index');
            return 'bun';
        },
    });
    context.__test_use__ = name => {
        assert.equal(name, 'evbus');
        return evbus;
    };
    runInNewContext(source, context);
    return context;
}

test('bootstrap dependency graph contains only the injector and CTS bridge', () => {
    assert.deepEqual(Object.keys(result.metafile.inputs).sort(), [
        'cno/src/bun/_internal/inject.ts',
        'cno/src/node/_internal/cts-bridge.ts',
    ]);
});

test('global Bun lazily loads bun:index once and seals the descriptor', () => {
    const bun = {};
    const ids = [];
    const context = realm(id => { ids.push(id); return bun; });
    assert.deepEqual(ids, []);
    const lazy = Object.getOwnPropertyDescriptor(context, 'Bun');
    assert.equal(typeof lazy.get, 'function');
    assert.equal(lazy.set, undefined);
    assert.equal(lazy.configurable, true);
    assert.equal(lazy.enumerable, true);
    assert.equal(context.Bun, bun);
    assert.deepEqual(ids, ['bun:index']);
    assert.equal(context.Bun, bun);
    assert.deepEqual(ids, ['bun:index']);
    assert.deepEqual(Object.getOwnPropertyDescriptor(context, 'Bun'), {
        value: bun, writable: false, configurable: false, enumerable: true,
    });
    assert.equal(Reflect.set(context, 'Bun', {}), false);
    assert.equal(Reflect.deleteProperty(context, 'Bun'), false);
});

test('recursive access during initialization surfaces the reentry guard', () => {
    const bun = {};
    let impl = () => context.Bun;
    const context = realm(() => impl());
    assert.throws(() => context.Bun, { code: 'ERR_BUN_GLOBAL_INITIALIZING' });
    // The accessor survives the reentry and the next access retries.
    assert.equal(typeof Object.getOwnPropertyDescriptor(context, 'Bun').get, 'function');
    impl = () => bun;
    assert.equal(context.Bun, bun);
});

test('load failures stay retryable and never cache a partial Bun value', () => {
    const failure = new Error('builtin unavailable');
    let impl = () => { throw failure; };
    let loaded = false;
    const context = realm(id => impl(id), { loaded: () => loaded });
    assert.throws(() => context.Bun, error => error === failure);
    assert.equal(typeof Object.getOwnPropertyDescriptor(context, 'Bun').get, 'function');
    impl = () => ({ partial: true });
    assert.throws(() => context.Bun, { code: 'ERR_BUN_GLOBAL_INITIALIZING' });
    assert.equal(typeof Object.getOwnPropertyDescriptor(context, 'Bun').get, 'function');
    const bun = {};
    impl = () => bun;
    loaded = true;
    assert.equal(context.Bun, bun);
    assert.equal(context.Bun, bun);
});

test('each realm resolves bun:index independently through its own require', () => {
    const firstBun = {};
    const secondBun = {};
    const first = realm(() => firstBun);
    const second = realm(() => secondBun);
    assert.equal(first.Bun, firstBun);
    assert.equal(second.Bun, secondBun);
    assert.notEqual(first.Bun, second.Bun);
});

test('the injector takes over an existing configurable Bun and rejects frozen ones', () => {
    const getter = () => { throw new Error('stale getter'); };
    // A configurable preexisting descriptor is replaced by the accessor.
    const takeover = {};
    Object.defineProperty(takeover, 'Bun', { get: getter, configurable: true });
    realm(() => ({}), { context: takeover });
    assert.notEqual(Object.getOwnPropertyDescriptor(takeover, 'Bun').get, getter);
    // A non-configurable preexisting descriptor makes the takeover throw at
    // bootstrap instead of silently leaving a half-installed injector.
    const frozen = {};
    Object.defineProperty(frozen, 'Bun', { get: getter, configurable: false });
    // The TypeError comes from the vm realm, so match by shape not prototype.
    assert.throws(() => realm(() => ({}), { context: frozen }), { name: 'TypeError', message: /Cannot redefine property: Bun/ });
    assert.equal(Object.getOwnPropertyDescriptor(frozen, 'Bun').get, getter);
});
