import { deepStrictEqual, match, rejects, strictEqual, throws } from 'node:assert';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConfig } from '../../cts/src/config.ts';
import { ErrorKind } from '../../cts/src/errors.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { ModuleOperation, moduleRef, moduleViewRef, type ModuleInfo } from '../../cts/src/types.ts';
import { clearNegativeCache } from '../../cts/src/utils/io.ts';
import { canonicalizePath, joinPaths, toFileUrl } from '../../cts/src/utils/path.ts';
import { makePosixTempDir } from '../_helpers/temp.ts';

for (const method of ['resolve', 'resolveAsync'] as const) {
    Deno.test(`cts ${method}: frozen absolute entry is restored from the module lock`, async () => {
        const root = makePosixTempDir('resolver-absolute-cache');
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(root, 'cache'), frozen: true, ignoreScripts: true,
        }), root);
        try {
            const entry = canonicalizePath(joinPaths(root, 'entry.ts'));
            const locked: ModuleInfo = {
                specPath: toFileUrl(entry),
                localPath: entry,
                fileKind: 'source',
            };
            resolver.lockStore.setModule(locked);

            for (const specifier of [
                entry,
                locked.specPath.replace(/entry\.ts$/, '%65ntry.ts').replace(/^file:/, 'FILE:'),
                `${root}/./entry.ts`,
            ]) {
                deepStrictEqual(await resolver[method](specifier, `${root}/<entry>`), locked);
            }
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    Deno.test(`cts ${method}: source lock wins over local packages and canonical lock entries`, async () => {
        const root = makePosixTempDir('resolver-source-cache');
        const config = createConfig({
            cacheDir: joinPaths(root, 'cache'), cachedOnly: true, ignoreScripts: true,
        });
        let resolver = new ModuleResolver(config, root);
        try {
            const pkgDir = joinPaths(root, 'node_modules', 'cache-fixture');
            mkdirSync(pkgDir, { recursive: true });
            writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
                name: 'cache-fixture', version: '1.0.0', main: 'locked.js',
            }));
            writeFileSync(joinPaths(pkgDir, 'locked.js'), 'export default "locked";');
            writeFileSync(joinPaths(pkgDir, 'index.cjs'), 'module.exports = "local";');
            const request = 'npm:cache-fixture';
            const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
            const original = await resolver[method](request, parent);
            strictEqual(moduleRef(original), 'npm:cache-fixture@1.0.0/locked.js');
            const locked: ModuleInfo = {
                ...original,
                localPath: joinPaths(root, 'old-cache', 'missing.cjs'),
            };
            resolver.lockStore.setModule(locked);
            resolver.lockStore.setModule({ ...locked, specPath: request, localPath: 'wrong-canonical-hit.js' });
            resolver.flushLock();
            resolver.close();
            writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
                name: 'cache-fixture', version: '1.0.0', main: 'index.cjs',
            }));

            resolver = new ModuleResolver(config, root);
            resolver.clearFileResolutionCaches();
            strictEqual(resolver.resolveForInspection(request, parent).localPath, joinPaths(pkgDir, 'index.cjs'));
            const info = await resolver[method](request, parent);
            deepStrictEqual(info, locked);

            resolver.lockStore.setModule({ ...locked, localPath: 'new-lock-path.js' });
            strictEqual(await resolver[method](request, parent), info);
            strictEqual(await resolver[method](request, parent, {}), info);
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    Deno.test(`cts ${method}: frozen edges retain payload views and reject missing request profiles`, async () => {
        const root = makePosixTempDir('resolver-canonical-cache');
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(root, 'cache'), disableLock: true, frozen: true, ignoreScripts: true,
        }), root);
        try {
            const parent = joinPaths(root, 'entry.ts');
            const locked: ModuleInfo = {
                specPath: 'https://example.test/locked.js',
                localPath: joinPaths(root, 'missing.cjs'),
                fileKind: 'source',
            };
            const request = { operation: ModuleOperation.StaticImport, occurrence: 0 };
            const textRequest = { ...request, type: 'text' };
            const jsonRequest = { ...request, type: 'json' };
            resolver.lockStore.setModule(locked);
            for (const [attributes, childSpecPath] of [
                [request, locked.specPath],
                [textRequest, moduleViewRef(locked.specPath, 'text')],
            ] as const) {
                resolver.lockStore.setResolvedImportEdge({
                    parentSpecPath: parent,
                    specifier: locked.specPath,
                    operation: attributes.operation,
                    occurrence: attributes.occurrence,
                    ...resolver.profileForRequest(attributes),
                    childSpecPath,
                });
            }
            const info = await resolver[method](locked.specPath, parent, request);
            deepStrictEqual(info, locked);
            const text = await resolver[method](locked.specPath, parent, textRequest);
            deepStrictEqual(text, {
                ...locked, fileKind: 'text', moduleId: moduleViewRef(locked.specPath, 'text'),
            });
            deepStrictEqual(await resolver[method](locked.specPath, parent, request), info);
            for (const attributes of [jsonRequest, { ...request, operation: ModuleOperation.Require }]) {
                await rejects(async () => resolver[method](locked.specPath, parent, attributes), {
                    kind: ErrorKind.LockFrozen,
                });
            }
            resolver.lockStore.setResolvedImportEdge({
                parentSpecPath: parent,
                specifier: locked.specPath,
                ...request,
                ...resolver.profileForRequest(jsonRequest),
                childSpecPath: locked.specPath,
            });
            await rejects(async () => resolver[method](locked.specPath, parent, jsonRequest), {
                code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
            });
            await rejects(async () => resolver[method]('https://example.test/missing.js', parent, request), {
                kind: ErrorKind.LockFrozen,
            });
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
}

