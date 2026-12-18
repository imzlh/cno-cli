import { strictEqual, ok, deepStrictEqual, throws } from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

Deno.test('cjs: require() rejects an unresolved async module with synchronous exports', () => {
    throws(
        () => require('./fixtures/async-esm-with-sync-export/async.mjs'),
        { code: 'ERR_REQUIRE_ASYNC_MODULE' },
    );
});

Deno.test('cjs: require() and import share a cached namespace with its static default', async () => {
    const spec = './fixtures/cjs-require-esm/vite.config.js';
    const namespace = require(spec);
    strictEqual(require(spec), namespace);
    strictEqual(await import(spec), namespace);
    ok(require.cache[require.resolve(spec)] !== undefined);
    deepStrictEqual(namespace.default, { kind: 'esm-js', answer: 42 });
    strictEqual(Object.hasOwn(namespace, '__esModule'), false);
});

Deno.test('cjs: require() exposes static named exports', () => {
    const namespace = require('./fixtures/cjs-require-esm/named.js');
    strictEqual(namespace.a, 1);
    strictEqual(namespace.b, 2);
});

Deno.test('cjs: require() returns initial exports for an empty CommonJS .js module', () => {
    const value = require('./fixtures/empty-commonjs/empty.js');
    deepStrictEqual(value, {});
    strictEqual(Object.getPrototypeOf(value), Object.prototype);
});

Deno.test('cjs: syntax-detected ESM .js keeps its empty namespace through require()', async () => {
    const spec = './fixtures/empty-commonjs/esm.js';
    const namespace = require(spec);
    strictEqual(namespace, await import(spec));
    deepStrictEqual(Object.keys(namespace), []);
    strictEqual(Object.isExtensible(namespace), false);
});

Deno.test('cjs: dynamic import in ambiguous .js does not change require() to ESM', () => {
    const value = require('./fixtures/empty-commonjs/dynamic-import.js');
    deepStrictEqual(value, {});
    strictEqual(Object.getPrototypeOf(value), Object.prototype);
});

Deno.test('cjs: import.meta in ambiguous .js preserves Node syntax detection', async () => {
    const spec = './fixtures/empty-commonjs/import-meta.js';
    const namespace = require(spec);
    strictEqual(namespace, await import(spec));
    deepStrictEqual(Object.keys(namespace), []);
    strictEqual(Object.isExtensible(namespace), false);
});

Deno.test('cjs: top-level await in ambiguous .js remains an async ESM require error', () => {
    throws(
        () => require('./fixtures/empty-commonjs/top-level-await.js'),
        { code: 'ERR_REQUIRE_ASYNC_MODULE' },
    );
});

Deno.test('cjs: require() keeps static default and live named exports', async () => {
    const spec = './fixtures/cjs-require-esm/default-and-named.js';
    const namespace = require(spec);
    const imported = await import(spec);
    strictEqual(namespace, imported);
    deepStrictEqual(namespace.default, { kind: 'the-default' });
    strictEqual(namespace.named, 'the-named');
    ok(Object.keys(namespace).includes('named'));
    strictEqual(namespace.counter, 0);
    imported.bump();
    strictEqual(namespace.counter, 1);
});

Deno.test('cjs: circular require returns partial exports', () => {
    const a = require('./fixtures/circular-cjs/a.cjs');
    const b = require('./fixtures/circular-cjs/b.cjs');
    strictEqual(a.fromA, 'A');
    strictEqual(a.bValue, 'B');
    strictEqual(b.fromB, 'B');
    strictEqual(b.aSeen, 'A', 'b must have seen a.fromA during the cycle');
});

Deno.test('cjs: __esModule and default properties retain their ordinary values', async () => {
    const spec = './fixtures/esm-esmodule-bridge/transpiled.cjs';
    const namespace = require(spec);
    const imported = await import(spec);
    strictEqual(imported.default, namespace);
    strictEqual(namespace.foo, 'foo');
    strictEqual(namespace.__esModule, true);
    strictEqual(Object.getOwnPropertyDescriptor(namespace, '__esModule')?.enumerable, false);
    deepStrictEqual(namespace.default, { d: 1 });
});

Deno.test('cjs: runtime writes preserve reserved export names', async () => {
    const spec = './fixtures/cjs-exports-shape/module-exports-key.cjs';
    const ns = await import(spec);
    strictEqual(require(spec), ns.default);
    strictEqual(ns['module.exports'], 6);
    strictEqual(ns.class, 'class');
    strictEqual(ns.default['module.exports'], 6);
});

