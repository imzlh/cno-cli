import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import Module, * as module from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('module: builtinModules and isBuiltin expose bare builtin names', () => {
    const builtins = module.builtinModules;
    strictEqual(Module.builtinModules, builtins);
    ok(Object.isFrozen(builtins));
    deepStrictEqual(Object.keys(builtins), Array.from(builtins.keys(), String));
    deepStrictEqual(Object.getOwnPropertyDescriptor(builtins, 'length'), {
        value: builtins.length,
        writable: false,
        enumerable: false,
        configurable: false,
    });
    throws(() => builtins.push('not-real'), TypeError);
    ok(module.builtinModules.includes('fs'));
    ok(module.builtinModules.includes('module'));
    ok(!module.builtinModules.includes('node:fs'));
    ok(module.isBuiltin('fs'));
    ok(module.isBuiltin('node:fs'));
    ok(!module.isBuiltin('node:not-real'));
    ok(!module.isBuiltin('internal/errors'));
    // Prefix-only builtins must not shadow same-named user packages.
    ok(!module.isBuiltin('test'), 'bare test is not a builtin');
    ok(!module.isBuiltin('ffi'), 'bare ffi is not a builtin');
    ok(module.isBuiltin('node:ffi'), 'node:ffi is a builtin');
    ok(module.isBuiltin('node:test'), 'node:test is a builtin');
    ok(module.isBuiltin('node:sqlite'), 'node:sqlite is a builtin');
    ok(module.isBuiltin('node:stream/iter'), 'node:stream/iter is a builtin');
    ok(module.isBuiltin('zlib/iter'), 'zlib/iter is a builtin');
    ok(module.builtinModules.includes('node:test'), 'builtinModules lists node:test verbatim');
    ok(module.builtinModules.includes('node:ffi'), 'builtinModules lists node:ffi verbatim');
    ok(module.builtinModules.includes('stream/iter'), 'builtinModules lists stream/iter');
    ok(module.builtinModules.includes('zlib/iter'), 'builtinModules lists zlib/iter');
    ok(!module.builtinModules.includes('test'), 'builtinModules omits bare test');
    ok(!module.builtinModules.includes('ffi'), 'builtinModules omits bare ffi');
    ok(!module.isBuiltin('node:sea'), 'unsupported node:sea is not advertised');
    ok(!module.isBuiltin('node:test/reporters'), 'unsupported reporters are not advertised');
    ok(!module.isBuiltin(''));
    ok(!module.isBuiltin(undefined as unknown as string));
});

Deno.test('module: default export exposes Module static helpers', () => {
    strictEqual(Module.isBuiltin, module.isBuiltin);
    strictEqual(Module.createRequire, module.createRequire);
    strictEqual(Module._cache, module._cache);
    strictEqual(Module.builtinModules, module.builtinModules);
    ok(Module.builtinModules.includes('node:sqlite'));
});

Deno.test('module: runtime builtins are advertised and resolve without lookup paths', () => {
    ok(module.isBuiltin('bun'));
    ok(module.isBuiltin('bun:sqlite'));
    ok(!module.isBuiltin('bun:not-real'));
    ok(module.builtinModules.includes('bun'));
    ok(module.builtinModules.includes('bun:sqlite'));

    const req = module.createRequire(import.meta.url);
    strictEqual(req.resolve('bun'), 'bun');
    strictEqual(req.resolve('bun:sqlite'), 'bun:sqlite');
    strictEqual(req.resolve.paths('bun'), null);
    strictEqual(req.resolve.paths('bun:sqlite'), null);

    const bun = req('bun');
    strictEqual(bun, Reflect.get(globalThis, 'Bun'));
    strictEqual(req('bun'), bun);
    const sqlite = req('bun:sqlite');
    strictEqual(req('bun:sqlite'), sqlite);
});

Deno.test('module: createRequire from filenames, directory paths and file URLs loads and resolves local CJS', () => {
    return withTempDir('node-module', (root) => {
        const dep = path.join(root, 'dep.cjs');
        Deno.writeTextFileSync(dep, 'exports.answer = 42; exports.dirname = __dirname;');

        const filename = path.join(root, 'entry.cjs');
        const fileUrl = pathToFileURL(filename);
        const directory = root + path.sep;
        const directoryUrl = pathToFileURL(directory);
        const sources = [filename, fileUrl.href, fileUrl, directory, directoryUrl.href, directoryUrl];
        if (path.sep === '\\') sources.push(directory.replace(/\\/g, '/'));
        for (const source of sources) {
            const req = module.createRequire(source);
            const loaded = req('./dep.cjs');

            strictEqual(loaded.answer, 42);
            strictEqual(loaded.dirname, root);
            strictEqual(req.resolve('./dep.cjs'), dep);
            deepStrictEqual(req.resolve.paths('./dep.cjs'), [root]);
        }
    });
});