Deno.test('cts resolver: inspection bypasses prior execution request cache hits', async () => {
    for (const method of ['resolve', 'resolveAsync'] as const) {
        const root = makePosixTempDir(`resolver-inspection-exact-${method}`);
        const config = createConfig({
            cacheDir: joinPaths(root, 'cache'), cachedOnly: true, ignoreScripts: true,
        });
        const resolver = new ModuleResolver(config, root);
        try {
            const pkgDir = joinPaths(root, 'node_modules', 'inspection-fixture');
            const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
            const request = 'npm:inspection-fixture';
            mkdirSync(pkgDir, { recursive: true });
            writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
                name: 'inspection-fixture', version: '1.0.0', main: 'first.js',
            }));
            writeFileSync(joinPaths(pkgDir, 'first.js'), 'export default "first";');
            writeFileSync(joinPaths(pkgDir, 'second.js'), 'export default "second";');

            strictEqual((await resolver[method](request, parent)).localPath, joinPaths(pkgDir, 'first.js'));
            writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
                name: 'inspection-fixture', version: '1.0.0', main: 'second.js',
            }));
            resolver.clearFileResolutionCaches();
            const inspected = method === 'resolve'
                ? resolver.resolveForInspection(request, parent)
                : await resolver.resolveAsync(request, parent, { inspect: true });
            strictEqual(inspected.localPath, joinPaths(pkgDir, 'second.js'));
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
});

