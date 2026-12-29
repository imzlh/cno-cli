// @cno-host: false
// Run with: node --test tests/cts/evbus-module-bridge.test.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';
import { isModuleNamespaceObject } from 'node:util/types';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const legacySlot = Symbol.for('cts.internal');

async function bundle(contents) {
    const result = await build({
        absWorkingDir: repository,
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'es2024',
        write: false,
        define: { 'import.meta.use': '__test_use__', __CNO_EMBEDDED__: 'true' },
        stdin: { contents, resolveDir: repository },
    });
    return result.outputFiles[0].text;
}

const [loaderSource, nodeSource] = await Promise.all([
    bundle(`
        export { installModuleLoader } from './cno/src/node/_internal/module-loader.ts';
        export { getCtsBridge } from './cno/src/node/_internal/cts-bridge.ts';
    `),
    bundle(`
        export * as module from './cno/src/node/module/mod.ts';
        export { fileURLToPath } from './cno/src/node/url/mod.ts';
        export { getCtsBridge } from './cno/src/node/_internal/cts-bridge.ts';
    `),
]);

function makeBus() {
    const values = new Map();
    const listeners = new Map();
    return {
        writes: 0,
        get(namespace, key) { return values.get(`${namespace}:${key}`); },
        set(namespace, key, value) {
            this.writes++;
            values.set(`${namespace}:${key}`, value);
        },
        on(namespace, event, listener) {
            const key = `${namespace}:${event}`;
            const group = listeners.get(key) ?? new Set();
            listeners.set(key, group);
            group.add(listener);
            return () => group.delete(listener);
        },
        emit(namespace, event, value) {
            const group = listeners.get(`${namespace}:${event}`);
            for (const listener of [...(group ?? [])]) listener(value);
            return Boolean(group?.size);
        },
    };
}

function makeContext(evbus) {
    const native = {
        evbus,
        engine: {
            isModuleNamespaceObject,
            decodeString: value => new TextDecoder().decode(value),
            encodeString: value => new TextEncoder().encode(value),
        },
        fs: { exists: () => false },
        os: {
            args: [], cwd: repository, homeDir: repository,
            memoryUsage: () => ({ 'os.total': 1024 ** 3 }),
            platform: process.platform, pid: process.pid,
            STDERR_FILENO: 2, guessHandle: () => 'file',
            getenv: () => void 0,
            uname: () => ({ sysname: process.platform === 'win32' ? 'Windows_NT' : 'Linux' }),
        },
        console,
        timers: { setTimeout, clearTimeout, setInterval, clearInterval },
    };
    return createContext({
        __test_use__: name => native[name],
        Buffer, console, process, TextDecoder, TextEncoder, URL, URLSearchParams,
        setTimeout, clearTimeout, setInterval, clearInterval,
    });
}

function load(context, source) {
    context.module = { exports: {} };
    context.exports = context.module.exports;
    runInContext(source, context);
    return context.module.exports;
}

function install(loader, marker = 'value') {
    const records = new Map();
    const runtime = {
        entry: void 0,
        resolve: specPath => ({ specPath, localPath: `/local/${specPath}` }),
        requireLocation({ specPath: specifier }) {
            records.set(specifier, { id: specifier, exports: marker, loaded: true });
            return marker;
        },
        requireSource: () => marker,
        getModule: specifier => records.get(specifier),
    };
    const dispose = loader.installModuleLoader(runtime, {
        builtinModules: ['fs'],
        specToLocalPath: specifier => `/local/${specifier}`,
    });
    return { dispose, runtime };
}

test('evbus bridge: isolated Node realms share the loader and reinstall preserves identity', () => {
    const bus = makeBus();
    const main = makeContext(bus);
    const sandbox = makeContext(bus);
    const loader = load(main, loaderSource);
    const first = install(loader, 'first');
    const bridge = loader.getCtsBridge();
    const node = load(sandbox, nodeSource);

    assert.equal(node.getCtsBridge(), bridge);
    assert.equal(bridge.nodeModuleInterop.getCache(), node.module.Module._cache);
    assert.equal(bridge.nodeModuleInterop.getExtensions(), node.module.Module._extensions);
    assert.equal(node.fileURLToPath('npm:example@1/index.js'), '/local/npm:example@1/index.js');
    assert.equal(sandbox[legacySlot], void 0, 'no global slot is needed');

    const replacement = install(loader, 'second');
    assert.equal(loader.getCtsBridge(), bridge);
    assert.equal(first.dispose(), false, 'old disposal cannot detach replacement');
    assert.equal(bridge.mkRequire('/entry')('example'), 'second');
    assert.equal(bus.writes, 1, 'reinstall must not transfer native entry ownership');

    const replacementCache = { '/local/custom': { exports: 'cached' } };
    node.module.Module._cache = replacementCache;
    assert.equal(bridge.mkRequire('/entry')('custom'), 'cached');
    assert.equal(replacement.dispose(), true);
    assert.equal(bridge.mkRequire, undefined);
});

test('evbus bridge: Node loaded first waits for the application to own publication', () => {
    const bus = makeBus();
    const context = makeContext(bus);
    const node = load(context, nodeSource);
    const builtins = node.module.builtinModules;
    assert.equal(node.getCtsBridge(), undefined);
    assert.equal(bus.writes, 0);
    const loader = load(makeContext(bus), loaderSource);
    const installed = install(loader);
    const bridge = loader.getCtsBridge();
    assert.equal(node.getCtsBridge(), bridge);
    assert.equal(typeof bridge.nodeModuleInterop.getCache, 'function');
    assert.equal(node.module.isBuiltin('fs'), true);
    assert.equal(node.module.builtinModules, builtins);
    assert.equal(node.module.Module.builtinModules, builtins);
    assert.equal(Object.isFrozen(builtins), true);
    assert.equal(Object.keys(builtins).length, builtins.length);
    assert.equal(bus.writes, 1);
    installed.dispose();
});

test('evbus bridge: a non-configurable legacy object never becomes the shared bridge', () => {
    const bus = makeBus();
    const context = makeContext(bus);
    const legacy = { nodeModuleInterop: {} };
    Object.defineProperty(context, legacySlot, { value: legacy, configurable: false });
    const loader = load(context, loaderSource);
    const installed = install(loader);
    const node = load(context, nodeSource);
    assert.equal(context[legacySlot], legacy);
    assert.equal(node.getCtsBridge(), loader.getCtsBridge());
    assert.notEqual(node.getCtsBridge(), legacy);
    installed.dispose();
});
