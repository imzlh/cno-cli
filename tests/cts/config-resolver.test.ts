import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { makePosixTempDir, withPosixTempDir } from '../_helpers/temp';
import { createConfig, parseSize, loadConfigFile } from '../../cts/src/config.ts';
import { err, ErrorKind, formatError, TransformError } from '../../cts/src/errors.ts';
import { runSync, StepType } from '../../cts/src/flow.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { applyAttrType, guessFileKind, isTypeDecl, validateAttrType } from '../../cts/src/resolve/protocols/base.ts';
import { DataHandler } from '../../cts/src/resolve/protocols/data.ts';
import { NpmHandler } from '../../cts/src/resolve/protocols/npm.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { ModuleOperation, moduleRef, moduleViewRef } from '../../cts/src/types.ts';
import { dirname, joinPaths, moduleExtension, parentDirKey, toFileUrl } from '../../cts/src/utils/path.ts';

/**
 * A ModuleResolver owns a SQLite handle on cts.lock. SQLite opens through its
 * own Win32 VFS, which does not set FILE_SHARE_DELETE, so the lock dir cannot
 * be removed while the handle is live — teardown must close first.
 */
function closeResolverQuietly(resolver: ModuleResolver | null): void {
    try {
        resolver?.close();
    } catch {}
}

function decodeBytes(data: Uint8Array | ArrayBuffer): string {
    return decodeUtf8(new Uint8Array(data));
}

function directorySymlinkUnavailableReason(): string | undefined {
    const root = makePosixTempDir('config-symlink-probe');
    const target = joinPaths(root, 'target');
    mkdirSync(target);
    try {
        symlinkSync(target, joinPaths(root, 'link'), 'dir');
        return undefined;
    } catch (error) {
        const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
            return `directory symlink creation is unavailable (${String(code)})`;
        }
        throw error;
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const directorySymlinkUnavailable = directorySymlinkUnavailableReason();

Deno.test('cts config: parseSize accepts common units and rejects malformed values', () => {
    strictEqual(parseSize(undefined), undefined);
    strictEqual(parseSize('512'), 512);
    strictEqual(parseSize('1.5KB'), 1536);
    strictEqual(parseSize('2 MB'), 2 * 1024 * 1024);
    strictEqual(parseSize('1GB'), 1024 ** 3);
    throws(() => parseSize('large'), /Invalid size/);
});

Deno.test('cts config: loadConfigFile merges tsconfig deno import maps and package cts mode', () => withPosixTempDir('load-config', root => {
    const subdir = joinPaths(root, 'src', 'nested');
    mkdirSync(join(root, 'src', 'nested'), { recursive: true });
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            baseUrl: './src',
            paths: { '@ts/*': ['./ts/*'] },
            jsx: 'react-jsxdev',
            jsxImportSource: 'preact',
            jsxFactory: 'h',
            jsxFragmentFactory: 'Fragment',
        },
    }));
    writeFileSync(join(root, 'import_map.json'), JSON.stringify({
        imports: {
            'mapped/': './mapped/',
            '#private': './private.ts',
            ignored: { target: './bad.ts' },
        },
    }));
    writeFileSync(join(root, 'deno.jsonc'), `{
            "imports": {
                "std/": "https://deno.land/std/",
                "#internal": "./internal.ts",
                "bad": { "not": "string" }
            },
            "importMap": "./import_map.json",
            "compilerOptions": {
                "paths": { "@deno/*": ["./deno/*"] }
            }
        }`);
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        imports: {
            'pkg-alias': './pkg.ts',
            '#pkg-private': './private.ts',
        },
        cts: { nodeModulesMode: 'soft' },
    }));

    const cfg = loadConfigFile(subdir);
    strictEqual(cfg.baseUrl, joinPaths(root, './src'));
    strictEqual(cfg.jsx, 'react-jsxdev');
    strictEqual(cfg.jsxImportSource, 'preact');
    strictEqual(cfg.jsxPragma, 'h');
    strictEqual(cfg.jsxFragmentPragma, 'Fragment');
    deepStrictEqual(cfg.pathAliases, {
        '@ts/*': ['./ts/*'],
        '@deno/*': ['./deno/*'],
    });
    deepStrictEqual(cfg.importMap, {
        'pkg-alias': joinPaths(root, 'pkg.ts'),
        'std/': 'https://deno.land/std/',
        'mapped/': joinPaths(root, 'mapped/'),
    });
    strictEqual(cfg.nodeModulesMode, 'soft');
}));

Deno.test('cts config: explicit config path is loaded without nearest-file fallback', () => withPosixTempDir('explicit-config', root => {
    const configDir = joinPaths(root, 'config');
    const sourceDir = joinPaths(root, 'source');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(configDir, 'custom.json'), JSON.stringify({
        imports: { custom: './custom.ts' },
        compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' },
    }));
    writeFileSync(join(configDir, 'custom.ts'), 'export const value = 1;\n');
    writeFileSync(join(sourceDir, 'deno.json'), JSON.stringify({ imports: { nearest: './nearest.ts' } }));

    const cfg = loadConfigFile(sourceDir, join(configDir, 'custom.json'));
    strictEqual(cfg.importMap?.custom, joinPaths(configDir, 'custom.ts'));
    strictEqual(cfg.importMap?.nearest, undefined);
    strictEqual(cfg.jsx, 'react-jsx');
    strictEqual(cfg.jsxImportSource, 'preact');
}));

Deno.test('cts config: explicit config read and parse failures are reported', () => withPosixTempDir('explicit-config-errors', root => {
    const missingPath = join(root, 'missing.json');
    throws(() => loadConfigFile(root, missingPath), /Failed to read config file/);

    const malformedPath = join(root, 'malformed.json');
    writeFileSync(malformedPath, '{ invalid json');
    throws(() => loadConfigFile(root, malformedPath), /Failed to parse config file/);
}));

Deno.test('cts config: explicit config overrides Deno settings but retains TypeScript and package settings', () => withPosixTempDir('explicit-config-merge', root => {
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            baseUrl: './src',
            paths: { '@ts/*': ['./types/*'] },
            jsx: 'preserve',
        },
    }));
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        imports: { 'package-only': './package.ts', override: './package.ts' },
        cts: { nodeModulesMode: 'hard' },
    }));
    writeFileSync(join(root, 'deno.json'), JSON.stringify({
        imports: { 'deno-only': './deno.ts', override: './deno.ts' },
    }));
    writeFileSync(join(root, 'custom.json'), JSON.stringify({
        imports: { 'explicit-only': './explicit.ts', override: './explicit.ts' },
        compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' },
    }));

    const cfg = loadConfigFile(root, join(root, 'custom.json'));
    strictEqual(cfg.jsx, 'react-jsx');
    strictEqual(cfg.jsxImportSource, 'preact');
    strictEqual(cfg.baseUrl, joinPaths(root, './src'));
    deepStrictEqual(cfg.pathAliases, { '@ts/*': ['./types/*'] });
    deepStrictEqual(cfg.importMap, {
        'package-only': joinPaths(root, 'package.ts'),
        'explicit-only': joinPaths(root, 'explicit.ts'),
        override: joinPaths(root, 'explicit.ts'),
    });
    strictEqual(cfg.nodeModulesMode, 'hard');
}));

Deno.test('cts config: preserves special-key import maps, scopes, and path aliases', () => withPosixTempDir('config-special-keys', root => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'global.ts'), 'export const source = "global";\n');
    writeFileSync(join(root, 'scoped.ts'), 'export const source = "scoped";\n');
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { paths: { ['__proto__']: ['./aliases.ts'] } },
    }));
    writeFileSync(join(root, 'deno.json'), JSON.stringify({
        imports: { ['__proto__']: './global.ts' },
        scopes: {
            './src/': { ['__proto__']: './scoped.ts' },
            ['__proto__']: { scoped: './scope.ts' },
        },
    }));
    const config = loadConfigFile(joinPaths(root, 'src'));

    strictEqual(Object.hasOwn(config.importMap ?? {}, '__proto__'), true);
    strictEqual(config.importMap?.['__proto__'], joinPaths(root, 'global.ts'));
    strictEqual(Object.hasOwn(config.importMapScopes ?? {}, '__proto__'), true);
    strictEqual(Object.hasOwn(config.importMapScopes?.[`${toFileUrl(joinPaths(root, 'src'))}/`] ?? {}, '__proto__'), true);
    strictEqual(Object.hasOwn(config.pathAliases ?? {}, '__proto__'), true);
    deepStrictEqual(config.pathAliases?.['__proto__'], ['./aliases.ts']);

    let resolver: ModuleResolver | null = null;
    try {
        resolver = new ModuleResolver(createConfig({
            ...config,
            cacheDir: joinPaths(root, 'cache'),
            disableLock: true,
            enableOxc: false,
            silent: true,
        }), root, true);
        strictEqual(resolver.resolve('__proto__', joinPaths(root, 'entry.ts')).localPath, joinPaths(root, 'global.ts'));
        strictEqual(resolver.resolve('__proto__', joinPaths(root, 'src', 'entry.ts')).localPath, joinPaths(root, 'scoped.ts'));
    } finally {
        closeResolverQuietly(resolver);
    }
}));