Deno.test('cts data lock targets restore source locations without rewriting pins', async () => {
    for (const method of ['resolve', 'resolveAsync'] as const) {
        const root = makePosixTempDir(`resolver-data-lock-${method}`);
        const cacheDir = joinPaths(root, 'cache');
        const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
        const alias = 'locked-payload';
        const target = 'data:APPLICATION/JSON,%7B%22value%22%3A%22%F0%9F%98%80%23%22%7D#ignored%FF';
        const source = '{"value":"😀#"}';
        const legacyPath = joinPaths(cacheDir, 'data', '12345678.bin');
        const locked: ModuleInfo = { specPath: target, localPath: legacyPath, fileKind: 'binary' };
        const textRequest = { operation: ModuleOperation.StaticImport, occurrence: 0, type: 'text' };
        const textView = moduleViewRef(target, 'text');
        let config = createConfig({
            cacheDir, cachedOnly: true, ignoreScripts: true, importMap: { [alias]: target },
        });
        let resolver = new ModuleResolver(config, root);
        try {
            const seeded = await resolver[method](alias, parent);
            mkdirSync(joinPaths(cacheDir, 'data'), { recursive: true });
            writeFileSync(legacyPath, 'wrong legacy payload');
            resolver.lockStore.setModule(locked);
            resolver.lockStore.setResolvedImportEdge({
                parentSpecPath: parent,
                specifier: alias,
                operation: textRequest.operation,
                occurrence: textRequest.occurrence,
                ...resolver.profileForRequest(textRequest),
                childSpecPath: textView,
            });
            resolver.flushLock();
            resolver.close();
            rmSync(seeded.localPath);

            config = createConfig({
                cacheDir, cachedOnly: true, ignoreScripts: true,
                importMap: { [alias]: 'https://example.test/replacement.json' },
            });
            resolver = new ModuleResolver(config, root);
            const restored = resolver.getInfo(target);
            match(restored.localPath, /\/data\/[a-f0-9]{64}\.json$/);
            deepStrictEqual(restored, { ...locked, localPath: restored.localPath, fileKind: 'json' });
            strictEqual(readFileSync(restored.localPath, 'utf8'), source);
            deepStrictEqual(await resolver[method](target, parent), restored);
            deepStrictEqual(await resolver[method](alias, parent), restored);

            config.frozen = true;
            const text = await resolver[method](alias, parent, textRequest);
            deepStrictEqual(text, { ...restored, fileKind: 'text', moduleId: textView });
            strictEqual(readFileSync(text.localPath, 'utf8'), source);
            deepStrictEqual(resolver.lockStore.getModule(target), locked);
            strictEqual(readFileSync(legacyPath, 'utf8'), 'wrong legacy payload');
            resolver.flushLock();
            resolver.close();

            rmSync(restored.localPath);
            resolver = new ModuleResolver(config, root, true);
            const textFirst = await resolver[method](alias, parent, textRequest);
            deepStrictEqual(textFirst, text);
            deepStrictEqual(resolver.getInfo(target), restored);
            strictEqual(readFileSync(textFirst.localPath, 'utf8'), source);
            deepStrictEqual(resolver.lockStore.getModule(target), locked);
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
});

Deno.test('cts resolver: lifecycle-created files can be resolved after miss caches clear', async () => {
    const root = makePosixTempDir('resolver-generated-file-retry');
    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'), disableLock: true, ignoreScripts: true,
    }), root);
    const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
    const target = canonicalizePath(joinPaths(root, 'generated.ts'));
    try {
        writeFileSync(parent, '');
        let failure: Error | undefined;
        await rejects(resolver.resolveAsync('./generated.ts', parent), error => {
            strictEqual(error instanceof Error, true);
            failure = error as Error;
            strictEqual(failure.kind, ErrorKind.FileNotFound);
            strictEqual(Reflect.get(failure, 'code'), 'ENOENT');
            match(failure.message, /Cannot resolve "\.\/generated\.ts" from/);
            strictEqual(failure.message.includes(parent), true);
            return true;
        });
        const message = failure!.message;
        throws(() => resolver.resolve('./generated.ts', parent), error => error === failure);
        await rejects(resolver.resolveAsync('./generated.ts', parent), error => error === failure);
        strictEqual(failure!.message, message);

        writeFileSync(target, 'export default 1;');
        resolver.clearFileResolutionCaches();

        const resolved = await resolver.resolveAsync('./generated.ts', parent);
        strictEqual(resolved.localPath, target);
    } finally {
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver: inspection misses do not survive a later successful resolve', () => {
    const root = makePosixTempDir('resolver-inspection-miss');
    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'), disableLock: true, ignoreScripts: true,
    }), root);
    const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
    const target = canonicalizePath(joinPaths(root, 'generated.ts'));
    try {
        writeFileSync(parent, '');
        throws(() => resolver.resolveForInspection('./generated.ts', parent), {
            kind: ErrorKind.FileNotFound,
            code: 'ENOENT',
        });

        writeFileSync(target, 'export default 1;');
        clearNegativeCache();
        strictEqual(resolver.resolve('./generated.ts', parent).localPath, target);
        strictEqual(resolver.resolveForInspection('./generated.ts', parent).localPath, target);
    } finally {
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});