Deno.test('cjs: object replacement preserves escaped whitespace export names', async () => {
    const spec = './fixtures/cjs-exports-shape/escaped-whitespace-keys.cjs';
    const ns = await import(spec);
    strictEqual(require(spec), ns.default);
    strictEqual(ns['\nx'], 'test');
    strictEqual(ns['\ty'], 'test');
    strictEqual(ns['\rz'], 'test');
    strictEqual(ns['"a'], 'test');
    deepStrictEqual(ns.default, {
        '\nx': 'test',
        '\ty': 'test',
        '\rz': 'test',
        '"a': 'test',
    });
});

Deno.test('cjs: runtime writes preserve non-identifier export names', async () => {
    const spec = './fixtures/cjs-exports-shape/invalid-name-exports.cjs';
    const ns = await import(spec);
    const expected = {
        'wow "double quotes"': 'double quotes',
        "another 'case'": 'example',
        'a \\ b': 'a \\ b',
        'name variable': 'a',
        'foo - bar': 'foo - bar',
    };
    strictEqual(require(spec), ns.default);
    deepStrictEqual(Object.keys(ns.default), Object.keys(expected));
    for (const [name, value] of Object.entries(expected)) {
        strictEqual(ns[name], value);
        strictEqual(ns.default[name], value);
    }
});

Deno.test('cjs: object replacement shares its exact result and named values', async () => {
    const spec = './fixtures/cjs-exports-shape/module-export-assignment.cjs';
    const ns = await import(spec);
    strictEqual(require(spec), ns.default);
    strictEqual(ns.func, ns.default.func);
    strictEqual(ns.default.func(), 5);
    strictEqual(ns.func(), 5);
    strictEqual(Object.hasOwn(ns, 'module.exports'), false);
});

Deno.test('cjs: static imports see runtime-created default and named values', async () => {
    const ns = await import('./fixtures/cjs-exports-shape/static-import-module-export-assignment.mjs');
    strictEqual(ns.defaultResult, 5);
    strictEqual(ns.namedResult, 5);
});

Deno.test('cjs: primitive replacement remains the exact result with only a default export', async () => {
    const spec = './fixtures/cjs-exports-shape/module-export-number.cjs';
    const ns = await import(spec);
    strictEqual(ns.default, 5);
    strictEqual(require(spec), 5);
    deepStrictEqual(Object.keys(ns), ['default']);
});

Deno.test('cjs: runtime function exports retain strict call receivers', async () => {
    const namespaceImport = await import('./fixtures/cjs-exports-shape/this-in-exports.cjs');
    const { getValue } = namespaceImport;

    strictEqual(namespaceImport.default.getValue(), 1);
    strictEqual(namespaceImport.getValue(), 1);
    throws(
        () => getValue(),
        TypeError,
    );
});

Deno.test('cjs: new Function dynamic import resolves relative to current module', async () => {
    const mod = require('./fixtures/cjs-dynamic-import-function/entry.cjs');
    strictEqual(await mod.value, 42);
});

Deno.test('cjs: new Function coerces parameters before its dynamic-import body', async () => {
    const mod = require('./fixtures/cjs-dynamic-import-function/coercion-order.cjs');
    deepStrictEqual(mod.order, ['parameter', 'body']);
    strictEqual(await mod.value, 42);
});

Deno.test('cjs: JSDoc import comments do not break Function.prototype exports', () => {
    const call = require('./fixtures/cjs-jsdoc-import-function-prototype/function-call.cjs');
    strictEqual(call, Function.prototype.call);
});

Deno.test('cjs: a static module.exports export remains an ordinary named value', async () => {
    for (const [spec, expected] of [
        ['./fixtures/esm-module-exports/string.mjs', 'value'],
        ['./fixtures/esm-module-exports/undefined.mjs', undefined],
    ] as const) {
        const namespace = require(spec);
        strictEqual(await import(spec), namespace);
        strictEqual(Object.hasOwn(namespace, 'module.exports'), true);
        strictEqual(namespace['module.exports'], expected);
    }

    const namespace = require('./fixtures/esm-module-exports/mod1.cjs');
    strictEqual(await import('./fixtures/esm-module-exports/add.mjs'), namespace);
    strictEqual(require('./fixtures/esm-module-exports/mod2.cjs'), namespace);
    strictEqual(namespace['module.exports'](1, 2), 3);
});

Deno.test('cjs: require() of missing module throws', () => {
    throws(
        () => require('./fixtures/cjs-require-esm/does-not-exist.js'),
        { code: 'MODULE_NOT_FOUND' },
    );
});