Deno.test('cts config: external import map targets resolve from the map file', () => withPosixTempDir('external-import-map-base', root => {
    const mapDir = joinPaths(root, 'config', 'maps');
    const target = joinPaths(mapDir, 'targets', 'dep.ts');
    mkdirSync(join(mapDir, 'targets'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'deno.json'), JSON.stringify({
        importMap: './config/maps/import_map.json',
    }));
    writeFileSync(join(mapDir, 'import_map.json'), JSON.stringify({
        imports: { dep: './targets/dep.ts' },
    }));
    writeFileSync(target, 'export const value = 1;\n');

    const fileCfg = loadConfigFile(joinPaths(root, 'src'));
    strictEqual(fileCfg.importMap?.dep, target);

    const resolver = new ModuleResolver(createConfig({
        ...fileCfg,
        cacheDir: joinPaths(root, 'cache'),
        disableLock: true,
        enableOxc: false,
        silent: true,
    }), root, true);
    const info = resolver.resolve('dep', joinPaths(root, 'src', 'entry.ts'));
    strictEqual(info.localPath, target);
}));

Deno.test('cts resolver: suffix identities preserve physical parents and canonical lock keys', async () => {
    const root = makePosixTempDir('import-map-suffix');
    let resolver: ModuleResolver | null = null;
    try {
        const mapDir = joinPaths(root, 'config');
        const target = joinPaths(mapDir, 'targets', 'dep.ts');
        const literalPath = `${target}#view`;
        const parent = joinPaths(root, 'entry.ts');
        const child = joinPaths(mapDir, 'targets', 'child.ts');
        const coldChild = joinPaths(mapDir, 'targets', 'cold-child.ts');
        const suffix = '?redirect=./nested/../../../../elsewhere#fragment/part';
        const hash = '#nested/part';
        mkdirSync(join(mapDir, 'targets'), { recursive: true });
        writeFileSync(join(root, 'deno.json'), JSON.stringify({ importMap: './config/import_map.json' }));
        writeFileSync(join(mapDir, 'import_map.json'), JSON.stringify({
            imports: {
                exact: `./targets/dep.ts${suffix}`,
                view: './targets/dep.ts#view',
                'prefix/': './targets/',
            },
        }));
        writeFileSync(target, 'export const value = 1;\n');
        writeFileSync(literalPath, 'export const value = "literal";\n');
        writeFileSync(child, 'export const value = 2;\n');
        writeFileSync(coldChild, 'export const value = 3;\n');
        const pkgDir = joinPaths(mapDir, 'targets', 'node_modules', 'suffix-child');
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
            name: 'suffix-child', version: '1.0.0', exports: './index.js',
        }));
        writeFileSync(joinPaths(pkgDir, 'index.js'), 'export const value = 4;\n');

        const config = createConfig({
            ...loadConfigFile(root),
            cacheDir: joinPaths(root, 'cache'),
            cachedOnly: true,
            ignoreScripts: true,
            enableOxc: false,
            silent: true,
        });
        resolver = new ModuleResolver(config, root);
        const literal = resolver.resolve(literalPath, parent);
        strictEqual(literal.localPath, literalPath);
        strictEqual(literal.specPath, toFileUrl(literalPath));
        const view = resolver.resolve('view', parent);
        strictEqual(view.localPath, target);
        strictEqual(view.specPath, `${toFileUrl(target)}#view`);
        const exact = resolver.resolve('exact', parent);
        const prefix = await resolver.resolveAsync(
            `prefix/dep.ts${hash}`,
            parent,
        );

        strictEqual(exact.localPath, target);
        strictEqual(exact.specPath, `${toFileUrl(target)}${suffix}`);
        strictEqual(prefix.localPath, target);
        strictEqual(prefix.specPath, `${toFileUrl(target)}${hash}`);
        const resolvedChild = resolver.resolve('./child.ts', exact.specPath);
        strictEqual(resolvedChild.localPath, child);
        strictEqual((await resolver.resolveAsync('./child.ts', prefix.specPath)).localPath, child);
        strictEqual(resolver.resolve('suffix-child', exact.specPath).localPath, joinPaths(pkgDir, 'index.js'));
        strictEqual(resolver.resolveForInspection('./child.ts', exact.specPath).localPath, child);
        strictEqual(resolver.resolve('./child.ts', exact.specPath), resolvedChild);

        for (const name of Deno.build.os === 'windows' ? ['#literal'] : ['#literal', '?literal']) {
            const literalDir = joinPaths(mapDir, name);
            const literalParent = joinPaths(literalDir, 'parent.ts');
            const literalChild = joinPaths(literalDir, 'child.ts');
            mkdirSync(literalDir, { recursive: true });
            writeFileSync(literalParent, 'export {};\n');
            writeFileSync(literalChild, 'export {};\n');
            strictEqual(resolver.resolve(literalParent, target).localPath, literalParent);
            strictEqual(resolver.resolve('./child.ts', literalParent).localPath, literalChild);
            const urlParent = resolver.resolve(`${toFileUrl(literalParent)}${suffix}`, target);
            strictEqual(resolver.resolve('./child.ts', urlParent.specPath).localPath, literalChild);
        }

        const profile = resolver.profileForRequest();
        for (const [parentSpecPath, specifier, childSpecPath] of [
            [exact.specPath, './child.ts', resolvedChild.specPath],
            [parent, 'view', view.specPath],
            [parent, literalPath, literal.specPath],
        ]) {
            resolver.lockStore.setResolvedImportEdge({
                parentSpecPath, specifier, childSpecPath, occurrence: 0,
                operation: ModuleOperation.StaticImport, ...profile,
            });
        }
        resolver.flushLock();
        resolver.close();
        rmSync(target);
        rmSync(literalPath);
        resolver = new ModuleResolver(config, root, true);
        const coldParent = joinPaths(root, 'cold.ts');
        deepStrictEqual(resolver.resolve('view', coldParent), view);
        deepStrictEqual(resolver.resolve(literalPath, coldParent), literal);
        strictEqual(resolver.resolve('./cold-child.ts', exact.specPath).localPath, coldChild);
        config.frozen = true;
        deepStrictEqual(resolver.resolve('view', parent), view);
        deepStrictEqual(resolver.resolve(literalPath, parent), literal);
        strictEqual(resolver.resolve('./child.ts', exact.specPath).localPath, child);
        throws(() => resolver!.resolve('./child.ts', target), (error: Error) => error.kind === ErrorKind.LockFrozen);
    } finally {
        closeResolverQuietly(resolver);
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver: import map scopes use longest parent match with global fallback', () => withPosixTempDir('import-map-scopes', root => {
    mkdirSync(join(root, 'src', 'nested'), { recursive: true });
    writeFileSync(join(root, 'deno.json'), JSON.stringify({
        imports: {
            dep: './global.ts',
            fallback: './global-fallback.ts',
        },
        scopes: {
            './src/': {
                dep: './scoped.ts',
                'outer-only': './outer.ts',
            },
            './src/nested/': { dep: './nested.ts' },
            './src/nested/parent.ts?redirect=./nested/../../../../outside#tail': { scoped: './outer.ts' },
            './src/%23literal/': { dep: './outer.ts' },
            '.\\backslash\\': { dep: './outer.ts' },
        },
    }));
    writeFileSync(join(root, 'global.ts'), 'export const source = "global";\n');
    writeFileSync(join(root, 'global-fallback.ts'), 'export const source = "fallback";\n');
    writeFileSync(join(root, 'scoped.ts'), 'export const source = "scoped";\n');
    writeFileSync(join(root, 'nested.ts'), 'export const source = "nested";\n');
    writeFileSync(join(root, 'outer.ts'), 'export const source = "outer";\n');
    writeFileSync(join(root, 'src', 'nested', 'parent.ts'), 'export {};\n');

    const fileCfg = loadConfigFile(joinPaths(root, 'src', 'nested'));
    const resolver = new ModuleResolver(createConfig({
        ...fileCfg,
        cacheDir: joinPaths(root, 'cache'),
        disableLock: true,
        enableOxc: false,
        silent: true,
    }), root, true);

    strictEqual(
        resolver.resolve('dep', joinPaths(root, 'src', 'entry.ts')).localPath,
        joinPaths(root, 'scoped.ts'),
    );
    strictEqual(
        resolver.resolve('dep', `file://${joinPaths(root, 'src', 'nested', 'entry.ts')}`).localPath,
        joinPaths(root, 'nested.ts'),
    );
    const suffixedParent = resolver.resolve(
        './src/nested/parent.ts?redirect=./nested/../../../../outside#tail',
        joinPaths(root, 'entry.ts'),
    );
    strictEqual(resolver.resolve('dep', suffixedParent.specPath).localPath, joinPaths(root, 'nested.ts'));
    strictEqual(resolver.resolve('scoped', suffixedParent.specPath).localPath, joinPaths(root, 'outer.ts'));
    strictEqual(resolver.resolve('dep', toFileUrl(joinPaths(root, 'src', '#literal', 'entry.ts'))).localPath,
        joinPaths(root, 'outer.ts'));
    strictEqual(resolver.resolve('dep', toFileUrl(joinPaths(root, 'backslash', 'entry.ts'))).localPath,
        joinPaths(root, 'outer.ts'));
    strictEqual(resolver.resolve('dep', toFileUrl(joinPaths(root, 'backslash-other', 'entry.ts'))).localPath,
        joinPaths(root, 'global.ts'));
    strictEqual(
        resolver.resolve('fallback', joinPaths(root, 'src', 'nested', 'entry.ts')).localPath,
        joinPaths(root, 'global-fallback.ts'),
    );
    strictEqual(
        resolver.resolve('outer-only', joinPaths(root, 'src', 'nested', 'entry.ts')).localPath,
        joinPaths(root, 'outer.ts'),
    );
    strictEqual(
        resolver.resolve('dep', joinPaths(root, 'outside.ts')).localPath,
        joinPaths(root, 'global.ts'),
    );
}));