for (const method of ['resolve', 'resolveAsync'] as const) {
    Deno.test(`cts ${method}: local paths keep source identity across request operations`, async () => {
        const root = makePosixTempDir('resolver-local-operations');
        const baseUrl = joinPaths(root, 'src');
        const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
        const relative = canonicalizePath(joinPaths(root, 'relative.js'));
        const absolute = canonicalizePath(joinPaths(root, 'absolute.js'));
        const alias = canonicalizePath(joinPaths(baseUrl, 'aliased.js'));
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(root, 'cache'),
            disableLock: true,
            baseUrl,
            pathAliases: { '@alias/*': ['./*'] },
        }), root);
        try {
            writeFileSync(parent, '');
            writeFileSync(relative, 'module.exports = 1;');
            writeFileSync(absolute, 'module.exports = 2;');
            mkdirSync(baseUrl, { recursive: true });
            writeFileSync(alias, 'module.exports = 3;');
            const directory = joinPaths(baseUrl, 'directory');
            const chosen = joinPaths(directory, 'chosen.ts');
            mkdirSync(directory);
            writeFileSync(joinPaths(directory, 'package.json'), JSON.stringify({
                main: './chosen', module: './wrong.js', exports: './wrong.js',
            }));
            writeFileSync(chosen, 'export const value = 4;');
            writeFileSync(joinPaths(directory, 'chosen.js'), 'module.exports = 5;');
            writeFileSync(joinPaths(directory, 'index.js'), 'module.exports = 6;');
            const literalDirectory = joinPaths(baseUrl, 'literal%2Fdir');
            mkdirSync(literalDirectory);
            writeFileSync(joinPaths(literalDirectory, 'index.js'), 'module.exports = 7;');

            for (const [specifier, expectedPath] of [
                ['./relative.js', relative],
                [absolute, absolute],
                ['@alias/aliased.js', alias],
                ['./src/directory', chosen],
                [directory, chosen],
                ['@alias/directory', chosen],
                ['@alias/literal%2Fdir', joinPaths(literalDirectory, 'index.js')],
            ]) {
                for (const operation of [ModuleOperation.StaticImport, ModuleOperation.DynamicImport, ModuleOperation.Require]) {
                    const request = { operation };
                    const info = await resolver[method](specifier, parent, request);
                    strictEqual(moduleRef(info), toFileUrl(expectedPath));
                    strictEqual(info.localPath, expectedPath);
                    strictEqual(info.fileKind, 'source');
                    strictEqual(await resolver[method](specifier, parent, request), info);
                }
            }
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
}

Deno.test('cts resolver: lifecycle retry clears local npm package misses', async () => {
    const root = makePosixTempDir('resolver-local-npm-retry');
    const config = createConfig({
        cacheDir: joinPaths(root, 'cache'), disableLock: true, cachedOnly: true, ignoreScripts: true,
    });
    const resolver = new ModuleResolver(config, root);
    const parent = canonicalizePath(joinPaths(root, 'entry.ts'));
    const pkgDir = joinPaths(root, 'node_modules', 'lifecycle-local-fixture');
    const index = joinPaths(pkgDir, 'index.js');
    try {
        writeFileSync(parent, '');
        mkdirSync(pkgDir, { recursive: true });
        await rejects(resolver.resolveAsync('lifecycle-local-fixture', parent), {
            kind: ErrorKind.ModuleNotFound,
        });

        writeFileSync(index, 'module.exports = 1;');
        writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
            name: 'lifecycle-local-fixture', version: '1.0.0', main: 'index.js', type: 'commonjs',
        }));

        resolver.clearFileResolutionCaches();
        const resolved = await resolver.resolveAsync('lifecycle-local-fixture', parent);
        strictEqual(resolved.localPath, index);
        strictEqual(moduleRef(resolved), 'npm:lifecycle-local-fixture@1.0.0/index.js');
        strictEqual(resolved.fileKind, 'source');
        config.frozen = true;
        await rejects(resolver.resolveAsync('lifecycle-local-fixture', parent), {
            kind: ErrorKind.LockFrozen,
        });
    } finally {
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});
