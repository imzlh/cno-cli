// Run with: node --test tests/cts/evbus-module-bridge-native.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const cno = resolve(process.env.CNO_NATIVE_BIN ?? join(repository, 'build/stage/cno'));

async function bundle(contents, globalName) {
    const result = await build({
        absWorkingDir: repository,
        bundle: true,
        format: 'iife',
        globalName,
        platform: 'neutral',
        target: 'es2024',
        write: false,
        define: { 'import.meta.use': '__test_use__', __CNO_EMBEDDED__: 'true' },
        stdin: { contents, resolveDir: repository },
    });
    assert.deepEqual(result.outputFiles.length, 1);
    return result.outputFiles[0].text;
}

test('native evbus bridge: real sandbox realms, ownership, GC and legacy slots', {
    skip: !existsSync(cno) && `native binary not found: ${cno}`,
    timeout: 60_000,
}, async () => {
    const [loaderSource, cnoSource] = await Promise.all([
        bundle(`
            export { installModuleLoader } from './cno/src/node/_internal/module-loader.ts';
            export { getCtsBridge } from './cno/src/node/_internal/cts-bridge.ts';
        `, '__loaderBridge'),
        bundle(`
            export { getCtsBridge, registerNodeModuleInterop } from './cno/src/node/_internal/cts-bridge.ts';
        `, '__cnoBridge'),
    ]);

    // Sandbox.loadModule does not inject import.meta.use. Supplying its native
    // use function as a sandbox global still exercises the real evbus and App.
    const script = `
const __test_use__ = import.meta.use;
const engine = __test_use__('engine');
const bus = __test_use__('evbus');
if (!bus) throw new Error('native binary has no evbus; rebuild it first');
const namespace = 'cts.internal';
const key = 'bridge';
const saved = bus.get(namespace, key);
const hadSaved = bus.has(namespace, key);
const loaderSource = ${JSON.stringify(loaderSource)};
const cnoSource = ${JSON.stringify(cnoSource)};
${loaderSource}
function assert(value, message) { if (!value) throw new Error(message); }
function sandbox() {
    const realm = new engine.Sandbox();
    realm.global.__test_use__ = __test_use__;
    return realm;
}
function install(loader, label) {
    return loader.installModuleLoader({
        entry: void 0,
        resolve: specPath => ({ specPath, localPath: '/local/' + specPath }),
        requireLocation: () => label,
        requireSource: () => label,
        getModule: () => void 0,
    }, { builtinModules: [] });
}
try {
    // Initial registration in a long-lived realm must not be transferred to a
    // second, short-lived realm when that realm reinstalls CTS.
    bus.delete(namespace, key);
    let owner = sandbox();
    owner.call(loaderSource);
    install(owner.global.__loaderBridge, 'owner');
    const ownedBridge = bus.get(namespace, key);
    const ownedInterop = ownedBridge.nodeModuleInterop;
    assert(owner.global.__loaderBridge.getCtsBridge() === ownedBridge, 'owner bridge identity');

    let observer = sandbox();
    observer.call("Object.defineProperty(globalThis, Symbol.for('cts.internal'), {value: 'sentinel', configurable: false})");
    observer.call(cnoSource);
    observer.call('__cnoBridge.registerNodeModuleInterop(() => {})');
    assert(observer.global.__cnoBridge.getCtsBridge() === ownedBridge, 'CNO sandbox sees owner bridge');
    observer.call(loaderSource);
    install(observer.global.__loaderBridge, 'observer');
    assert(observer.global.__loaderBridge.getCtsBridge() === ownedBridge, 'sandbox reinstall identity');
    assert(ownedBridge.mkRequire('/entry')('example') === 'observer', 'sandbox require uses the replacement loader');
    assert(ownedBridge.nodeModuleInterop === ownedInterop, 'sandbox interop identity');
    assert(observer.call("globalThis[Symbol.for('cts.internal')]") === 'sentinel', 'non-configurable slot preserved');
    observer = null;
    engine.gc.run();
    assert(bus.get(namespace, key) === ownedBridge, 'sandbox reinstall transferred ownership');
    assert(__loaderBridge.getCtsBridge() === ownedBridge, 'main cached evbus sees sandbox bridge');
    owner = null;
    engine.gc.run();
    assert(!bus.has(namespace, key), 'owner sandbox cleanup must remove its entry');

    // A sandbox which loads CNO before CTS must not create a bridge it owns.
    const seen = { count: 0 };
    let abandoned = sandbox();
    abandoned.global.__seen = seen;
    abandoned.call(cnoSource);
    abandoned.call('__cnoBridge.registerNodeModuleInterop(() => { __seen.count++ })');
    abandoned = null;
    engine.gc.run();
    assert(!bus.has(namespace, key), 'CNO-only sandbox created a shared bridge');

    let early = sandbox();
    early.call(cnoSource);
    early.call('__cnoBridge.registerNodeModuleInterop(interop => { interop.getCache = () => __cnoBridge.getCtsBridge() })');
    assert(!bus.has(namespace, key), 'CNO-before-CTS must wait without owning a bridge');
    const disposeMain = install(__loaderBridge, 'main');
    const pending = bus.get(namespace, key);
    const pendingInterop = pending.nodeModuleInterop;
    assert(seen.count === 0, 'collected sandbox received a bridge-ready event');
    assert(__loaderBridge.getCtsBridge() === pending, 'main must own the bridge');
    assert(early.global.__cnoBridge.getCtsBridge() === pending, 'early CNO bridge identity');
    assert(pendingInterop.getCache() === pending, 'early CNO did not register its interop');
    early = null;
    engine.gc.run();
    assert(bus.get(namespace, key) === pending, 'sandbox cleanup removed main-owned bridge');
    assert(pending.nodeModuleInterop === pendingInterop, 'interop changed after sandbox GC');
    assert(pendingInterop.getCache() === pending, 'sandbox interop cannot read bridge after GC');
    disposeMain();
    console.log('native evbus module bridge: ok');
} finally {
    bus.delete(namespace, key);
    if (hadSaved) bus.set(namespace, key, saved);
}
`;

    const tmp = mkdtempSync(join(tmpdir(), 'cno-evbus-bridge-'));
    try {
        const entry = join(tmp, 'bridge.mjs');
        writeFileSync(entry, script);
        const child = spawnSync(cno, ['run', '--no-lock', '--no-http', '--no-jsr', '--no-node', entry], {
            cwd: tmp,
            env: { ...process.env, CTS_CACHE_DIR: join(tmp, 'cache') },
            encoding: 'utf8',
            timeout: 45_000,
            maxBuffer: 4 * 1024 * 1024,
        });
        assert.equal(child.error, undefined, child.error?.message);
        assert.equal(child.status, 0, `native child failed (${child.signal ?? 'no signal'}):\n${child.stdout}\n${child.stderr}`);
        assert.match(child.stdout, /native evbus module bridge: ok/);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