Deno.test('cts resolver: package subpaths use request operations for extension and index lookup', () => withPosixTempDir('resolver-operation-package-subpath', root => {
    const pkgDir = join(root, 'node_modules', 'package');
    mkdirSync(join(pkgDir, 'dir'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'package', version: '1.0.0', type: 'module' }));
    writeFileSync(join(pkgDir, 'module.js'), 'export const value = 1;\n');
    writeFileSync(join(pkgDir, 'esm.mjs'), 'export const value = 2;\n');
    writeFileSync(join(pkgDir, 'commonjs.cjs'), 'module.exports.value = 3;\n');
    writeFileSync(join(pkgDir, 'dir', 'index.js'), 'export default 4;\n');
    writeFileSync(join(pkgDir, 'extensionless'), 'module.exports.value = 5;\n');

    const resolver = new ModuleResolver(createConfig({ cacheDir: joinPaths(root, '.cache') }), root, true);
    const parent = joinPaths(root, 'entry.mjs');
    const importOptions = { operation: ModuleOperation.StaticImport };
    const requireOptions = { operation: ModuleOperation.Require };

    throws(() => resolver.resolve('package/module2', parent, importOptions), /Cannot resolve "module2"/);
    throws(() => resolver.resolve('package/module', parent, importOptions), /Cannot resolve "module"/);
    throws(() => resolver.resolve('package/esm', parent, importOptions), /Cannot resolve "esm"/);
    throws(() => resolver.resolve('package/commonjs', parent, importOptions), /Cannot resolve "commonjs"/);
    throws(() => resolver.resolve('package/dir', parent, importOptions), /Cannot resolve "dir"/);

    const exact = resolver.resolve('package/extensionless', parent, importOptions);
    strictEqual(exact.localPath, joinPaths(pkgDir, 'extensionless'));
    strictEqual(exact.fileKind, 'source');
    strictEqual(moduleRef(exact), 'npm:package@1.0.0/extensionless');

    strictEqual(resolver.resolve('package/module', parent, requireOptions).localPath, joinPaths(pkgDir, 'module.js'));
    strictEqual(resolver.resolve('package/dir', parent, requireOptions).localPath, joinPaths(pkgDir, 'dir', 'index.js'));
}));

Deno.test('cts resolver: unversioned local packages without manifests keep file identity', () => withPosixTempDir('resolver-no-manifest', root => {
    const nestedPackage = joinPaths(root, 'nested', 'node_modules', '@scope', 'local');
    const localPackage = joinPaths(root, 'node_modules', '@scope', 'local');
    mkdirSync(joinPaths(nestedPackage, 'index.js'), { recursive: true });
    mkdirSync(joinPaths(localPackage, 'subdir'), { recursive: true });
    writeFileSync(joinPaths(root, 'package.json'), '{"name":"project","version":"1.0.0"}');
    writeFileSync(joinPaths(dirname(localPackage), 'package.json'), '{"name":"scope"}');
    writeFileSync(joinPaths(localPackage, 'index.js'), '');
    writeFileSync(joinPaths(localPackage, 'feature.js'), '');
    writeFileSync(joinPaths(nestedPackage, 'feature.js'), '');
    writeFileSync(joinPaths(localPackage, 'subdir', 'index.js'), '');
    const near = joinPaths(root, 'nested', 'node_modules', 'near');
    const far = joinPaths(root, 'node_modules', 'near');
    mkdirSync(near, { recursive: true });
    mkdirSync(far, { recursive: true });
    writeFileSync(joinPaths(near, 'index.js'), '');
    writeFileSync(joinPaths(far, 'package.json'), '{');

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        disableLock: true,
        silent: true,
        cachedOnly: true,
    }), root, true);
    try {
        const parent = joinPaths(root, 'entry.ts');
        const nested = joinPaths(root, 'nested', 'entry.ts');
        const requireOptions = { operation: ModuleOperation.Require };
        strictEqual(resolver.resolve('near', nested).localPath, joinPaths(near, 'index.js'));
        throws(() => resolver.resolve('near', parent), { code: 'ERR_INVALID_PACKAGE_CONFIG' });
        const entry = resolver.resolve('@scope/local', nested);
        strictEqual(entry.specPath, toFileUrl(joinPaths(localPackage, 'index.js')));
        strictEqual(resolver.resolve('./node_modules/@scope/local/index.js', parent).specPath, entry.specPath);
        strictEqual(resolver.resolve('@scope/local/feature.js', parent).localPath, joinPaths(localPackage, 'feature.js'));
        strictEqual(resolver.resolve('@scope/local/feature.js', nested).localPath, joinPaths(nestedPackage, 'feature.js'));
        strictEqual(resolver.resolve('@scope/local/subdir', nested, requireOptions).localPath, joinPaths(localPackage, 'subdir', 'index.js'));
        for (const spec of ['npm:@scope/local', '@scope/local@latest', '@scope/local@1.0.0']) {
            throws(() => resolver.resolve(spec, parent), /cache|not found/i);
        }
    } finally {
        resolver.close();
    }
}));

Deno.test('cts path: parentDirKey collapses same-dir file parents', () => {
    strictEqual(parentDirKey('/proj/a.js'), '/proj');
    strictEqual(parentDirKey('/proj/b.js'), '/proj');
    strictEqual(parentDirKey('file:///proj/a.js'), '/proj');
    strictEqual(parentDirKey('file:///proj/b.js?x=1'), '/proj');
    // Scheme parents without a real path segment stay intact (dirname would be '.').
    strictEqual(parentDirKey('npm:pkg@1.0.0'), 'npm:pkg@1.0.0');
    strictEqual(parentDirKey('npm:pkg@1.0.0/mod.js'), 'npm:pkg@1.0.0');
});

Deno.test('cts resolver: same-dir parents retain their own repeated request cache', () => withPosixTempDir('exact-resolve-cache', root => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'util.js'), 'export const u = 1;\n');
    writeFileSync(join(root, 'a.js'), "import './util.js';\n");
    writeFileSync(join(root, 'b.js'), "import './util.js';\n");

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
        disableLock: true,
    }), root, true);

    const fromA = resolver.resolve('./util.js', joinPaths(root, 'a.js'));
    const fromB = resolver.resolve('./util.js', joinPaths(root, 'b.js'));
    const again = resolver.resolve('./util.js', joinPaths(root, 'a.js'));

    strictEqual(fromA.localPath, joinPaths(root, 'util.js'));
    strictEqual(fromB.localPath, fromA.localPath);
    strictEqual(moduleRef(fromA), moduleRef(fromB));
    strictEqual(again, fromA);
    strictEqual(resolver.resolve('./util.js', joinPaths(root, 'b.js')), fromB);
}));