Deno.test('module: require exposes mutable initial exports for CommonJS .js modules', async () => {
    await withTempDir('node-module-mutable-exports', async (root) => {
        const dep = path.join(root, 'dep.js');
        Deno.writeTextFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
        Deno.writeTextFileSync(dep, 'exports.answer = 42; exports.ordinary = Object.getPrototypeOf(exports) === Object.prototype;');
        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const loaded = req('./dep.js') as Record<string, unknown>;
        const imported = await import(pathToFileURL(dep).href) as { default: Record<string, unknown> };

        strictEqual(loaded.answer, 42);
        strictEqual(loaded.ordinary, true);
        strictEqual(loaded, imported.default);
        ok(Object.isExtensible(loaded));
        loaded.answer = 43;
        strictEqual(imported.default.answer, 43);
    });
});

Deno.test('module: require preserves CommonJS result identity and empty .cjs exports', async () => {
    await withTempDir('node-module-cjs-results', async root => {
        const empty = path.join(root, 'empty.cjs');
        Deno.writeTextFileSync(empty, '');
        const replacement = path.join(root, 'replacement.cjs');
        Deno.writeTextFileSync(replacement, 'module.exports = { answer: 42 };');
        const req = module.createRequire(path.join(root, 'entry.cjs'));

        const emptyRequired = req('./empty.cjs') as Record<string, unknown>;
        const emptyImported = await import(pathToFileURL(empty).href) as { default: Record<string, unknown> };
        deepStrictEqual(Object.keys(emptyRequired), []);
        strictEqual(Object.getPrototypeOf(emptyRequired), Object.prototype);
        ok(Object.isExtensible(emptyRequired));
        deepStrictEqual(Object.keys(emptyImported), []);
        strictEqual(emptyImported.default, undefined,
            'static namespace shape follows CTS module semantics, not the .cjs extension');
        ok(!Object.hasOwn(emptyRequired, 'default'));

        const replacementRequired = req('./replacement.cjs') as Record<string, unknown>;
        const replacementImported = await import(pathToFileURL(replacement).href) as { default: Record<string, unknown> };
        strictEqual(replacementRequired.answer, 42);
        strictEqual(replacementRequired, replacementImported.default);
        ok(!Object.hasOwn(replacementRequired, 'default'));
    });
});

Deno.test('module: findPackageJSON distinguishes package roots from nested file scopes without invoking hooks', () => {
    return withTempDir('node-module-find-package', (root) => {
        const entry = path.join(root, 'entry.mjs');
        const base = pathToFileURL(entry);
        const host = path.join(root, 'package.json');
        const dependency = path.join(root, 'node_modules', 'lookup-dep');
        const scoped = path.join(root, 'node_modules', '@lookup', 'scoped');
        const nested = path.join(dependency, 'nested');
        const target = path.join(nested, 'main.mjs');
        const manifest = path.join(dependency, 'package.json');
        const nestedManifest = path.join(nested, 'package.json');
        Deno.mkdirSync(nested, { recursive: true });
        Deno.mkdirSync(scoped, { recursive: true });
        Deno.writeTextFileSync(host, JSON.stringify({ name: 'lookup-host', exports: './entry.mjs' }));
        Deno.writeTextFileSync(manifest, JSON.stringify({ exports: './nested/main.mjs' }));
        Deno.writeTextFileSync(path.join(scoped, 'package.json'), '{}');
        Deno.writeTextFileSync(nestedManifest, '{}');
        Deno.writeTextFileSync(target, 'throw new Error("must not evaluate the target");');

        const hooks = module.registerHooks({ resolve() { throw new Error('unexpected resolve hook'); } });
        try {
            strictEqual(module.findPackageJSON('lookup-host', entry), host);
            strictEqual(module.findPackageJSON('lookup-dep', base.href), manifest);
            strictEqual(module.findPackageJSON('lookup-dep/nested/main.mjs', base), manifest);
            strictEqual(module.findPackageJSON('@lookup/scoped/unexported', entry), path.join(scoped, 'package.json'));
            strictEqual(module.findPackageJSON('./node_modules/lookup-dep/nested/main.mjs', base), nestedManifest);
            strictEqual(module.findPackageJSON('./node_modules/lookup-dep/nested/', entry), nestedManifest);
            strictEqual(Module.findPackageJSON(pathToFileURL(target)), nestedManifest);
            strictEqual(module.findPackageJSON(pathToFileURL(target).href, base), nestedManifest);
            if (path.sep === '/') strictEqual(module.findPackageJSON(target, base.href), nestedManifest);
            throws(() => module.findPackageJSON('./missing.mjs', base), { code: 'ERR_MODULE_NOT_FOUND' });
            throws(() => module.findPackageJSON('fs', base), { code: 'ERR_MODULE_NOT_FOUND' });
            throws(() => module.findPackageJSON('.bad-name', base), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
            throws(() => module.findPackageJSON('node:fs', base), { code: 'ERR_INVALID_URL_SCHEME' });
            throws(() => module.findPackageJSON('./entry.mjs'), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' });
        } finally {
            hooks.deregister();
        }
    });
});

Deno.test('module: require.resolve searches the supplied filesystem directories', () => {
    return withTempDir('node-module-resolve-paths', (root) => {
        const searchDir = path.join(root, 'project');
        const pkgDir = path.join(searchDir, 'node_modules', '@denotest', 'esm-basic');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@denotest/esm-basic',
            version: '1.0.0',
            type: 'module',
            main: './main.mjs',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'main.mjs'), 'export default 1;');

        const caller = path.join(root, 'caller');
        const nestedSearch = path.join(searchDir, 'nested');
        Deno.mkdirSync(caller);
        Deno.mkdirSync(nestedSearch);
        for (const directory of [root, caller, searchDir]) {
            Deno.writeTextFileSync(path.join(directory, 'relative.cjs'), 'module.exports = true;');
        }
        const req = module.createRequire(path.join(caller, 'entry.cjs'));
        const expected = path.join(pkgDir, 'main.mjs');
        strictEqual(req.resolve('@denotest/esm-basic', { paths: [searchDir] }), expected);
        throws(() => req.resolve('@denotest/esm-basic', { paths: [] }), { code: 'MODULE_NOT_FOUND' });

        const relative = path.join(searchDir, 'relative.cjs');
        strictEqual(req.resolve('./relative.cjs'), path.join(caller, 'relative.cjs'));
        for (const [specifier, directory] of [['./relative.cjs', searchDir], ['../relative.cjs', nestedSearch]]) {
            strictEqual(req.resolve(specifier, { paths: [directory] }), relative);
            strictEqual(req.resolve(specifier, { paths: [path.join(root, 'missing', 'nested'), directory] }), relative);
            throws(() => req.resolve(specifier, { paths: [] }), { code: 'MODULE_NOT_FOUND' });
        }
        strictEqual(req.resolve(relative, { paths: [] }), relative);
        strictEqual(req.resolve('node:fs', { paths: [] }), 'node:fs');

        const broken = path.join(searchDir, 'broken');
        const fallback = path.join(root, 'fallback');
        Deno.mkdirSync(broken);
        Deno.mkdirSync(path.join(fallback, 'broken'), { recursive: true });
        Deno.writeTextFileSync(path.join(broken, 'package.json'), '{');
        Deno.writeTextFileSync(path.join(fallback, 'broken', 'index.js'), 'module.exports = true;');
        throws(() => req.resolve('./broken', { paths: [searchDir, fallback] }), { code: 'ERR_INVALID_PACKAGE_CONFIG' });
    });
});

