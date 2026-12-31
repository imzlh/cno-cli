import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import {
    extractImportRequests,
    requestSpecifiers,
    isScannablePath,
    isWasmPath,
} from '../../cts/src/scan.ts';
import {
    clearPkgCache,
    createCtx,
    resolveExports,
    resolveImports,
    resolveMain,
    resolvePackagePath,
    resolveSubpath,
    readPkg,
    readPkgFresh,
} from '../../cts/src/resolve/pkg.ts';
import { ModuleOperation } from '../../cts/src/types.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';

function write(root: string, rel: string, content = ''): string {
    const file = joinPaths(root, rel);
    mkdirSync(join(root, ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(file, content);
    return file;
}

function sorted(values: string[]): string[] {
    return values.slice().sort();
}

Deno.test('cts scan: extracts runtime imports and skips type-only references', () => {
    const imports = requestSpecifiers(extractImportRequests(`
        import './side-effect';
        import value, { named } from './value';
        import json from './config.json' with { type: 'json' };
        import type { Shape } from './types';
        import type * as TypeNS from './type-ns';
        import type DefaultType from './default-type';
        import type from './binding-named-type';
        import type, { other } from './type-and-named';
        import type, * as ns from './type-and-namespace';
        export { named as renamed } from './re-export';
        export type { Exported } from './export-types';
        export * from './star';
        const dynamic = import('./dynamic');
        const dynamicWithOptions = import('./dynamic-json', { with: { type: 'json' } });
        const computedDynamic = import('./prefix/' + name);
        const cjs = require('./cjs');
        const computedCjs = require('./prefix/' + name);
        const ignored = require(name);
    `));

    deepStrictEqual(sorted(imports), sorted([
        './side-effect',
        './value',
        './config.json',
        './binding-named-type',
        './type-and-named',
        './type-and-namespace',
        './re-export',
        './star',
        './dynamic',
        './dynamic-json',
        './cjs',
    ]));
});

Deno.test('cts scan: dedupes imports and ignores invalid source', () => {
    deepStrictEqual(requestSpecifiers(extractImportRequests('const x = 1;')), []);
    deepStrictEqual(requestSpecifiers(extractImportRequests('import {')), []);
    throws(() => requestSpecifiers(extractImportRequests('import {', true, true)));
    deepStrictEqual(requestSpecifiers(extractImportRequests(`
        import './same';
        export * from './same';
        require('./same');
    `)), ['./same']);
});

Deno.test('cts scan: finds from-clause after a long named import list', () => {
    // multiaddr registry.js-style: dozens of named bindings exceed the old
    // 80-token findFromString window and dropped "./constants.js" from the
    // pack edge table (compile then failed with "no static edge").
    const names = Array.from({ length: 50 }, (_, i) => `CODE_${i}`).join(', ');
    const source = `import { ${names} } from "./constants.js";\nimport { x } from "./errors.js";\n`;
    deepStrictEqual(sorted(requestSpecifiers(extractImportRequests(source, false))), sorted([
        './constants.js',
        './errors.js',
    ]));
});

Deno.test('cts scan: path helpers match scan extension policy', () => {
    // .mts/.cts are TS-family sources and must be scanned (require/import graph).
    for (const path of ['a.ts', 'a.tsx', 'a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.mts', 'a.cts', 'a.d.ts', 'a.d.cts',
        'a.TS', 'a.TSX', 'a.JS', 'a.JSX', 'a.MJS', 'a.CTS']) {
        ok(isScannablePath(path), path);
    }
    for (const path of ['a.json', 'a.wasm']) {
        strictEqual(isScannablePath(path), false, path);
    }
    ok(isWasmPath('mod.wasm'));
    ok(isWasmPath('mod.WASM'));
    strictEqual(isWasmPath('mod.wasm.js'), false);
});

Deno.test('cts pkg: package metadata rejects non-string type values', () => {
    const root = makePosixTempDir('pkg-invalid-type');
    try {
        for (const [index, value] of ['invalid', ''].entries()) {
            const dir = joinPaths(root, `case-${index}`);
            mkdirSync(dir, { recursive: true });
            writeFileSync(joinPaths(dir, 'package.json'), JSON.stringify({ type: value }));
            strictEqual(readPkg(dir)?.type, value);
        }
        for (const [index, value] of [null, 1, true, []].entries()) {
            const dir = joinPaths(root, `invalid-${index}`);
            mkdirSync(dir, { recursive: true });
            writeFileSync(joinPaths(dir, 'package.json'), JSON.stringify({ type: value }));
            throws(
                () => createCtx(dir),
                (error: unknown) => (error as { code?: unknown }).code === 'ERR_INVALID_PACKAGE_CONFIG',
            );
        }
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: malformed package.json is not treated as a missing manifest', () => {
    const root = makePosixTempDir('pkg-malformed-json');
    try {
        const hasInvalidConfigCode = (error: unknown): boolean =>
            (error as { code?: unknown }).code === 'ERR_INVALID_PACKAGE_CONFIG';
        strictEqual(readPkg(root), null);
        strictEqual(readPkgFresh(root), null);
        const missingDirectory = joinPaths(root, 'missing');
        strictEqual(readPkg(missingDirectory), null);
        strictEqual(readPkgFresh(missingDirectory), null);

        writeFileSync(joinPaths(root, 'package.json'), '{\n');
        throws(() => readPkg(root), hasInvalidConfigCode);
        write(root, 'package.json', JSON.stringify({ main: './broken' }));

        const dir = joinPaths(root, 'broken');
        mkdirSync(dir, { recursive: true });
        writeFileSync(joinPaths(dir, 'package.json'), '{\n');

        throws(() => readPkg(dir), hasInvalidConfigCode);
        throws(() => readPkgFresh(dir), hasInvalidConfigCode);
        throws(() => createCtx(dir), hasInvalidConfigCode);

        write(root, 'broken/index.js');
        const ctx = createCtx(root, { operation: ModuleOperation.Require })!;
        const errorCodes: unknown[] = [];
        for (const resolve of [() => resolveMain(ctx), () => resolveSubpath(ctx, './broken')]) {
            throws(() => {
                try {
                    resolve();
                } catch (error) {
                    errorCodes.push((error as { code?: unknown }).code);
                    throw error;
                }
            }, hasInvalidConfigCode);
        }
        strictEqual(errorCodes[1], errorCodes[0]);

        const notDirectory = write(root, 'not-a-directory', 'file');
        strictEqual(readPkg(notDirectory), null);
        strictEqual(readPkgFresh(notDirectory), null);
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: resolveExports honors import/require conditions and wildcard maps', () => {
    const root = makePosixTempDir('pkg-exports');
    try {
        write(root, 'esm.js');
        write(root, 'cjs.cjs');
        write(root, 'fallback.js');
        write(root, 'custom.js');
        write(root, 'source.mts');
        write(root, 'features/a.js');
        write(root, 'features/b.js');
        writeFileSync(joinPaths(root, 'package.json'), JSON.stringify({
            type: 'module',
            exports: {
                '.': {
                    import: './esm.js',
                    require: './cjs.cjs',
                    default: './fallback.js',
                },
                './features/*': './features/*.js',
                './conditional': { custom: './custom.js', default: './fallback.js' },
                './source': './source.mjs',
            },
        }));

        clearPkgCache();
        const importCtx = createCtx(root)!;
        const requireCtx = createCtx(root, { operation: ModuleOperation.Require })!;
        const dynamicCtx = createCtx(root, { operation: ModuleOperation.DynamicImport })!;
        const customCtx = createCtx(root, { conditions: ['custom'] })!;

        strictEqual(resolveExports(importCtx, '.')?.path, joinPaths(root, 'esm.js'));
        strictEqual(resolveExports(requireCtx, '.')?.path, joinPaths(root, 'cjs.cjs'));
        strictEqual(resolveExports(dynamicCtx, '.')?.path, joinPaths(root, 'esm.js'));
        strictEqual(resolveExports(importCtx, './features/a')?.path, joinPaths(root, 'features/a.js'));
        strictEqual(resolveExports(importCtx, './conditional')?.path, joinPaths(root, 'fallback.js'));
        strictEqual(resolveExports(customCtx, './conditional')?.path, joinPaths(root, 'custom.js'));
        strictEqual(resolveExports(importCtx, './conditional')?.path, joinPaths(root, 'fallback.js'));
        strictEqual(resolveExports(importCtx, './missing'), null);
        const bun = { ...importCtx, bun: true };
        strictEqual(resolveExports(bun, './source')?.path, joinPaths(root, 'source.mts'));
        strictEqual(resolveExports({ ...bun, packageSource: true }, './source')?.path, joinPaths(root, 'source.mjs'));
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: package maps preserve declaration order and explicit blocks', () => {
    const root = makePosixTempDir('pkg-exports-order');
    try {
        write(root, 'default.js');
        write(root, 'import.js');
        write(root, 'private.js');
        write(root, 'fallback/private.js');
        write(root, 'specific/item.js');
        write(root, 'generated/item/item.js');
        write(root, 'extensionless.js');
        write(root, 'sync.js');
        write(root, 'addon.node');
        write(root, 'with-suffix.js');
        writeFileSync(joinPaths(root, 'package.json'), JSON.stringify({
            type: 'module',
            exports: {
                '.': {
                    default: './default.js',
                    import: './import.js',
                },
                './private': null,
                './feature/*': './specific/*',
                './feature/*.js': './typed/*.mjs',
                './*long-item.js': './short-prefix/*.js',
                './double/*': './generated/*/*.js',
                './*': './fallback/*',
                './extensionless': './extensionless',
                './sync': {
                    'module-sync': './sync.js',
                    import: './import.js',
                },
                './addon': {
                    'node-addons': './addon.node',
                    default: './default.js',
                },
                './with-suffix': './with-suffix.js?mode=x#frag',
                './empty*': './fallback/*',
                './many**': './fallback/*',
            },
            imports: {
                '#ordered': {
                    default: './default.js',
                    import: './import.js',
                },
                '#private': null,
                '#external': 'dep/subpath',
                '#exact': './internal',
                '#with-suffix': './with-suffix.js?mode=x#frag',
                '#many**': './fallback/*.js',
                '#*': './fallback/*.js',
                '#feature/*': './specific/*',
                '#feature/*.js': './typed/*.mjs',
                '#*long-item.js': './short-prefix/*.js',
            },
        }));

        clearPkgCache();
        const ctx = createCtx(root)!;
        strictEqual(resolveExports(ctx, '.')?.path, joinPaths(root, 'default.js'));
        strictEqual(resolveExports(ctx, './private'), null, 'exact null must block wildcard fallback');
        strictEqual(resolveExports(ctx, './feature/item')?.path, joinPaths(root, 'specific/item'));
        strictEqual(resolveExports(ctx, './feature/long-item.js')?.path, joinPaths(root, 'typed/long-item.mjs'));
        strictEqual(resolveExports(ctx, './double/item')?.path, joinPaths(root, 'generated/item/item.js'));
        strictEqual(resolveExports(ctx, './extensionless')?.path, joinPaths(root, 'extensionless'));
        strictEqual(resolveExports(ctx, './sync')?.path, joinPaths(root, 'sync.js'));
        strictEqual(resolveExports(ctx, './addon')?.path, joinPaths(root, 'addon.node'));
        strictEqual(resolveExports(ctx, './with-suffix')?.path, joinPaths(root, 'with-suffix.js'));
        strictEqual(resolveExports(ctx, './with-suffix')?.specifierSuffix, '?mode=x#frag');
        strictEqual(resolveExports(ctx, './empty')?.path, joinPaths(root, 'fallback/empty'),
            'empty wildcard matches must fall through to the catch-all');
        strictEqual(resolveExports(ctx, './many-value')?.path, joinPaths(root, 'fallback/many-value'),
            'keys with multiple wildcards must fall through to the catch-all');
        strictEqual(resolveImports(ctx, '#ordered')?.path, joinPaths(root, 'default.js'));
        strictEqual(resolveImports(ctx, '#private'), null, 'exact imports null must block wildcard fallback');
        strictEqual(resolveImports(ctx, '#external')?.path, 'dep/subpath');
        strictEqual(resolveImports(ctx, '#external')?.externalSpecifier, true);
        strictEqual(resolveImports(ctx, '#exact')?.path, joinPaths(root, 'internal'),
            'imports targets must not use extension probing');
        strictEqual(resolveImports(ctx, '#with-suffix')?.path, joinPaths(root, 'with-suffix.js'));
        strictEqual(resolveImports(ctx, '#with-suffix')?.specifierSuffix, '?mode=x#frag');
        strictEqual(resolveImports(ctx, '#many-value')?.path, joinPaths(root, 'fallback/many-value.js'),
            'valid fallback wildcard must win after rejecting a multi-wildcard key');
        strictEqual(resolveImports(ctx, '#feature/item')?.path, joinPaths(root, 'specific/item'));
        strictEqual(resolveImports(ctx, '#feature/long-item.js')?.path, joinPaths(root, 'typed/long-item.mjs'));
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: package map errors and array fallbacks match Node', () => {
    const root = makePosixTempDir('pkg-map-errors');
    try {
        write(root, 'ok.js');
        const setPackage = (exports: unknown, type = 'module') => {
            writeFileSync(joinPaths(root, 'package.json'), JSON.stringify({ type, exports }));
            clearPkgCache();
            return createCtx(root)!;
        };
        const hasCode = (code: string) => (error: NodeJS.ErrnoException) => {
            strictEqual(error.code, code);
            return true;
        };

        throws(() => resolveExports(setPackage({
            '.': './ok.js',
            default: './ok.js',
        }), '.'), hasCode('ERR_INVALID_PACKAGE_CONFIG'));

        throws(() => resolveExports(setPackage({
            '.': { import: '../bad.js', default: './ok.js' },
        }), '.'), hasCode('ERR_INVALID_PACKAGE_TARGET'));

        strictEqual(resolveExports(setPackage({
            '.': ['../bad.js', './ok.js'],
        }), '.')?.path, joinPaths(root, 'ok.js'));
        strictEqual(resolveExports(setPackage({
            '.': ['../bad.js', null],
        }), '.'), null);

        throws(() => resolveExports(setPackage({ '.': './foo%2fbar.js' }), '.'),
            hasCode('ERR_INVALID_MODULE_SPECIFIER'));

        const requireCtx = setPackage({ '.': { require: './ok.js' } });
        strictEqual(resolveExports(requireCtx, '.'), null);
        const requireJs = resolveExports({ ...requireCtx, operation: ModuleOperation.Require }, '.');
        strictEqual(requireJs?.path, joinPaths(root, 'ok.js'));
        const importJs = resolveExports(setPackage({ '.': { import: './ok.js' } }, 'commonjs'), '.');
        strictEqual(importJs?.path, joinPaths(root, 'ok.js'));
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: resolveImports handles direct and wildcard package imports', () => {
    const root = makePosixTempDir('pkg-imports');
    try {
        write(root, 'internal.js');
        write(root, 'lib/foo.js');
        write(root, 'src/add.js');
        writeFileSync(joinPaths(root, 'package.json'), JSON.stringify({
            imports: {
                '#internal': './internal.js',
                '#lib/*': './lib/*.js',
                '#/*': './src/*.js',
            },
        }));

        clearPkgCache();
        const ctx = createCtx(root)!;
        strictEqual(resolveImports(ctx, '#internal')?.path, joinPaths(root, 'internal.js'));
        strictEqual(resolveImports(ctx, '#lib/foo')?.path, joinPaths(root, 'lib/foo.js'));
        strictEqual(resolveImports(ctx, '#/add')?.path, joinPaths(root, 'src/add.js'));
        strictEqual(resolveImports(ctx, '#none'), null);
        for (const spec of ['#', '#foo/']) {
            throws(() => resolveImports(ctx, spec), (error: NodeJS.ErrnoException) => {
                strictEqual(error.code, 'ERR_INVALID_MODULE_SPECIFIER');
                return true;
            });
        }
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: import subpaths are exact while require probes extensions and indexes', () => {
    const root = makePosixTempDir('pkg-main');
    try {
        for (const file of [
            'module-entry.js', 'main-entry.cjs', 'sub/index.js', 'sub/index.ts',
            'directory/chosen.js', 'directory/chosen.ts', 'directory/index.js', 'directory/wrong.js',
            'priority.js', 'priority/index.js', 'ordered.js', 'ordered.ts',
            'nonrecursive/inner/index.js', 'nonrecursive/inner/wrong.js', 'nonrecursive/index.js',
        ]) write(root, file);
        write(root, 'directory/package.json', JSON.stringify({
            main: './chosen', module: './wrong.js', exports: './wrong.js',
        }));
        write(root, 'priority/package.json', JSON.stringify({ main: './index.js' }));
        write(root, 'nonrecursive/package.json', JSON.stringify({ main: './inner' }));
        write(root, 'nonrecursive/inner/package.json', JSON.stringify({ main: './wrong.js' }));
        for (const [name, main] of Object.entries({ dot: '.', missing: './absent', nonstring: 42, absent: undefined })) {
            write(root, `fallback-${name}/package.json`, JSON.stringify({ main }));
            write(root, `fallback-${name}/index.js`);
        }
        write(root, 'extensionless', 'module.exports = 1;\n');
        const untypedDir = joinPaths(root, 'untyped');
        write(root, 'untyped/extensionless', 'export const value = 1;\n');
        writeFileSync(joinPaths(untypedDir, 'package.json'), JSON.stringify({ name: 'untyped' }));
        writeFileSync(joinPaths(root, 'package.json'), JSON.stringify({
            type: 'module',
            module: './module-entry.js',
            main: './main-entry.cjs',
        }));

        clearPkgCache();
        const importCtx = createCtx(root)!;
        const requireCtx = createCtx(root, { operation: ModuleOperation.Require })!;
        const untypedCtx = createCtx(untypedDir)!;
        strictEqual(resolveMain(importCtx)?.path, joinPaths(root, 'module-entry.js'));
        strictEqual(resolveMain(requireCtx)?.path, joinPaths(root, 'main-entry.cjs'));
        strictEqual(resolveSubpath(importCtx, './sub'), null);
        strictEqual(resolveSubpath(importCtx, './directory')?.path, joinPaths(root, 'directory/wrong.js'));
        strictEqual(resolveSubpath(importCtx, './created-later'), null);
        write(root, 'created-later');
        strictEqual(resolveSubpath(importCtx, './created-later')?.path, joinPaths(root, 'created-later'));
        strictEqual(resolveSubpath(requireCtx, './sub')?.path, joinPaths(root, 'sub/index.js'));
        strictEqual(resolveSubpath(importCtx, './module-entry'), null);
        strictEqual(resolveSubpath(requireCtx, './module-entry')?.path, joinPaths(root, 'module-entry.js'));
        for (const [subpath, expected] of Object.entries({
            directory: 'directory/chosen.js',
            priority: 'priority.js',
            nonrecursive: 'nonrecursive/inner/index.js',
            'fallback-dot': 'fallback-dot/index.js',
            'fallback-missing': 'fallback-missing/index.js',
            'fallback-nonstring': 'fallback-nonstring/index.js',
            'fallback-absent': 'fallback-absent/index.js',
        })) {
            strictEqual(resolveSubpath(requireCtx, `./${subpath}`)?.path, joinPaths(root, expected), subpath);
        }
        for (const [subpath, target] of Object.entries({ ordered: 'ordered', sub: 'sub/index', directory: 'directory/chosen' })) {
            for (const exts of [['.ts', '.js'], ['.js', '.ts']]) {
                strictEqual(resolvePackagePath(joinPaths(root, subpath), exts), joinPaths(root, target + exts[0]));
            }
        }
        for (const ctx of [importCtx, requireCtx]) {
            strictEqual(resolveSubpath(ctx, './extensionless')?.path, joinPaths(root, 'extensionless'));
            strictEqual(resolveSubpath(ctx, './extensionless')?.fileKind, 'source');
        }
        strictEqual(resolveSubpath(untypedCtx, './extensionless')?.path, joinPaths(untypedDir, 'extensionless'));
        strictEqual(resolveSubpath(importCtx, './missing'), null);
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts pkg: exports arrays preserve the first valid target URL', () => {
    const root = makePosixTempDir('pkg-array-exports');
    try {
        write(root, 'ok.js');
        writeFileSync(joinPaths(root, 'package.json'), JSON.stringify({
            exports: {
                '.': ['./missing.js', './ok.js'],
            },
        }));

        clearPkgCache();
        const ctx = createCtx(root)!;
        strictEqual(resolveExports(ctx, '.')?.path, joinPaths(root, 'missing.js'));
    } finally {
        clearPkgCache();
        rmSync(root, { recursive: true, force: true });
    }
});