Deno.test('cts resolver: tsconfig paths resolve relative to baseUrl', () => withPosixTempDir('path-alias-base-url', root => {
    mkdirSync(join(root, 'src', 'aliases'), { recursive: true });
    mkdirSync(join(root, 'src', 'nested'), { recursive: true });
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            baseUrl: './src',
            paths: { '@alias/*': ['aliases/*'] },
        },
    }));
    writeFileSync(join(root, 'src', 'aliases', 'dep.ts'), 'export const value = 1;\n');

    const fileCfg = loadConfigFile(joinPaths(root, 'src', 'nested'));
    const resolver = new ModuleResolver(createConfig({
        ...fileCfg,
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);
    const info = resolver.resolve('@alias/dep', joinPaths(root, 'src', 'nested', 'entry.ts'));

    strictEqual(info.localPath, joinPaths(root, 'src', 'aliases', 'dep.ts'));
    strictEqual(info.specPath, toFileUrl(info.localPath));
    strictEqual(info.fileKind, 'source');
}));

Deno.test('cts resolver: Bun tsconfig paths and baseUrl precede packages but never locked edges', () => withPosixTempDir('tsconfig-chain', async root => {
    const tsconfig = joinPaths(root, 'tsconfig.json');
    const base = joinPaths(root, 'config', 'base.json');
    const lib = joinPaths(root, 'config', 'lib');
    const parent = joinPaths(root, 'entry.ts');
    mkdirSync(lib, { recursive: true });
    for (const name of ['alias', 'direct', 'fallback']) {
        const dir = joinPaths(root, 'node_modules', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(join(dir, 'index.js'), '');
    }
    for (const name of ['alias', 'direct', 'mapped']) writeFileSync(join(lib, name + '.ts'), '');
    writeFileSync(tsconfig, '{"extends":"./config/base.json"}');
    writeFileSync(base, JSON.stringify({ compilerOptions: {
        baseUrl: './lib',
        paths: { alias: ['missing.ts', 'mapped.ts'], fallback: ['missing.ts'], '@*': ['./*.ts'] },
    } }));
    const read = () => loadConfigFile(root, undefined, { deno: false });
    strictEqual(loadConfigFile(root).baseUrl, undefined);
    const config = { ...read(), cacheDir: joinPaths(root, 'cache'), cachedOnly: true, silent: true, disableLock: true };
    const resolver = new ModuleResolver(createConfig({ ...config, bun: true }), root, true);
    const ordinary = new ModuleResolver(createConfig(config), root, true);
    const frozen = new ModuleResolver(createConfig({ ...config, bun: true, frozen: true }), root, true);
    try {
        strictEqual(resolver.resolve('alias', parent).localPath, joinPaths(lib, 'mapped.ts'));
        strictEqual((await resolver.resolveAsync('direct', parent)).localPath, joinPaths(lib, 'direct.ts'));
        strictEqual(resolver.resolve('@alias', parent).localPath, joinPaths(lib, 'alias.ts'));
        strictEqual(resolver.resolve('fallback', parent).specPath, toFileUrl(joinPaths(root, 'node_modules/fallback/index.js')));
        strictEqual(ordinary.resolve('alias', parent).specPath, 'npm:alias@1.0.0/index.js');
        strictEqual(ordinary.resolve('direct', parent).specPath, 'npm:direct@1.0.0/index.js');
        throws(() => frozen.resolve('direct', parent), (error: Error) => error.kind === ErrorKind.LockFrozen);
    } finally {
        resolver.close();
        ordinary.close();
        frozen.close();
    }
    writeFileSync(tsconfig, '{"extends":"./config/base.json","compilerOptions":{"paths":{}}}');
    strictEqual(read().pathAliases, undefined);
    writeFileSync(base, '{"extends":"../tsconfig.json","compilerOptions":{"baseUrl":"./lib"}}');
    strictEqual(read().baseUrl, undefined);
}));

Deno.test('cts resolver: package imports use default condition from local package parent', () => withPosixTempDir('pkg-imports-default', root => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        name: '@denotest/pkg-json-imports',
        version: '1.0.0',
        imports: {
            '#add': {
                default: './add.ts',
            },
        },
    }));
    writeFileSync(join(root, 'main.ts'), 'import { add } from "#add";\n');
    writeFileSync(join(root, 'add.ts'), 'export const add = (a: number, b: number) => a + b;\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);
    const info = resolver.resolve('#add', joinPaths(root, 'main.ts'));

    strictEqual(info.localPath, joinPaths(root, 'add.ts'));
    strictEqual(moduleRef(info), 'npm:@denotest/pkg-json-imports@1.0.0/add.ts');
    strictEqual(info.fileKind, 'source');
    strictEqual(moduleRef(resolver.resolve('#add', joinPaths(root, 'main.ts'), {
        operation: ModuleOperation.Require,
    })), moduleRef(info));
}));

Deno.test('cts resolver: package imports can redirect to an external package', () => withPosixTempDir('pkg-imports-external', root => {
    const depDir = joinPaths(root, 'node_modules', 'pkg-imports-dep');
    mkdirSync(depDir, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        name: 'pkg-imports-owner',
        version: '1.0.0',
        imports: { '#dep': 'pkg-imports-dep' },
        dependencies: { 'pkg-imports-dep': '1.0.0' },
    }));
    writeFileSync(join(root, 'main.ts'), 'import value from "#dep";\n');
    writeFileSync(join(depDir, 'package.json'), JSON.stringify({
        name: 'pkg-imports-dep',
        version: '1.0.0',
        main: './index.js',
    }));
    writeFileSync(join(depDir, 'index.js'), 'module.exports = 42;\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);
    const info = resolver.resolve('#dep', joinPaths(root, 'main.ts'));

    strictEqual(info.localPath, joinPaths(depDir, 'index.js'));
    strictEqual(moduleRef(info), 'npm:pkg-imports-dep@1.0.0/index.js');
    strictEqual(info.fileKind, 'source');
    strictEqual(moduleRef(resolver.resolve('#dep', joinPaths(root, 'main.ts'), {
        operation: ModuleOperation.Require,
    })), moduleRef(info));
}));

Deno.test('cts npm: package imports missing entries expose Node error code', () => withPosixTempDir('pkg-imports-missing', root => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        name: 'pkg-imports-missing',
        version: '1.0.0',
        imports: {
            '#ok': './ok.js',
        },
    }));
    writeFileSync(join(root, 'index.js'), 'require("#missing");\n');
    writeFileSync(join(root, 'ok.js'), 'module.exports = 1;\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);

    throws(
        () => resolver.resolve('#missing', joinPaths(root, 'index.js'), { operation: ModuleOperation.Require }),
        (error: NodeJS.ErrnoException) => {
            strictEqual(error.code, 'ERR_PACKAGE_IMPORT_NOT_DEFINED');
            ok(String(error.message).includes('#missing'));
            return true;
        },
    );
}));

Deno.test('cts npm: package exports without matching condition do not fall back to package marker', () => withPosixTempDir('pkg-exports-condition-missing', root => {
    const pkgDir = joinPaths(root, 'node_modules', 'condition-only-package');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: 'condition-only-package',
        version: '1.0.0',
        type: 'module',
        exports: {
            '.': {
                require: './require.cjs',
            },
        },
    }));
    writeFileSync(join(pkgDir, 'require.cjs'), 'module.exports = "require";\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);

    const parent = joinPaths(root, 'entry.mjs');
    throws(
        () => resolver.resolve('condition-only-package', parent, { operation: ModuleOperation.StaticImport }),
        (error: NodeJS.ErrnoException) => {
            strictEqual(error.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
            ok(String(error.message).includes('condition-only-package'));
            return true;
        },
    );

    const required = resolver.resolve('condition-only-package', parent, { operation: ModuleOperation.Require });
    strictEqual(required.localPath, joinPaths(pkgDir, 'require.cjs'));
    strictEqual(required.fileKind, 'source');
    strictEqual(moduleRef(required), 'npm:condition-only-package@1.0.0/require.cjs');
}));