Deno.test('module upstream: require loads node_modules package main entry', () => {
    return withTempDir('node-module-package-main', (root) => {
        const pkgDir = path.join(root, 'node_modules', 'main-entry-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'main-entry-package',
            version: '1.0.0',
            main: './lib/main.cjs',
        }));
        Deno.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'lib', 'main.cjs'), 'module.exports = { kind: "main" };\n');

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        deepStrictEqual(req('main-entry-package'), { kind: 'main' });
        strictEqual(req.resolve('main-entry-package'), path.join(pkgDir, 'lib', 'main.cjs'));

        const localDir = path.join(root, 'lib');
        Deno.mkdirSync(localDir);
        Deno.writeTextFileSync(path.join(localDir, 'package.json'), JSON.stringify({
            main: './chosen.cjs', module: './wrong.js', exports: './wrong.js',
        }));
        Deno.writeTextFileSync(path.join(localDir, 'chosen.cjs'), 'module.exports = { kind: "local-main" };\n');
        Deno.writeTextFileSync(path.join(localDir, 'index.js'), 'module.exports = { kind: "wrong-index" };\n');
        deepStrictEqual(req('./lib'), { kind: 'local-main' });
        strictEqual(req.resolve('./lib'), path.join(localDir, 'chosen.cjs'));
    });
});

Deno.test('module upstream: require.resolve package exports errors expose code', () => {
    return withTempDir('node-module-exports-error-code', (root) => {
        const pkgDir = path.join(root, 'node_modules', 'exports-locked-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'exports-locked-package',
            version: '1.0.0',
            exports: {
                '.': './index.js',
            },
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.js'), 'module.exports = 1;\n');

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        throws(
            () => req.resolve('exports-locked-package/package.json'),
            (error: NodeJS.ErrnoException) => {
                strictEqual(error.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
                return true;
            },
        );
        strictEqual(req.resolve('exports-locked-package'), path.join(pkgDir, 'index.js'));
    });
});

Deno.test('module upstream: package exports use import and require conditions', async () => {
    await withTempDir('node-module-dual-conditions', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'dual-condition-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'dual-condition-package',
            version: '1.0.0',
            type: 'module',
            exports: {
                '.': {
                    import: './mod.mjs',
                    require: './require.cjs',
                },
            },
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'mod.mjs'), 'export const kind = "esm";\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'require.cjs'), 'module.exports.kind = "cjs";\n');
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import { createRequire } from "node:module";
            export const imported = (await import("dual-condition-package")).kind;
            const require = createRequire(import.meta.url);
            export const required = require("dual-condition-package").kind;
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.imported, 'esm');
        strictEqual(ns.required, 'cjs');
    });
});

