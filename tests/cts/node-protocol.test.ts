import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import { createConfig } from '../../cts/src/config.ts';
import { runSync } from '../../cts/src/flow.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { NodeHandler } from '../../cts/src/resolve/protocols/node.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';

function writePolyfill(cacheDir: string, bare: string): string {
    const localPath = bare.includes('/')
        ? joinPaths(cacheDir, 'node', `${bare}.ts`)
        : joinPaths(cacheDir, 'node', bare, 'index.ts');
    mkdirSync(join(localPath, '..'), { recursive: true });
    writeFileSync(join(localPath), `export const id = ${JSON.stringify(bare)};\n`);
    return localPath;
}

function writeUtilsPolyfill(cacheDir: string, relative: string): string {
    const localPath = joinPaths(cacheDir, 'utils', `${relative}.ts`);
    mkdirSync(join(localPath, '..'), { recursive: true });
    writeFileSync(join(localPath), `export const id = ${JSON.stringify(relative)};\n`);
    return localPath;
}

Deno.test('cts node protocol: resolves bare and subpath polyfills from cache dir', () => {
    const root = makePosixTempDir('node-protocol');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const fsPath = writePolyfill(cacheDir, 'fs');
        const streamWebPath = writePolyfill(cacheDir, 'stream/web');
        const handler = new NodeHandler(createConfig({ cacheDir }));

        deepStrictEqual(runSync(handler.resolve('node:fs', '/entry.ts')), {
            specPath: 'node:fs',
            localPath: fsPath,
            fileKind: 'source',
        });
        deepStrictEqual(runSync(handler.resolve('node:stream/web', '/entry.ts')), {
            specPath: 'node:stream/web',
            localPath: streamWebPath,
            fileKind: 'source',
        });
        strictEqual(handler.localPath('node:stream/web'), streamWebPath);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts node protocol: relative polyfill imports stay inside builtin namespace', () => {
    const root = makePosixTempDir('node-protocol-relative');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const internalPath = writePolyfill(cacheDir, 'stream/internal');
        const nestedPath = writePolyfill(cacheDir, 'stream/internal/foo');
        const handler = new NodeHandler(createConfig({ cacheDir }));

        deepStrictEqual(runSync(handler.resolve('./internal', 'node:stream/web')), {
            specPath: 'node:stream/internal',
            localPath: internalPath,
            fileKind: 'source',
        });
        const nested = runSync(handler.resolve('./internal/foo', 'node:stream/web'));
        deepStrictEqual(nested, {
            specPath: 'node:stream/internal/foo',
            localPath: nestedPath,
            fileKind: 'source',
        });
        strictEqual(handler.localPath(nested.specPath), nested.localPath);
        throws(() => runSync(handler.resolve('../../escape', 'node:stream/web')), /escapes module boundary/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts node protocol: resolves the shared utils tree as a node builtin', () => {
    const root = makePosixTempDir('node-protocol-utils');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const indexPath = writeUtilsPolyfill(cacheDir, 'index');
        const pathPath = writeUtilsPolyfill(cacheDir, 'path');
        const handler = new NodeHandler(createConfig({ cacheDir }));

        deepStrictEqual(runSync(handler.resolve('node:utils', '/entry.ts')), {
            specPath: 'node:utils',
            localPath: indexPath,
            fileKind: 'source',
        });
        strictEqual(handler.localPath('node:utils'), indexPath);
        deepStrictEqual(runSync(handler.resolve('./path', 'node:utils')), {
            specPath: 'node:utils/path',
            localPath: pathPath,
            fileKind: 'source',
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts node protocol: registered resolver bypasses cache filesystem lookup', () => {
    const root = makePosixTempDir('node-protocol-external');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const handler = new NodeHandler(createConfig({ cacheDir }));
        handler.registerResolver((bare) => bare === 'external' ? '/virtual/external.ts' : null);

        deepStrictEqual(runSync(handler.resolve('node:external', '/entry.ts')), {
            specPath: 'node:external',
            localPath: '/virtual/external.ts',
            fileKind: 'source',
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

for (const method of ['resolve', 'resolveAsync'] as const) {
    Deno.test(`cts node protocol: ${method} refreshes successful resolution after resolver registration`, async () => {
        const root = makePosixTempDir('node-protocol-registration-refresh');
        const cacheDir = joinPaths(root, 'cache');
        const cachedPath = writePolyfill(cacheDir, 'fs');
        const resolver = new ModuleResolver(createConfig({
            cacheDir, disableLock: true,
        }), root);
        try {
            const externalPath = joinPaths(root, 'virtual', 'fs.ts');
            const externalChild = joinPaths(root, 'virtual', 'child.ts');
            mkdirSync(join(root, 'virtual'), { recursive: true });
            writeFileSync(externalPath, 'export const external = true;\n');
            writeFileSync(externalChild, 'export const child = true;\n');
            strictEqual((await resolver[method]('node:fs', '/entry.ts')).localPath, cachedPath);
            resolver.registerNodeResolver(bare => bare === 'fs' ? externalPath : null);
            strictEqual((await resolver[method]('node:fs', '/entry.ts')).localPath, externalPath);
            strictEqual(resolver.getInfo('node:fs').localPath, externalPath);
            strictEqual((await resolver[method]('./child', 'node:fs')).localPath, externalChild);
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    Deno.test(`cts node protocol: ${method} invalidates aliased and node-parent requests`, async () => {
        const root = makePosixTempDir('node-protocol-registration-alias');
        const cacheDir = joinPaths(root, 'cache');
        const cachedPath = writePolyfill(cacheDir, 'fs');
        const cachedChild = writePolyfill(cacheDir, 'fs/child');
        const resolver = new ModuleResolver(createConfig({
            cacheDir, disableLock: true, importMap: { 'fs-alias': 'node:fs' },
        }), root);
        try {
            const externalDir = joinPaths(root, 'virtual');
            const externalPath = joinPaths(externalDir, 'fs.ts');
            const externalChild = joinPaths(externalDir, 'child.ts');
            mkdirSync(externalDir, { recursive: true });
            writeFileSync(externalPath, 'export const external = true;\n');
            writeFileSync(externalChild, 'export const child = true;\n');

            strictEqual((await resolver[method]('fs-alias', '/entry.ts')).localPath, cachedPath);
            strictEqual((await resolver[method]('./child', 'node:fs')).localPath, cachedChild);
            resolver.registerNodeResolver(bare => bare === 'fs' ? externalPath : null);
            strictEqual((await resolver[method]('fs-alias', '/entry.ts')).localPath, externalPath);
            strictEqual((await resolver[method]('./child', 'node:fs')).localPath, externalChild);
            const cachedParentChild = method === 'resolve'
                ? resolver.resolve('./child', 'node:fs', undefined, cachedPath).localPath
                : (await resolver.resolveAsync('./child', 'node:fs', undefined, undefined, cachedPath)).localPath;
            strictEqual(cachedParentChild, cachedChild);
            const newExternalDir = joinPaths(root, 'new-virtual');
            const newExternalPath = joinPaths(newExternalDir, 'fs.ts');
            const newExternalChild = joinPaths(newExternalDir, 'child.ts');
            const oldParentChild = joinPaths(externalDir, 'old-child.ts');
            mkdirSync(newExternalDir);
            writeFileSync(newExternalPath, 'export const external = "new";\n');
            writeFileSync(newExternalChild, 'export const child = "new";\n');
            writeFileSync(oldParentChild, 'export const child = true;\n');
            resolver.registerNodeResolver(bare => bare === 'fs' ? newExternalPath : null);
            strictEqual((await resolver[method]('./child', 'node:fs')).localPath, newExternalChild);
            const staleChild = method === 'resolve'
                ? resolver.resolve('./old-child', 'node:fs', undefined, externalPath).localPath
                : (await resolver.resolveAsync('./old-child', 'node:fs', undefined, undefined, externalPath)).localPath;
            strictEqual(staleChild, oldParentChild);
            resolver.registerRuntimeModule({
                specPath: 'node:fs',
                localPath: externalPath,
                fileKind: 'source',
                moduleId: 'node:fs:view',
            });
            strictEqual((await resolver[method]('./child', 'node:fs:view')).localPath, newExternalChild);
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    Deno.test(`cts node protocol: ${method} keeps in-flight results in their resolver epoch`, async () => {
        const root = makePosixTempDir('node-protocol-registration-race');
        const cacheDir = joinPaths(root, 'cache');
        const cachedPath = writePolyfill(cacheDir, 'fs');
        const externalPath = join(root, 'virtual', 'fs.ts');
        mkdirSync(join(root, 'virtual'), { recursive: true });
        writeFileSync(externalPath, 'export const external = true;\n');
        const resolver = new ModuleResolver(createConfig({ cacheDir, disableLock: true }), root);
        let swapped = false;
        try {
            resolver.registerNodeResolver(bare => {
                if (bare === 'fs' && !swapped) {
                    swapped = true;
                    resolver.registerNodeResolver(name => name === 'fs' ? externalPath : null);
                }
                return null;
            });

            strictEqual((await resolver[method]('node:fs', '/entry.ts')).localPath, cachedPath);
            strictEqual((await resolver[method]('node:fs', '/entry.ts')).localPath, externalPath);
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    Deno.test(`cts node protocol: ${method} retries a builtin after resolver registration`, async () => {
        const root = makePosixTempDir('node-protocol-registration-retry');
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(root, 'cache'), disableLock: true,
        }), root);
        try {
            await rejects(async () => resolver[method]('node:fs', '/entry.ts'), {
                code: 'ERR_UNKNOWN_BUILTIN_MODULE',
            });
            resolver.registerNodeResolver(bare => bare === 'fs' ? '/virtual/fs.ts' : null);
            strictEqual((await resolver[method]('node:fs', '/entry.ts')).localPath, '/virtual/fs.ts');
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
}

Deno.test('cts node protocol: trusts locked paths without cache-dir revalidation', () => {
    const root = makePosixTempDir('node-protocol-lock');
    try {
        const oldCache = joinPaths(root, 'old-cache');
        const newCache = joinPaths(root, 'new-cache');
        const oldPath = writePolyfill(oldCache, 'fs/utils');
        writePolyfill(newCache, 'fs/utils');

        const store = new LockStore(root, false);
        store.load();
        store.setModule({
            specPath: 'node:fs/utils',
            localPath: oldPath,
            format: 'esm',
            fileKind: 'source',
        });
        store.setSourceByKey('esm\0node:fs/utils\0/entry.ts\0', 'node:fs/utils');
        store.flush();
        store.close();

        const resolver = new ModuleResolver(createConfig({ cacheDir: newCache }), root, true);
        resolver.registerNodeResolver(bare => bare === 'fs/utils' ? joinPaths(root, 'external.ts') : null);
        strictEqual(resolver.resolve('node:fs/utils', '/entry.ts').localPath, oldPath);
        resolver.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