Deno.test('cts npm: canonical exported targets reload without reopening deep imports', () => withPosixTempDir('pkg-canonical-export-target', root => {
    const cacheDir = joinPaths(root, 'cache');
    for (const pkgDir of [
        joinPaths(cacheDir, 'npm', 'canonical-package@1.0.0'),
        joinPaths(root, 'node_modules', 'canonical-package'),
    ]) {
        mkdirSync(joinPaths(pkgDir, 'src'), { recursive: true });
        writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
            name: 'canonical-package',
            version: '1.0.0',
            type: 'module',
            exports: {
                './feature': './src/feature.js',
            },
        }));
        const target = joinPaths(pkgDir, 'src/feature.js');
        writeFileSync(target, 'export { value } from "./internal.js";\n');
        writeFileSync(joinPaths(pkgDir, 'src/internal.js'), 'export const value = 1;\n');

        const resolver = new ModuleResolver(createConfig({
            cacheDir,
            enableOxc: false,
            silent: true,
        }), root, true);
        try {
            const parent = joinPaths(root, 'entry.mjs');
            const feature = resolver.resolve('npm:canonical-package@1.0.0/feature', parent);
            strictEqual(feature.specPath, 'npm:canonical-package@1.0.0/src/feature.js');
            strictEqual(resolver.getInfo(feature.specPath).localPath, target);
            for (const specifier of [target, toFileUrl(target), toFileUrl(target).replace(/feature\.js$/, '%66eature.js')]) {
                deepStrictEqual(resolver.resolve(specifier, parent), feature);
            }

            throws(
                () => resolver.resolve('npm:canonical-package@1.0.0/src/feature.js', parent),
                (error: NodeJS.ErrnoException) => error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
            );
        } finally {
            resolver.close();
        }
    }
}));

Deno.test('cts npm: package export suffixes stay out of physical paths', () => withPosixTempDir('pkg-export-suffix', root => {
    const pkgDir = joinPaths(root, 'node_modules', 'suffix-package');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
        name: 'suffix-package',
        version: '1.0.0',
        type: 'module',
        exports: './index.js?mode=x#frag',
    }));
    writeFileSync(joinPaths(pkgDir, 'index.js'), 'export const value = 1;\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);
    const info = resolver.resolve('suffix-package', joinPaths(root, 'entry.mjs'));

    strictEqual(info.localPath, joinPaths(pkgDir, 'index.js'));
    strictEqual(info.specPath, 'npm:suffix-package@1.0.0/index.js?mode=x#frag');
}));

Deno.test('cts npm: version after package subpath is an invalid specifier', () => withPosixTempDir('npm-version-after-subpath', root => {
    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        enableOxc: false,
        silent: true,
    }), root, true);

    throws(
        () => resolver.resolve('npm:react-dom/server@18.2.0', joinPaths(root, 'entry.ts')),
        (error: Error) => {
            strictEqual(error.kind, ErrorKind.InvalidSpecifier);
            ok(String(error.message).includes('npm:react-dom@18.2.0/server'));
            return true;
        },
    );
}));

Deno.test('cts npm: legacy package subpaths cannot escape the package directory', () => withPosixTempDir('npm-subpath-containment', root => {
    const cacheDir = joinPaths(root, 'cache');
    const pkgDir = joinPaths(cacheDir, 'npm', 'package@1.0.0');
    mkdirSync(joinPaths(pkgDir, 'nested'), { recursive: true });
    writeFileSync(joinPaths(pkgDir, 'package.json'), JSON.stringify({
        name: 'package',
        version: '1.0.0',
    }));
    writeFileSync(joinPaths(cacheDir, 'npm', 'outside.js'), 'export default "outside";\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir,
        cachedOnly: true,
        enableOxc: false,
        silent: true,
    }), root, true);
    for (const specifier of [
        'npm:package@1.0.0/../outside.js',
        'npm:package@1.0.0/nested/../../outside.js',
        'npm:package@1.0.0/..\\outside.js',
    ]) {
        throws(
            () => resolver.resolve(specifier, joinPaths(root, 'entry.ts')),
            (error: Error) => {
                strictEqual(error.kind, ErrorKind.InvalidSpecifier);
                ok(String(error.message).includes('Unsafe npm package subpath'));
                return true;
            },
        );
    }
    const npm = new NpmHandler(createConfig({ cacheDir, cachedOnly: true, silent: true }));
    throws(() => npm.localPath('npm:package@..\\..\\victim'), /Unsafe npm package version/);
    strictEqual(npm.resolveBin('tool\\..\\victim', root), null);
}));

Deno.test('cts npm: dependency bin metadata cannot unlink or link outside the package', () => withPosixTempDir('npm-bin-containment', root => {
    const cacheDir = joinPaths(root, 'cache');
    const parentDir = joinPaths(cacheDir, 'npm', 'parent@1.0.0');
    const depDir = joinPaths(cacheDir, 'npm', 'dep@1.0.0');
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(joinPaths(depDir, 'bin'), { recursive: true });
    writeFileSync(joinPaths(parentDir, 'package.json'), JSON.stringify({
        name: 'parent',
        version: '1.0.0',
        main: 'index.js',
        dependencies: { dep: '1.0.0' },
    }));
    writeFileSync(joinPaths(parentDir, 'index.js'), 'module.exports = 1;\n');
    writeFileSync(joinPaths(parentDir, 'victim'), 'keep\n');
    writeFileSync(joinPaths(depDir, 'package.json'), JSON.stringify({
        name: 'dep',
        version: '1.0.0',
        main: 'index.js',
        bin: {
            '../../victim': './bin/cli.js',
            tool: './bin/escape.js',
            lexical: '../outside.js',
        },
    }));
    writeFileSync(joinPaths(depDir, 'index.js'), 'module.exports = 2;\n');
    writeFileSync(joinPaths(depDir, 'bin', 'cli.js'), '#!/usr/bin/env node\n');
    writeFileSync(joinPaths(cacheDir, 'npm', 'outside.js'), 'outside\n');
    symlinkSync(joinPaths(cacheDir, 'npm', 'outside.js'), joinPaths(depDir, 'bin', 'escape.js'));

    const resolver = new ModuleResolver(createConfig({
        cacheDir,
        cachedOnly: true,
        disableLock: true,
        ignoreScripts: true,
        enableOxc: false,
        silent: true,
    }), root, true);
    resolver.resolve('npm:parent@1.0.0', joinPaths(root, 'entry.ts'), { operation: ModuleOperation.Require });

    strictEqual(readFileSync(joinPaths(parentDir, 'victim'), 'utf8'), 'keep\n');
    ok(!existsSync(joinPaths(parentDir, 'node_modules', '.bin', 'tool')));
    ok(!existsSync(joinPaths(parentDir, 'node_modules', '.bin', 'lexical')));
}));

Deno.test('cts npm: invalid dependency names cannot select cache or link paths', () => withPosixTempDir('npm-dependency-name-containment', root => {
    const cacheDir = joinPaths(root, 'cache');
    const parentDir = joinPaths(cacheDir, 'npm', 'parent@1.0.0');
    const escapedDir = joinPaths(cacheDir, 'victim@1.0.0');
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(escapedDir, { recursive: true });
    writeFileSync(joinPaths(parentDir, 'package.json'), JSON.stringify({
        name: 'parent',
        version: '1.0.0',
        main: 'index.js',
        dependencies: { '../../victim': '1.0.0' },
    }));
    writeFileSync(joinPaths(parentDir, 'index.js'), 'module.exports = 1;\n');
    writeFileSync(joinPaths(escapedDir, 'package.json'), JSON.stringify({
        name: 'victim',
        version: '1.0.0',
        main: 'index.js',
    }));
    writeFileSync(joinPaths(escapedDir, 'index.js'), 'module.exports = 2;\n');
    writeFileSync(joinPaths(escapedDir, 'sentinel'), 'keep\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir,
        cachedOnly: true,
        disableLock: true,
        ignoreScripts: true,
        enableOxc: false,
        silent: true,
    }), root, true);
    throws(
        () => resolver.resolve('npm:parent@1.0.0', joinPaths(root, 'entry.ts'), { operation: ModuleOperation.Require }),
        /Invalid npm package name/,
    );
    strictEqual(readFileSync(joinPaths(escapedDir, 'sentinel'), 'utf8'), 'keep\n');
}));