Deno.test('module upstream: package exports resolve root and pattern ESM entries', async () => {
    await withTempDir('node-module-conditional-exports-patterns', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'conditional-pattern-package');
        Deno.mkdirSync(path.join(pkgDir, 'client'), { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'conditional-pattern-package',
            version: '1.0.0',
            type: 'module',
            exports: {
                '.': {
                    import: './mod.mjs',
                    require: './require.cjs',
                },
                './foo.js': './foo.mjs',
                './client': {
                    import: './client/mod.mjs',
                },
                './client/*': {
                    import: './client/*.mjs',
                },
            },
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'mod.mjs'), 'export default { hello: "from esm" };\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'foo.mjs'), 'export default { hello: "from foo" };\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'client', 'mod.mjs'), 'export default { hello: "from esm client" };\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'client', 'foo.mjs'), 'export default { hello: "from esm client foo" };\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'client', 'bar.mjs'), 'export default { hello: "from esm client bar" };\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'require.cjs'), 'module.exports = { hello: "from cjs" };\n');
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import mod from "conditional-pattern-package";
            import foo from "conditional-pattern-package/foo.js";
            import client from "conditional-pattern-package/client";
            import clientFoo from "conditional-pattern-package/client/foo";
            import clientBar from "conditional-pattern-package/client/bar";

            export const values = [mod.hello, foo.hello, client.hello, clientFoo.hello, clientBar.hello];
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        deepStrictEqual(ns.values, [
            'from esm',
            'from foo',
            'from esm client',
            'from esm client foo',
            'from esm client bar',
        ]);
    });
});

Deno.test('module upstream: ESM import of type commonjs package exposes named exports', async () => {
    await withTempDir('node-module-type-commonjs-import', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'type-commonjs-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'type-commonjs-package',
            version: '1.0.0',
            type: 'commonjs',
            main: './index.js',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.js'), 'exports.add = (a, b) => a + b;\n');
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import { add } from "type-commonjs-package";
            export const result = add(1, 2);
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.result, 3);
    });
});

