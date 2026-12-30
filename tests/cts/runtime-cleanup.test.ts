import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { createConfig } from '../../cts/src/config.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { ModuleRecordState, PayloadKind } from '../../cts/src/model/module.ts';
import { encodePack } from '../../cts/src/pack/format.ts';
import { loadPack } from '../../cts/src/pack/reader.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { ResourceManager } from '../../cts/src/runtime/resources.ts';
import { getActiveFileStore } from '../../cts/src/utils/memfs.ts';
import { withTempDir } from '../_helpers/temp.ts';

function openStores(): Set<unknown> {
    const stores = Reflect.get(LockStore, 'openStores');
    if (!(stores instanceof Set)) throw new Error('LockStore.openStores is unavailable');
    return stores;
}

Deno.test('cts application disposal closes its owned lock and rejects further loading', async () => {
    await withTempDir('runtime-cleanup', (root) => {
        const application = createLoaderApplication({
            cacheDir: `${root}/cache`, silent: true,
        }, root, { execution: false });
        const store = application.resolver.lockStore;
        const registry = openStores();
        try {
            ok(registry.has(store));
            application.cleanup();
            strictEqual(registry.has(store), false);
            throws(() => application.runtime.requireSource('export const value = 1;', `${root}/entry.ts`), {
                code: 'ERR_CTS_RUNTIME_DISPOSED',
            });
            application.cleanup();
            strictEqual(registry.has(store), false);
        } finally {
            application.cleanup();
        }
    });
});

Deno.test('cts disposal during linking prevents synchronous module delivery and evaluation', async () => {
    await withTempDir('runtime-cleanup-linked', (root) => {
        for (const operation of ['load', 'requireLocation'] as const) {
            const application = createLoaderApplication({ cacheDir: `${root}/cache`, silent: true }, root,
                { execution: false });
            const { runtime } = application;
            const location = { specPath: `inline:dispose-${operation}`, payloadKind: PayloadKind.JavaScript };
            const unregister = runtime.inline.register(location, 'throw new Error("module body executed");');
            try {
                runtime.observeLinked(() => runtime.dispose());
                throws(() => runtime[operation](location), { code: 'ERR_CTS_RUNTIME_DISPOSED' });
                strictEqual(runtime.graph.get(location.specPath)?.state, ModuleRecordState.Linked);
            } finally {
                unregister();
                application.cleanup();
            }
        }
    });
});

Deno.test('cts pack sources and cleanup stay with their owning resolver', async () => {
    await withTempDir('runtime-cleanup-pack-vfs', async (root) => {
        const application = createLoaderApplication({ cacheDir: `${root}/cache`, silent: true }, root,
            { execution: false });
        const replacement = createLoaderApplication({ cacheDir: `${root}/replacement-cache`, silent: true }, root,
            { execution: false });
        const unrelated = new ModuleResolver(createConfig({
            cacheDir: `${root}/other-cache`, silent: true,
        }), root);
        const packPath = join(root, 'fixture.jspack');
        const replacementPath = join(root, 'replacement.jspack');
        const entry = 'pack:/entry.txt';
        try {
            const manifest = {
                entry,
                modules: { [entry]: { payloadKind: PayloadKind.Text, source: { offset: 0, length: 1 } } },
                edges: {},
            };
            writeFileSync(packPath, encodePack(manifest, new Uint8Array([120])));
            writeFileSync(replacementPath, encodePack(manifest, new Uint8Array([121])));
            const session = loadPack(packPath, application.resolver).session;
            const store = session.store;
            const location = application.runtime.resolve(entry, `${root}/<entry>`);
            strictEqual(getActiveFileStore(), store);
            const replacementSession = loadPack(replacementPath, replacement.resolver).session;
            const replacementStore = replacementSession.store;
            const replacementLocation = replacement.runtime.resolve(entry, `${root}/<entry>`);
            throws(() => replacementSession.install(application.resolver), /already has a pack container/);
            strictEqual(getActiveFileStore(), replacementStore);
            session.install(application.resolver);
            strictEqual(getActiveFileStore(), store);
            replacementSession.install(replacement.resolver);
            unrelated.close();
            strictEqual(getActiveFileStore(), replacementStore);
            deepStrictEqual(application.runtime.loader.loadSync(location).source, new Uint8Array([120]));
            deepStrictEqual((await application.runtime.loader.load(location)).source, new Uint8Array([120]));
            deepStrictEqual(replacement.runtime.loader.loadSync(replacementLocation).source, new Uint8Array([121]));
            replacement.cleanup();
            strictEqual(getActiveFileStore(), null);
            strictEqual((await application.runtime.evaluate(location)).default, 'x');
            application.cleanup();
            strictEqual(getActiveFileStore(), null);
        } finally {
            unrelated.close();
            replacement.cleanup();
            application.cleanup();
        }
    });
});

Deno.test('cts resource cleanup preserves LIFO order, isolates errors and releases late registrations', () => {
    const resources = new ResourceManager();
    const released: string[] = [];
    resources.register(() => released.push('first'));
    resources.register(() => {
        resources.release();
        resources.register(() => released.push('during'));
        throw new Error('owned cleanup failed');
    });
    resources.register(() => released.push('last'));
    resources.release();
    resources.release();
    resources.register(() => { released.push('late'); throw new Error('late cleanup failed'); });
    deepStrictEqual(released, ['last', 'during', 'first', 'late']);
});