Deno.test('cts npm: package directory subpaths prefer index.js over ts json and wasm siblings', () => withPosixTempDir('npm-index-js-priority', root => {
    const cacheDir = joinPaths(root, 'cache');
    const pkgDir = joinPaths(cacheDir, 'npm', 'package@1.0.0');
    mkdirSync(join(pkgDir, 'subdir'), { recursive: true });
    mkdirSync(join(pkgDir, 'json'), { recursive: true });
    mkdirSync(join(pkgDir, 'wasm'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: 'package',
        version: '1.0.0',
    }));
    writeFileSync(join(pkgDir, 'index.js'), 'require("./subdir"); require("./json"); require("./wasm");\n');
    writeFileSync(join(pkgDir, 'subdir', 'index.js'), 'module.exports = "js";\n');
    writeFileSync(join(pkgDir, 'subdir', 'index.ts'), 'export default "ts";\n');
    writeFileSync(join(pkgDir, 'json', 'index.js'), 'module.exports = "json-js";\n');
    writeFileSync(join(pkgDir, 'json', 'index.json'), '{}\n');
    writeFileSync(join(pkgDir, 'wasm', 'index.js'), 'module.exports = "wasm-js";\n');
    writeFileSync(join(pkgDir, 'wasm', 'index.wasm'), '\0asm\x01\0\0\0');

    const resolver = new ModuleResolver(createConfig({
        cacheDir,
        enableOxc: false,
        silent: true,
    }), root, true);

    const rootEntry = resolver.resolve('npm:package@1.0.0', joinPaths(root, 'entry.ts'));
    strictEqual(rootEntry.localPath, joinPaths(pkgDir, 'index.js'));
    strictEqual(rootEntry.fileKind, 'source');
    strictEqual(moduleRef(rootEntry), 'npm:package@1.0.0/index.js');

    const subdir = resolver.resolve('npm:package@1.0.0/subdir', joinPaths(root, 'entry.ts'), { operation: ModuleOperation.Require });
    strictEqual(subdir.localPath, joinPaths(pkgDir, 'subdir', 'index.js'));
    strictEqual(subdir.fileKind, 'source');
    strictEqual(moduleRef(subdir), 'npm:package@1.0.0/subdir/index.js');

    const json = resolver.resolve('npm:package@1.0.0/json', joinPaths(root, 'entry.ts'), { operation: ModuleOperation.Require });
    strictEqual(json.localPath, joinPaths(pkgDir, 'json', 'index.js'));
    strictEqual(json.fileKind, 'source');
    strictEqual(moduleRef(json), 'npm:package@1.0.0/json/index.js');

    const wasm = resolver.resolve('npm:package@1.0.0/wasm', joinPaths(root, 'entry.ts'), { operation: ModuleOperation.Require });
    strictEqual(wasm.localPath, joinPaths(pkgDir, 'wasm', 'index.js'));
    strictEqual(wasm.fileKind, 'source');
    strictEqual(moduleRef(wasm), 'npm:package@1.0.0/wasm/index.js');
}));

Deno.test('cts npm: nested npm parents resolve dependency ranges from their own package', () => withPosixTempDir('npm-nested-dep-version', root => {
    const cacheDir = joinPaths(root, 'cache');
    const parentDir = joinPaths(cacheDir, 'npm', '@denotest', 'different-nested-dep@1.0.0');
    const childV1Dir = joinPaths(cacheDir, 'npm', '@denotest', 'different-nested-dep-child@1.0.0');
    const childV2Dir = joinPaths(cacheDir, 'npm', '@denotest', 'different-nested-dep-child@2.0.0');
    for (const dir of [parentDir, childV1Dir, childV2Dir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        dependencies: {
            '@denotest/different-nested-dep': '1.0.0',
            '@denotest/different-nested-dep-child': '2.0.0',
        },
    }));
    writeFileSync(join(parentDir, 'package.json'), JSON.stringify({
        name: '@denotest/different-nested-dep',
        version: '1.0.0',
        main: 'main.js',
        dependencies: {
            '@denotest/different-nested-dep-child': '1.0.0',
        },
    }));
    writeFileSync(join(parentDir, 'main.js'), 'module.exports = require("@denotest/different-nested-dep-child");\n');
    writeFileSync(join(childV1Dir, 'package.json'), JSON.stringify({
        name: '@denotest/different-nested-dep-child',
        version: '1.0.0',
        main: 'main.js',
    }));
    writeFileSync(join(childV1Dir, 'main.js'), 'module.exports = 1;\n');
    writeFileSync(join(childV2Dir, 'package.json'), JSON.stringify({
        name: '@denotest/different-nested-dep-child',
        version: '2.0.0',
        main: 'main.js',
    }));
    writeFileSync(join(childV2Dir, 'main.js'), 'module.exports = 2;\n');

    const resolver = new ModuleResolver(createConfig({
        cacheDir,
        enableOxc: false,
        silent: true,
    }), root, true);

    const projectChild = resolver.resolve('@denotest/different-nested-dep-child', joinPaths(root, 'main.js'));
    strictEqual(projectChild.localPath, joinPaths(childV2Dir, 'main.js'));
    strictEqual(projectChild.specPath, 'npm:@denotest/different-nested-dep-child@2.0.0/main.js');

    const parentChild = resolver.resolve(
        '@denotest/different-nested-dep-child',
        'npm:@denotest/different-nested-dep@1.0.0/main.js',
        { operation: ModuleOperation.Require },
    );
    strictEqual(parentChild.localPath, joinPaths(childV1Dir, 'main.js'));
    strictEqual(parentChild.specPath, 'npm:@denotest/different-nested-dep-child@1.0.0/main.js');
}));

Deno.test({
    name: `cts npm: bundled dependencies stay within the importing store package${directorySymlinkUnavailable ? ` (ignored: ${directorySymlinkUnavailable})` : ''}`,
    ignore: directorySymlinkUnavailable !== undefined,
    fn: () => withPosixTempDir('npm-bundled', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const host = joinPaths(cacheDir, 'npm', 'host@1.0.0');
        const nested = joinPaths(host, 'lib', 'node_modules', 'bar');
        const project = joinPaths(root, 'project');
        for (const [dir, name, version] of [
            [nested, 'bar', '1.0.0'],
            [joinPaths(host, 'node_modules', 'bar'), 'bar', '1.0.0'],
            [joinPaths(host, 'node_modules', 'alias'), 'target', '1.9.0'],
            [joinPaths(project, 'node_modules', 'cwd-only'), 'cwd-only', '1.0.0'],
        ] as const) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(joinPaths(dir, 'package.json'), JSON.stringify({ name, version }));
            writeFileSync(joinPaths(dir, 'index.js'), '');
        }
        const flatTarget = joinPaths(cacheDir, 'npm', 'target@1.0.0');
        mkdirSync(flatTarget, { recursive: true });
        writeFileSync(joinPaths(flatTarget, 'package.json'), JSON.stringify({ name: 'target', version: '1.0.0' }));
        writeFileSync(joinPaths(flatTarget, 'index.js'), '');
        symlinkSync(flatTarget, joinPaths(host, 'lib', 'node_modules', 'alias'), 'dir');
        writeFileSync(joinPaths(host, 'package.json'), JSON.stringify({
            name: 'host', version: '1.0.0', main: 'lib/a.js',
            dependencies: { alias: 'npm:target@^1.0.0' },
            bundledDependencies: ['alias'],
            optionalDependencies: { 'cwd-only': '1.0.0' },
        }));
        writeFileSync(joinPaths(host, 'lib', 'a.js'), '');
        writeFileSync(joinPaths(nested, 'child.js'), '');
        const resolver = new ModuleResolver(createConfig({ cacheDir, cachedOnly: true, silent: true, disableLock: true }), project, true);
        try {
            const parent = resolver.resolve('npm:host@1.0.0', joinPaths(project, 'main.js')).specPath;
            const requireOptions = { operation: ModuleOperation.Require };
            const target = resolver.resolveForInspection('bar', parent, requireOptions);
            strictEqual(target.localPath, joinPaths(nested, 'index.js'));
            strictEqual(target.specPath, 'npm:host@1.0.0/lib/node_modules/bar/index.js');
            strictEqual((await resolver.resolveAsync('bar', parent)).specPath, target.specPath);
            strictEqual(resolver.resolve('./child.js', target.specPath).localPath, joinPaths(nested, 'child.js'));
            const alias = resolver.resolve('alias', parent);
            strictEqual(alias.localPath, joinPaths(flatTarget, 'index.js'));
            strictEqual(alias.specPath, 'npm:target@1.0.0/index.js');
            const previous = Deno.cwd();
            try {
                Deno.chdir(project);
                throws(() => resolver.resolveForInspection('cwd-only', parent, requireOptions), /cache|not found/i);
            } finally {
                Deno.chdir(previous);
            }
        } finally {
            resolver.close();
        }
    }),
});