Deno.test('module upstream: CJS default property is preserved on default import', async () => {
    await withTempDir('node-module-cjs-reexport-collision', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'cjs-reexport-collision-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'cjs-reexport-collision-package',
            version: '1.0.0',
            main: './index.cjs',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.cjs'), `
            module.exports.default = {
                sayHello() {
                    return 'Hi.';
                },
            };
        `);
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import reexportCollision from "cjs-reexport-collision-package";
            export const result = reexportCollision.default.sayHello();
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.result, 'Hi.');
    });
});

Deno.test('module upstream: CJS dynamic import resolves ESM package exports', async () => {
    await withTempDir('node-module-cjs-dynamic-import-exports', async (root) => {
        const cjsDir = path.join(root, 'node_modules', 'cjs-add');
        const esmDir = path.join(root, 'node_modules', 'esm-add');
        Deno.mkdirSync(cjsDir, { recursive: true });
        Deno.mkdirSync(esmDir, { recursive: true });
        Deno.writeTextFileSync(path.join(cjsDir, 'package.json'), JSON.stringify({ name: 'cjs-add' }));
        Deno.writeTextFileSync(path.join(cjsDir, 'index.js'), `
            module.exports.addAsync = async (a, b) => {
                const add = await import("esm-add");
                return add.default(a, b);
            };
        `);
        Deno.writeTextFileSync(path.join(esmDir, 'package.json'), JSON.stringify({
            name: 'esm-add',
            version: '1.0.0',
            type: 'module',
            exports: {
                '.': {
                    import: './index.js',
                },
            },
        }));
        Deno.writeTextFileSync(path.join(esmDir, 'index.js'), 'export default function add(a, b) { return a + b; }\n');

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const cjsAdd = req('cjs-add') as { addAsync(a: number, b: number): Promise<number> };
        strictEqual(await cjsAdd.addAsync(1, 2), 3);
    });
});

Deno.test('module upstream: package imports wildcard works from CJS package internals', () => {
    return withTempDir('node-module-imports-wildcard', (root) => {
        const pkgDir = path.join(root, 'node_modules', 'imports-wildcard-package');
        Deno.mkdirSync(path.join(pkgDir, 'inner', 'add'), { recursive: true });
        Deno.mkdirSync(path.join(pkgDir, 'native'), { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'imports-wildcard-package',
            imports: {
                '#*': {
                    default: './inner/*/index.js',
                },
                '#native/*': {
                    default: './native/*.js',
                },
            },
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.js'), `
            module.exports.add = require("#add");
            module.exports.subtract = require("#native/subtract");
        `);
        Deno.writeTextFileSync(path.join(pkgDir, 'inner', 'add', 'index.js'), `
            module.exports = function add(a, b) { return a + b; };
        `);
        Deno.writeTextFileSync(path.join(pkgDir, 'native', 'subtract.js'), `
            module.exports = function subtract(a, b) { return a - b; };
        `);

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const pkg = req('imports-wildcard-package') as {
            add(a: number, b: number): number;
            subtract(a: number, b: number): number;
        };
        strictEqual(pkg.add(1, 2), 3);
        strictEqual(pkg.subtract(4, 2), 2);
    });
});

Deno.test('module upstream: empty package main falls back to index.js', () => {
    return withTempDir('node-module-empty-main', (root) => {
        const pkgDir = path.join(root, 'node_modules', 'empty-main-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'empty-main-package',
            main: '',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.js'), 'module.exports.add = (a, b) => a + b;\n');

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const pkg = req('empty-main-package') as { add(a: number, b: number): number };
        strictEqual(pkg.add(1, 2), 3);
        strictEqual(req.resolve('empty-main-package'), path.join(pkgDir, 'index.js'));
    });
});

Deno.test('module upstream: typed package js resolves as ESM', async () => {
    await withTempDir('node-module-typed-esm', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'syntax-detected-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'syntax-detected-package',
            type: 'module',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.js'), `
            export function add(a, b) {
                return a + b;
            }
        `);
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import { add } from "syntax-detected-package";
            export const result = add(1, 2);
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.result, 3);
    });
});

Deno.test('module upstream: require-first typed ESM keeps live bindings for later import', async () => {
    await withTempDir('node-module-require-first-implicit-esm', async (root) => {
        const packageDir = path.join(root, 'node_modules', 'implicit-esm-cache-shape');
        Deno.mkdirSync(packageDir, { recursive: true });
        const source = path.join(packageDir, 'index.js');
        Deno.writeTextFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
            name: 'implicit-esm-cache-shape',
            type: 'module',
        }));
        Deno.writeTextFileSync(source, `
            export let value = 0;
            export function bump() { value += 1; }
        `);
        const importer = path.join(root, 'importer.mjs');
        Deno.writeTextFileSync(importer, `
            import * as module from 'implicit-esm-cache-shape';
            export default module;
        `);

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const required = req('implicit-esm-cache-shape') as {
            value: number;
            bump(): void;
        };
        strictEqual(required.value, 0);
        required.bump();
        strictEqual(required.value, 1);

        const { default: imported } = await import(pathToFileURL(importer).href);
        strictEqual(imported.value, 1);
        imported.bump();
        strictEqual(imported.value, 2, 'the later import must retain the ESM live binding');
    });
});

Deno.test('module upstream: CJS re-export of required ESM preserves namespace and names', async () => {
    await withTempDir('node-module-require-esm-reexport', async (root) => {
        Deno.writeTextFileSync(path.join(root, 'add.mjs'), `
            export function add(a, b) {
                return a + b;
            }
        `);
        Deno.writeTextFileSync(path.join(root, 'mod2.cjs'), 'module.exports = require("./add.mjs");\n');
        Deno.writeTextFileSync(path.join(root, 'mod1.cjs'), 'module.exports = require("./mod2.cjs");\n');
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import mod, { add } from "./mod1.cjs";
            export const defaultResult = mod.add(1, 2);
            export const namedResult = add(1, 2);
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.defaultResult, 3);
        strictEqual(ns.namedResult, 3);
    });
});

Deno.test('module: special static export names survive result forwarding without replacing it', async () => {
    await withTempDir('node-module-require-esm-module-exports-reexport', async (root) => {
        Deno.writeTextFileSync(path.join(root, 'add.mjs'), `
            function add(a, b) {
                return a + b;
            }
            export { add as "module.exports" };
        `);
        Deno.writeTextFileSync(path.join(root, 'mod2.cjs'), 'module.exports = require("./add.mjs");\n');
        Deno.writeTextFileSync(path.join(root, 'mod1.cjs'), 'module.exports = require("./mod2.cjs");\n');
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import result from "./mod1.cjs";
            import * as original from "./add.mjs";
            export const sameResult = result === original && require("./mod1.cjs") === original;
            export const sum = result["module.exports"](1, 2);
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.sameResult, true);
        strictEqual(ns.sum, 3);
    });
});

Deno.test('module upstream: node condition MJS re-export of CJS preserves named export', async () => {
    await withTempDir('node-module-cjs-reexport-node-condition', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'node-condition-reexport-package');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'node-condition-reexport-package',
            version: '1.0.0',
            type: 'module',
            exports: {
                '.': {
                    node: './mod.mjs',
                    default: './wrong.mjs',
                },
            },
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'mod.mjs'), 'export { hello } from "./node.cjs";\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'node.cjs'), 'exports.hello = "from node";\n');
        Deno.writeTextFileSync(path.join(pkgDir, 'wrong.mjs'), 'export const hello = "wrong";\n');
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import { hello } from "node-condition-reexport-package";
            export const result = hello;
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.result, 'from node');
    });
});

Deno.test('module: runtime getters retain their source namespace and lexical result', async () => {
    await withTempDir('node-module-cjs-reexport-same-specifier-subfolder', async (root) => {
        const pkgDir = path.join(root, 'node_modules', 'same-specifier-reexport-package');
        Deno.mkdirSync(path.join(pkgDir, 'sub'), { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: 'same-specifier-reexport-package',
            version: '1.0.0',
            main: './index.cjs',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'index.cjs'), `
            const sub = require("./sub");
            Object.defineProperty(exports, "main", { enumerable: true, get() { return 1; } });
            Object.defineProperty(exports, "sub", { enumerable: true, get() { return sub.sub; } });
        `);
        Deno.writeTextFileSync(path.join(pkgDir, 'sub', 'index.cjs'), `
            Object.defineProperty(exports, "sub", { enumerable: true, get() { return 2; } });
        `);
        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import * as module from "same-specifier-reexport-package";
            export const main = module.main;
            export const sub = module.sub;
            export const defaultMain = module.default.main;
            export const defaultSub = module.default.sub;
            export const sameResult = require("same-specifier-reexport-package") === module.default;
            export const hasSyntheticResult = Object.hasOwn(module, "module.exports");
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.main, 1);
        strictEqual(ns.sub, 2);
        strictEqual(ns.defaultMain, 1);
        strictEqual(ns.defaultSub, 2);
        strictEqual(ns.sameResult, true);
        strictEqual(ns.hasSyntheticResult, false);
    });
});

Deno.test('module: extensionless package subpaths share the unified module pipeline', async () => {
    await withTempDir('node-module-extensionless-subpath', async (root) => {
        const esmPkg = path.join(root, 'node_modules', 'extensionless-esm-package');
        Deno.mkdirSync(esmPkg, { recursive: true });
        Deno.writeTextFileSync(path.join(esmPkg, 'package.json'), JSON.stringify({
            name: 'extensionless-esm-package',
            type: 'module',
        }));
        Deno.writeTextFileSync(path.join(esmPkg, 'add'), `
            module.exports.add = (a, b) => a + b;
        `);

        const cjsPkg = path.join(root, 'node_modules', 'extensionless-cjs-package');
        Deno.mkdirSync(cjsPkg, { recursive: true });
        Deno.writeTextFileSync(path.join(cjsPkg, 'package.json'), JSON.stringify({
            name: 'extensionless-cjs-package',
            type: 'commonjs',
        }));
        Deno.writeTextFileSync(path.join(cjsPkg, 'add'), `
            export const add = require("./internal.cjs").add;
        `);
        Deno.writeTextFileSync(path.join(cjsPkg, 'internal.cjs'), `
            module.exports.add = (a, b) => a + b;
        `);

        Deno.writeTextFileSync(path.join(root, 'entry.mjs'), `
            import { add as esmAdd } from "extensionless-esm-package/add";
            import * as cjsNs from "extensionless-cjs-package/add";
            export const esmResult = esmAdd(1, 2);
            export const cjsResult = cjsNs.add(1, 2);
            export const requiredResult = require("extensionless-cjs-package/add").add(1, 2);
        `);

        const ns = await import(pathToFileURL(path.join(root, 'entry.mjs')).href);
        strictEqual(ns.esmResult, 3);
        strictEqual(ns.cjsResult, 3);
        strictEqual(ns.requiredResult, 3);
    });
});

Deno.test('module: Module._cache exposes the same object-like require cache proxy', () => {
    return withTempDir('node-module-cache', (root) => {
        const dep = path.join(root, 'cache-target.cjs');
        Deno.writeTextFileSync(dep, 'module.exports = { value: 42 };');

        const req = module.createRequire(path.join(root, 'entry.cjs'));
        req('./cache-target.cjs');
        const resolved = req.resolve('./cache-target.cjs');

        ok(resolved in Module._cache);
        strictEqual(Module._cache[resolved], module._cache[resolved]);
        ok(Object.keys(Module._cache).includes(resolved));
    });
});

Deno.test('module: createRequire rejects relative paths', () => {
    throws(() => module.createRequire('./relative.js'), TypeError);
});

Deno.test('module upstream: createRequire arity error stack uses node:module prefix', () => {
    throws(
        () => Reflect.apply(module.createRequire, undefined, []),
        (error: unknown) => {
            const stack = String((error as Error).stack);
            ok(stack.includes('node:module'));
            return true;
        },
    );
});

Deno.test('module: _nodeModulePaths includes root node_modules on POSIX', () => {
    if (process.platform === 'win32') return;
    deepStrictEqual(module._nodeModulePaths('/a/b/c'), [
        '/a/b/c/node_modules',
        '/a/b/node_modules',
        '/a/node_modules',
        '/node_modules',
    ]);
});

Deno.test('module: _nodeModulePaths resolves relative input from cwd', () => {
    const first = module._nodeModulePaths('relative/pkg')[0];
    strictEqual(first, path.join(path.resolve('relative/pkg'), 'node_modules'));
});

Deno.test('module: _nodeModulePaths avoids duplicate node_modules segments', () => {
    const paths = module._nodeModulePaths(path.join(process.cwd(), 'testdata', 'node_modules', 'foo'));
    ok(!paths.some((dir) => /node_modules[/\\]node_modules/.test(dir)));
    strictEqual(new Set(paths).size, paths.length);
    strictEqual(paths[1], path.join(process.cwd(), 'testdata', 'node_modules'));
    strictEqual(paths.includes(path.parse(paths[0]!).root + 'node_modules'), true);
});

Deno.test('module upstream: _preloadModules requires modules relative to cwd', () => {
    return withTempDir('node-module-preload', (root) => {
        const previous = Deno.cwd();
        const marker = '__cnoModulePreload';
        Deno.writeTextFileSync(path.join(root, 'preload.cjs'), `globalThis.${marker} = 'loaded';`);
        try {
            delete (globalThis as Record<string, unknown>)[marker];
            Deno.chdir(root);
            (module.Module as typeof module.Module & { _preloadModules(requests: string[]): void })._preloadModules(['./preload.cjs']);
            strictEqual((globalThis as Record<string, unknown>)[marker], 'loaded');
        } finally {
            Deno.chdir(previous);
            delete (globalThis as Record<string, unknown>)[marker];
        }
    });
});

Deno.test('module upstream: runMain loads the current process argv entry', () => {
    return withTempDir('node-module-run-main', (root) => {
        const previousCwd = Deno.cwd();
        const previousArgv = [...globalThis.process.argv];
        const marker = '__cnoModuleRunMain';
        Deno.writeTextFileSync(path.join(root, 'main.cjs'), `globalThis.${marker} = 'ran';`);
        try {
            delete (globalThis as Record<string, unknown>)[marker];
            Deno.chdir(root);
            globalThis.process.argv = [previousArgv[0] ?? 'cno', './main.cjs'];
            (module.Module as typeof module.Module & { runMain(): void }).runMain();
            strictEqual((globalThis as Record<string, unknown>)[marker], 'ran');
        } finally {
            globalThis.process.argv = previousArgv;
            Deno.chdir(previousCwd);
            delete (globalThis as Record<string, unknown>)[marker];
        }
    });
});

Deno.test('module: Module constructor links parents and resolves from filenames', () => {
    const parent = new module.Module('/tmp/parent.js');
    const child = new module.Module('/tmp/a/child.js', parent);

    strictEqual(child.id, '/tmp/a/child.js');
    strictEqual(child.filename, '/tmp/a/child.js');
    strictEqual(child.path, '/tmp/a');
    strictEqual(child.parent, parent);
    strictEqual(parent.children[0], child);
    ok(child.paths.includes('/tmp/a/node_modules'));

    return withTempDir('node-module-parent-id', root => {
        const dependency = path.join(root, 'dep.cjs');
        Deno.writeTextFileSync(dependency, 'module.exports = 42;');
        const custom = new Module('custom-module-id');
        custom.filename = path.join(root, 'entry.cjs');
        custom.paths = Module._nodeModulePaths(root);
        strictEqual(Module._resolveFilename('./dep.cjs', custom), dependency);
        strictEqual(custom.require('./dep.cjs'), 42);

        const originalResolve = Module._resolveFilename;
        let calls = 0;
        try {
            Module._resolveFilename = function (request, parent, isMain, options) {
                calls++;
                return originalResolve.call(this, request, parent, isMain, options);
            };
            strictEqual(custom.require('./dep.cjs'), 42);
            strictEqual(calls, 1);
        } finally {
            Module._resolveFilename = originalResolve;
        }
        strictEqual(custom.id, 'custom-module-id');
        strictEqual(custom.filename, path.join(root, 'entry.cjs'));
    });
});

Deno.test('module: Module.wrap preserves its syntax while _compile uses lexical hosts', () => {
    const wrapped = module.wrap('return __filename;');
    ok(wrapped.startsWith('(function (exports, require, module, __filename, __dirname)'));
    ok(wrapped.endsWith('\n});'));

    const compileInput = '/tmp/compiled.js';
    const compileFilename = path.sep === '\\' ? path.win32.resolve(compileInput) : compileInput;
    const moduleId = 'constructor-module-id';
    const mod = new module.Module(moduleId);
    mod.filename = compileFilename;
    mod._compile(`
        const path = require('node:path');
        exports.basename = path.basename(__filename);
        exports.dirname = __dirname;
        exports.moduleId = module.id;
        exports.filename = module.filename;
        exports.url = import.meta.url;
        export const lexicalResult = module.exports;
    `, compileInput);

    const result = mod.exports;
    deepStrictEqual({
        basename: result.basename,
        dirname: result.dirname,
        moduleId: result.moduleId,
        filename: result.filename,
        url: result.url,
    }, {
        basename: 'compiled.js',
        dirname: path.dirname(compileFilename),
        moduleId,
        filename: compileFilename,
        url: pathToFileURL(compileFilename).href,
    });
    strictEqual(result.default, result.lexicalResult);
    strictEqual(result.lexicalResult.basename, result.basename);
    ok(result !== result.lexicalResult);
});

Deno.test('module: repeated _compile calls with the same filename keep separate module identities', () =>
    withTempDir('node-module-compile-identities', root => {
        const compileFilename = path.join(root, 'repeated-compiled.js');
        Deno.writeTextFileSync(path.join(root, 'dependency.js'), `module.exports = 'relative-dependency';\n`);
        const countKey = '__cnoModuleCompileCount';
        const previous = Object.getOwnPropertyDescriptor(globalThis, countKey);
        Object.defineProperty(globalThis, countKey, { value: 0, writable: true, configurable: true });
        try {
            const key = JSON.stringify(countKey);
            const source = [
                'globalThis[' + key + ']++;',
                'exports.moduleId = module.id;',
                'exports.filename = module.filename;',
                'exports.url = import.meta.url;',
                "exports.relative = require('./dependency.js');",
                'exports.execution = globalThis[' + key + '];',
            ].join('\n');
            const first = new module.Module('first-compile-id');
            first.filename = compileFilename;
            first._compile(source, compileFilename);
            const second = new module.Module('second-compile-id');
            second.filename = compileFilename;
            second._compile(source, compileFilename);

            deepStrictEqual([first.exports, second.exports].map(result => ({
                moduleId: result.moduleId,
                filename: result.filename,
                url: result.url,
                relative: result.relative,
                execution: result.execution,
            })), [
                {
                    moduleId: 'first-compile-id',
                    filename: compileFilename,
                    url: pathToFileURL(compileFilename).href,
                    relative: 'relative-dependency',
                    execution: 1,
                },
                {
                    moduleId: 'second-compile-id',
                    filename: compileFilename,
                    url: pathToFileURL(compileFilename).href,
                    relative: 'relative-dependency',
                    execution: 2,
                },
            ]);
        } finally {
            if (previous === undefined) Reflect.deleteProperty(globalThis, countKey);
            else Object.defineProperty(globalThis, countKey, previous);
        }
}));

Deno.test('module upstream: Module._compile with relative fake filename resolves package requires from cwd', () => {
    return withTempDir('node-module-compile-fake-filename', (root) => {
        const previous = Deno.cwd();
        const pkgDir = path.join(root, 'node_modules', '@denotest', 'cjs-multiple-exports');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@denotest/cjs-multiple-exports',
            exports: {
                './add': './add.cjs',
            },
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'add.cjs'), 'module.exports = (a, b) => a + b;\n');

        try {
            Deno.chdir(root);
            const mod = new module.Module('fake.js');
            mod.paths = module.Module._nodeModulePaths(path.dirname('fake.js'));
            mod._compile(`
                const add = require("@denotest/cjs-multiple-exports/add");
                module.exports = add(1, 2);
            `, 'fake.js');
            strictEqual(mod.exports, 3);
        } finally {
            Deno.chdir(previous);
        }
    });
});

Deno.test('module upstream: Module.prototype._compile can be overridden', () => {
    const originalCompile = module.Module.prototype._compile;
    try {
        module.Module.prototype._compile = function (this: InstanceType<typeof module.Module>, content: string, filename: string) {
            const dirname = path.dirname(filename);
            const wrapped = module.wrap(content);
            const compiled = eval(wrapped) as (
                exports: unknown,
                require: NodeRequire,
                module: InstanceType<typeof module.Module>,
                __filename: string,
                __dirname: string,
            ) => void;
            compiled(this.exports, this.require.bind(this), this, filename, dirname);
            return this.exports;
        };

        const mod = new module.Module('/tmp/override.js');
        const result = mod._compile(`
            exports.clearImmediate = typeof clearImmediate;
            exports.clearTimeout = typeof clearTimeout;
            exports.setImmediate = typeof setImmediate;
            exports.global = typeof global;
        `, '/tmp/override.js') as Record<string, string>;

        deepStrictEqual(result, {
            clearImmediate: 'function',
            clearTimeout: 'function',
            setImmediate: 'function',
            global: 'object',
        });
    } finally {
        module.Module.prototype._compile = originalCompile;
    }
});

Deno.test('module: exported _compile preserves namespaces and exact result replacements', () => {
    const result = module._compile('exports.value = require("node:path").basename(__filename);', '/tmp/direct.js') as {
        value: string;
        default: { value: string };
    };
    strictEqual(result.value, 'direct.js');
    strictEqual(result.default.value, result.value);
    ok(result !== result.default);
    strictEqual(module._compile('module.exports = 17;', '/tmp/direct-result.js'), 17);
});

// specs/node/require_export_from_parent_with_no_filename
Deno.test('module upstream: Module._compile resolves packages from parent paths with relative filename', () => {
    return withTempDir('node-module-require-from-string', (root) => {
        const pkgDir = path.join(root, 'node_modules', '@denotest', 'cjs-multiple-exports');
        Deno.mkdirSync(pkgDir, { recursive: true });
        Deno.writeTextFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@denotest/cjs-multiple-exports',
            version: '1.0.0',
            main: './add.js',
        }));
        Deno.writeTextFileSync(path.join(pkgDir, 'add.js'), 'module.exports = (a, b) => a + b;\n');

        const cwd = Deno.cwd();
        try {
            Deno.chdir(root);
            const filename = 'fake.js';
            const paths = Module._nodeModulePaths(path.dirname(filename));
            const m = new Module(filename, module.parent as Module | null);
            m.paths = paths;
            m._compile(`
                const add = require("@denotest/cjs-multiple-exports/add");
                exports.result = add(1, 2);
            `, filename);
            strictEqual(m.exports.result, 3);
        } finally {
            Deno.chdir(cwd);
        }
    });
});