Deno.test({
    name: `cts npm: local package lookup follows symlink real paths for private deps${directorySymlinkUnavailable ? ` (ignored: ${directorySymlinkUnavailable})` : ''}`,
    ignore: directorySymlinkUnavailable !== undefined,
    fn: () => withPosixTempDir('local-symlink-deps', root => {
        const realPkg = joinPaths(root, 'store', 'foo');
        const linkPkg = joinPaths(root, 'node_modules', 'foo');
        const depDir = joinPaths(realPkg, 'node_modules', 'dep-fixture');
        mkdirSync(join(depDir), { recursive: true });
        mkdirSync(join(root, 'node_modules'), { recursive: true });
        writeFileSync(join(realPkg, 'package.json'), JSON.stringify({
            name: 'foo',
            version: '1.0.0',
            dependencies: { 'dep-fixture': '1.0.0' },
        }));
        writeFileSync(join(realPkg, 'index.js'), 'module.exports = require("dep-fixture");\n');
        writeFileSync(join(depDir, 'package.json'), JSON.stringify({
            name: 'dep-fixture',
            version: '1.0.0',
            main: 'index.js',
        }));
        writeFileSync(join(depDir, 'index.js'), 'module.exports = "private";\n');
        symlinkSync(realPkg, linkPkg, 'dir');

        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(root, 'cache'),
            enableOxc: false,
            silent: true,
        }), root, true);
        const info = resolver.resolve('dep-fixture', joinPaths(linkPkg, 'index.js'), { operation: ModuleOperation.Require });

        strictEqual(info.localPath, joinPaths(depDir, 'index.js'));
        strictEqual(info.specPath, 'npm:dep-fixture@1.0.0/index.js');
    }),
});

Deno.test('cts resolver: file kind and attr helpers classify common paths', () => {
    strictEqual(moduleExtension('/x/mod.TS'), '.ts');
    strictEqual(moduleExtension('/x/mod.TK'), '.tK');
    strictEqual(moduleExtension('pack:bundle/mod.TS?view=1#entry'), '.ts');
    strictEqual(moduleExtension('/x/mod.TS#literal'), '.ts#literal');
    strictEqual(guessFileKind('/x/mod.ts'), 'source');
    strictEqual(guessFileKind('/x/mod.TS'), 'source');
    strictEqual(guessFileKind('/x/mod.TSX'), 'source');
    strictEqual(guessFileKind('/x/mod.TS#literal'), 'binary');
    strictEqual(guessFileKind('/x/data.jsonc'), 'json');
    strictEqual(guessFileKind('/x/data.JSONC'), 'json');
    strictEqual(guessFileKind('/x/addon.wasm'), 'wasm');
    strictEqual(guessFileKind('/x/addon.WASM'), 'wasm');
    strictEqual(guessFileKind('/x/addon.node'), 'binary');
    strictEqual(applyAttrType('source', { type: 'text' }), 'text');
    strictEqual(applyAttrType('source', { type: 'bytes' }), 'binary');
    strictEqual(applyAttrType('source', { type: 'json' }), 'json');
    strictEqual(applyAttrType('source', { type: 'unknown' }), 'source');
    validateAttrType('json', { type: 'json' }, 'file:///data.json');
    validateAttrType('source', { type: 'text' }, 'file:///mod.ts');
    throws(
        () => validateAttrType('source', { type: 'unknown' }, 'file:///mod.mjs'),
        { name: 'TypeError', code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' },
    );
    throws(
        () => validateAttrType('source', { type: 'json' }, 'file:///mod.mjs'),
        { name: 'TypeError', code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' },
    );
    ok(isTypeDecl('/x/index.d.ts'));
    ok(isTypeDecl('/x/index.d.mts'));
    ok(isTypeDecl('/x/index.d.cts'));
    ok(!isTypeDecl('/x/index.ts'));
});

Deno.test('cts resolver: data handler emits filesystem flow for plain and base64 payloads', () => withPosixTempDir('data-cache', root => {
    const cacheDir = joinPaths(root, 'cache');
    const handler = new DataHandler({ cacheDir } as any);
    for (const [spec, expected, fileKind, extension] of [
        ['data:text/javascript,export%20default%201', 'export default 1', 'source', '.js'],
        ['data:application/json;base64,eyJhIjoxfQ==', '{"a":1}', 'json', '.json'],
    ]) {
        const flow = handler.resolve(spec, '');

        const exists = flow.next();
        strictEqual(exists.done, false);
        strictEqual(exists.value.type, StepType.FS_EXISTS);
        ok(exists.value.path.endsWith(extension));

        const ensure = flow.next(false);
        strictEqual(ensure.done, false);
        strictEqual(ensure.value.type, StepType.FS_ENSURE_DIR);

        const write = flow.next();
        strictEqual(write.done, false);
        strictEqual(write.value.type, StepType.FS_WRITE_BYTES);
        strictEqual(decodeBytes(write.value.data), expected);

        const done = flow.next();
        strictEqual(done.done, true);
        strictEqual(done.value.specPath, spec);
        strictEqual(done.value.localPath, handler.localPath(spec));
        strictEqual(done.value.fileKind, fileKind);
        ok(done.value.localPath.endsWith(extension));
    }

    const missingComma = handler.resolve('data:text/plain', '');
    throws(() => missingComma.next(), /Invalid data URL/);
}));

Deno.test('cts npm: cached packages still queue lifecycle scripts during cache', () => {
    const root = makePosixTempDir('npm-lifecycle-cache-hit');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-fixture@1.0.0');
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'native-fixture',
            version: '1.0.0',
            main: 'index.js',
            scripts: {
                install: 'node scripts/prebuild.js || node-gyp rebuild',
                postinstall: 'node postinstall.js',
            },
        }));

        const handler = new NpmHandler({
            cacheDir,
            persistLock: true,
            ignoreScripts: false,
            silent: true,
            requestTimeout: 1000,
        } as any);

        runSync(handler.resolve('npm:native-fixture@1.0.0', `${root}/entry.ts`));
        runSync(handler.resolve('npm:native-fixture@1.0.0', `${root}/entry.ts`));

        deepStrictEqual(handler.drainLifecycleScripts().map(({ lifecycle, script }) => [lifecycle, script]), [
            ['install', 'node scripts/prebuild.js || node-gyp rebuild'],
            ['postinstall', 'node postinstall.js'],
        ]);

        const moduleDir = joinPaths(pkgDir, 'lib');
        const modulePath = joinPaths(moduleDir, 'nested.js');
        mkdirSync(moduleDir, { recursive: true });
        writeFileSync(join(moduleDir, 'package.json'), JSON.stringify({
            name: 'nested-other', version: '9.0.0', scripts: { install: 'wrong package' },
        }));
        const lockedConfig = {
            cacheDir: joinPaths(root, 'next-cache'),
            persistLock: true,
            ignoreScripts: false,
            frozen: true,
            silent: true,
            requestTimeout: 1000,
        } as any;
        const lifecycleScripts = [
            { name: 'native-fixture', version: '1.0.0', dir: pkgDir, lifecycle: 'install', script: 'node scripts/prebuild.js || node-gyp rebuild' },
            { name: 'native-fixture', version: '1.0.0', dir: pkgDir, lifecycle: 'postinstall', script: 'node postinstall.js' },
        ];
        const rootHandler = new NpmHandler(lockedConfig);
        rootHandler.captureLockedLifecycle({
            specPath: 'npm:native-fixture@1.0.0?copy#view',
            localPath: joinPaths(pkgDir, 'package.json'), fileKind: 'json',
        });
        deepStrictEqual(rootHandler.drainLifecycleScripts(), lifecycleScripts);

        const lockedHandler = new NpmHandler(lockedConfig);
        const locked = {
            specPath: 'npm:native-fixture@1.0.0', localPath: modulePath, fileKind: 'source' as const,
        };
        lockedHandler.captureLockedLifecycle(locked);
        lockedHandler.captureLockedLifecycle({ ...locked, specPath: locked.specPath + '/lib/nested.js?copy#view' });
        lockedHandler.captureLockedLifecycle({
            ...locked, specPath: locked.specPath + '/lib/nested.js',
            fileKind: 'text', moduleId: moduleViewRef(locked.specPath + '/lib/nested.js', 'text'),
        });
        deepStrictEqual(lockedHandler.drainLifecycleScripts(), lifecycleScripts);
        lockedHandler.captureLockedLifecycle(locked);
        deepStrictEqual(lockedHandler.drainLifecycleScripts(), []);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver: trusts remote lock entries without revalidation', () => {
    const root = makePosixTempDir('stale-remote-lock');
    let resolver: ModuleResolver | null = null;
    try {
        const cacheDir = joinPaths(root, 'cache');
        const oldCacheDir = joinPaths(root, 'old-cache');
        const stale = joinPaths(oldCacheDir, 'http', 'stale.js');
        mkdirSync(dirname(stale), { recursive: true });
        writeFileSync(stale, 'export default 0;\n');
        const lock = new LockStore(root, false);
        const spec = 'https://example.test/locked.js';
        lock.setModule({
            specPath: spec,
            localPath: stale,
            fileKind: 'source',
        });
        lock.flush();
        lock.close();

        resolver = new ModuleResolver({
            cacheDir,
            enableHttp: true,
            enableJsr: true,
            enableNode: true,
            enableCache: true,
            enableOxc: false,
            ignoreScripts: true,
            nodeModulesMode: 'normal',
            silent: true,
            requestTimeout: 1000,
            jsrCacheTTL: 0,
            polyfill: '',
            _offset: 0,
        } as any, root, false);
        const info = resolver.resolve(spec, `${root}/entry.ts`);

        strictEqual(info.localPath, stale);
    } finally {
        // The resolver owns a second SQLite handle on cts.lock. SQLite opens
        // through its own Win32 VFS (no FILE_SHARE_DELETE), so the directory
        // cannot be removed while that handle is live.
        closeResolverQuietly(resolver);
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver: frozen request edges retain locked targets after package metadata changes', () => {
    const root = makePosixTempDir('frozen-npm-request-lock');
    let resolver: ModuleResolver | null = null;
    try {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'lock-fixture@1.0.0');
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'lock-fixture',
            version: '1.0.0',
            main: 'mod.js',
        }));
        writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
        writeFileSync(join(pkgDir, 'mod.js'), 'export default 2;\n');

        const parent = `${root}/entry.ts`;
        const specifier = 'npm:lock-fixture@1.0.0';
        const request = { operation: ModuleOperation.StaticImport, occurrence: 0 };
        const config = createConfig({
            cacheDir, enableOxc: false, cachedOnly: true, ignoreScripts: true, silent: true,
        });
        resolver = new ModuleResolver(config, root);
        const original = resolver.resolve(specifier, parent, request);
        strictEqual(moduleRef(original), 'npm:lock-fixture@1.0.0/mod.js');
        const profile = resolver.profileForRequest(request);
        resolver.lockStore.setResolvedImportEdge({
            parentSpecPath: parent, specifier, ...request, ...profile,
            childSpecPath: moduleRef(original),
        });
        resolver.flushLock();
        resolver.close();
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'lock-fixture', version: '1.0.0', main: 'index.js',
        }));

        resolver = new ModuleResolver(config, root, true);
        resolver.clearFileResolutionCaches();
        strictEqual(resolver.resolveForInspection(specifier, parent, request).localPath, joinPaths(pkgDir, 'index.js'));
        const locked = resolver.resolve(specifier, parent, request);
        strictEqual(locked.localPath, joinPaths(pkgDir, 'mod.js'));
        strictEqual(moduleRef(locked), moduleRef(original));
        resolver.close();
        resolver = new ModuleResolver({ ...config, frozen: true }, root, true);
        const info = resolver.resolve(specifier, parent, request);

        strictEqual(info.localPath, joinPaths(pkgDir, 'mod.js'));
        strictEqual(info.fileKind, 'source');
        strictEqual(moduleRef(info), moduleRef(original));
        for (const [requestParent, operation] of [
            [`${root}/other.ts`, ModuleOperation.StaticImport],
            [parent, ModuleOperation.Require],
        ] as const) {
            throws(() => resolver!.resolve(specifier, requestParent, { ...request, operation }),
                (error: Error) => error.kind === ErrorKind.LockFrozen);
        }
    } finally {
        closeResolverQuietly(resolver);
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts npm: stale parent localPath does not redirect dependency lookup to old cache', () => {
    const root = makePosixTempDir('stale-npm-parent-lock');
    let resolver: ModuleResolver | null = null;
    try {
        const cacheDir = joinPaths(root, 'cache');
        const oldCacheDir = joinPaths(root, 'old-cache');
        const parentSpec = 'npm:parent-fixture@1.0.0/index.js';
        const parentDir = joinPaths(cacheDir, 'npm', 'parent-fixture@1.0.0');
        const depDir = joinPaths(cacheDir, 'npm', 'dep-fixture@1.0.0');
        const oldParentDir = joinPaths(oldCacheDir, 'npm', 'parent-fixture@1.0.0');
        const oldDepDir = joinPaths(oldParentDir, 'node_modules', 'dep-fixture');
        for (const dir of [parentDir, depDir, oldParentDir, oldDepDir]) mkdirSync(dir, { recursive: true });
        writeFileSync(join(parentDir, 'package.json'), JSON.stringify({
            name: 'parent-fixture',
            version: '1.0.0',
            main: 'index.js',
            dependencies: { 'dep-fixture': '1.0.0' },
        }));
        writeFileSync(join(parentDir, 'index.js'), 'module.exports = require("dep-fixture");\n');
        writeFileSync(join(depDir, 'package.json'), JSON.stringify({
            name: 'dep-fixture',
            version: '1.0.0',
            main: 'index.js',
        }));
        writeFileSync(join(depDir, 'index.js'), 'module.exports = "current";\n');
        writeFileSync(join(oldParentDir, 'package.json'), JSON.stringify({
            name: 'parent-fixture',
            version: '1.0.0',
            main: 'index.js',
        }));
        writeFileSync(join(oldParentDir, 'index.js'), 'module.exports = require("dep-fixture");\n');
        writeFileSync(join(oldDepDir, 'package.json'), JSON.stringify({
            name: 'dep-fixture',
            version: '1.0.0',
            main: 'index.js',
        }));
        writeFileSync(join(oldDepDir, 'index.js'), 'module.exports = "old";\n');

        const lock = new LockStore(root, false);
        lock.setModule({
            specPath: parentSpec,
            localPath: joinPaths(oldParentDir, 'index.js'),
            fileKind: 'source',
        });
        lock.flush();
        lock.close();

        resolver = new ModuleResolver({
            cacheDir,
            enableHttp: true,
            enableJsr: true,
            enableNode: true,
            enableCache: true,
            enableOxc: false,
            ignoreScripts: true,
            nodeModulesMode: 'normal',
            silent: true,
            requestTimeout: 1000,
            jsrCacheTTL: 0,
            polyfill: '',
            _offset: 0,
        } as any, root, false);
        const info = resolver.resolve('dep-fixture', parentSpec, { operation: ModuleOperation.Require });

        strictEqual(info.localPath, joinPaths(depDir, 'index.js'));
    } finally {
        closeResolverQuietly(resolver);
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts errors: err attaches kind and formatError uses labels and hints', () => {
    const e = err(ErrorKind.ModuleNotFound, 'Cannot find npm:left-pad');
    strictEqual(e.kind, ErrorKind.ModuleNotFound);
    strictEqual((e as Error & { code?: string }).code, 'MODULE_NOT_FOUND');
    const formatted = formatError(e, 'load');
    ok(formatted.includes('Uncaught (in load) Module Not Found'));
    ok(formatted.includes('Cannot find npm:left-pad'));
    ok(formatted.includes('cts cache <entry>'));

    const t = new TransformError('Unexpected token', 'bad.ts', 1, 5);
    strictEqual(t.kind, ErrorKind.TransformError);
    strictEqual(t.fileName, 'bad.ts');
    strictEqual(t.line, 1);
    strictEqual(t.column, 5);
    ok(formatError(t).includes('Transform Error'));
});

Deno.test('cts types: moduleRef prefers explicit module identity', () => {
    strictEqual(moduleRef({ specPath: 'npm:a@1.0.0' }), 'npm:a@1.0.0');
    strictEqual(moduleRef({ specPath: 'npm:a@1.0.0', moduleId: 'npm:a@1.0.0?cjs' }), 'npm:a@1.0.0?cjs');
    const view = moduleViewRef('file:///tmp/mod.ts#cts-view=text', 'text');
    strictEqual(view, 'ctsview:text/file%3A%2F%2F%2Ftmp%2Fmod.ts%23cts-view%3Dtext');
    strictEqual(view.includes('#cts-view='), false);
});
