import { deepStrictEqual, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage upstream npm: dynamic import from npm can load local TS URLs', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dynamic-import-local-ts', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/dynamic-import', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export function dynamicImport(url) { return import(url); }\n',
        });
        await Deno.writeTextFile(join(root, 'add.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
        await Deno.writeTextFile(join(root, 'subtract.mts'), 'export function subtract(a: number, b: number) { return a - b; }\n');
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { dynamicImport } from "npm:@denotest/dynamic-import@1.0.0";
            const { add } = await dynamicImport(new URL("./add.ts", import.meta.url));
            const { subtract } = await dynamicImport(new URL("./subtract.mts", import.meta.url));
            console.log(add(1, 2));
            console.log(subtract(1, 2));
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['3', '-1']);
    });
});

Deno.test({ name: 'cli stage upstream npm: non-analyzable dynamic import can add npm deps', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dynamic-import-add-dep', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/add', '1.0.0', {}, {
            'index.js': 'module.exports.add = (a, b) => a + b;\n',
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/subtract', '1.0.0', {}, {
            'index.js': 'module.exports.subtract = (a, b) => a - b;\n',
        });
        await Deno.writeTextFile(join(root, 'other.ts'), 'export { subtract } from "npm:@denotest/subtract@1.0.0";\n');
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { add } from "npm:@denotest/add@1.0.0";
            console.log(add(1, 2));
            const fileName = "other.ts";
            const { subtract } = await import("./" + fileName);
            console.log(subtract(3, 2));
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['3', '1']);
    });
});

Deno.test({ name: 'cli stage upstream npm: direct non-analyzable dynamic npm import resolves cached package', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dynamic-import-specifier', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/add', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export function add(a, b) { return a + b; }\n',
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            const specifier = "npm:@denotest/add@1.0.0";
            const { add } = await import(specifier);
            console.log(add(1, 2));
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), '3');
    });
});

Deno.test({ name: 'cli stage upstream npm: dynamic import reuses the same cached npm package instance', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dynamic-import-reuse-package', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/counter', '1.0.0', {
            type: 'module',
        }, {
            'index.js': [
                'let value = 0;',
                'export function setValue(next) { value = next; }',
                'export function getValue() { return value; }',
            ].join('\n'),
        });
        await Deno.writeTextFile(join(root, 'other.ts'), `
            import { getValue, setValue } from "npm:@denotest/counter@1.0.0";
            console.log("other-before", getValue());
            setValue(2);
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { getValue, setValue } from "npm:@denotest/counter@1.0.0";
            setValue(1);
            const fileName = "other.ts";
            await import("./" + fileName);
            console.log("main-after", getValue());
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, '--reload', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['other-before 1', 'main-after 2']);
    });
});

Deno.test({ name: 'cli stage upstream npm: common CJS package features resolve from cache', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-cjs-package-features', async (root) => {
        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`]);
        strictEqual(setup.code, 0, setup.stderr);

        await writeCachedNpmPackage(cacheDir, '@denotest/specifier-two-slashes', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export function add(a, b) { return a + b; }\n',
        });
        await writeCachedNpmMeta(cacheDir, '@denotest/specifier-two-slashes', {
            '1.0.0': {
                version: '1.0.0',
                dist: { tarball: 'https://example.invalid/specifier-two-slashes-1.0.0.tgz' },
            },
        }, { latest: '1.0.0' });
        await writeCachedNpmPackage(cacheDir, 'globals', '13.17.0', {}, {
            'index.js': 'module.exports = require("./globals.json");\n',
            'globals.json': JSON.stringify({ devtools: { Chrome: true } }),
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/cjs-pkg-imports', '1.0.0', {
            imports: {
                '#value': './value.js',
                '#nested/*': './nested/*.js',
            },
        }, {
            'index.js': [
                'const value = require("#value");',
                'const nested = require("#nested/name");',
                'module.exports = { value: value.value, nested: nested.name };',
            ].join('\n'),
            'value.js': 'exports.value = 5;\n',
            'nested/name.js': 'exports.name = "nested";\n',
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/builtin-module-module', '1.0.0', {}, {
            'index.js': [
                'const moduleBuiltin = require("module");',
                'exports.createRequire = typeof moduleBuiltin.createRequire;',
                'exports.Module = typeof moduleBuiltin.Module;',
                'exports.same = moduleBuiltin.Module === moduleBuiltin.default?.Module || moduleBuiltin.Module === moduleBuiltin;',
            ].join('\n'),
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { add } from "npm:@denotest/specifier-two-slashes";
            import globals from "npm:globals@13.17.0";
            import importsPkg from "npm:@denotest/cjs-pkg-imports@1.0.0";
            import builtin from "npm:@denotest/builtin-module-module@1.0.0";
            console.log(add(1, 2));
            console.log(globals.devtools.Chrome);
            console.log(importsPkg.value, importsPkg.nested);
            console.log(builtin.createRequire, builtin.Module, builtin.same);
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            '3',
            'true',
            '5 nested',
            'function function true',
        ]);
    });
});

Deno.test({ name: 'cli stage upstream npm: CJS packages can require deps subpaths and ESM', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-cjs-deps-subpaths-esm', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/dep', '1.0.0', {}, {
            'index.js': 'exports.root = "dep-root";\n',
            'sub/path.js': 'exports.sub = require("..").root + ":sub";\n',
            'directory/package.json': JSON.stringify({ main: './chosen.cjs', module: './wrong.js', exports: './wrong.js' }),
            'directory/chosen.cjs': 'module.exports = "directory-main";\n',
            'directory/index.js': 'module.exports = "wrong-index";\n',
            'directory/wrong.js': 'module.exports = "wrong-policy";\n',
            'directory/sub/entry.js': 'module.exports = require("..");\n',
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/cjs-with-deps', '1.0.0', {
            dependencies: { '@denotest/dep': '1.0.0' },
        }, {
            'index.js': [
                'exports.depRoot = require("@denotest/dep").root;',
                'exports.depSub = require("@denotest/dep/sub/path").sub;',
                'exports.directoryMain = require("@denotest/dep/directory/sub/entry");',
            ].join('\n'),
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/cjs-require-esm', '1.0.0', {}, {
            'index.js': [
                'exports.Test = require("./esm.mjs");',
                'exports.local = require("./folder/entry").value;',
            ].join('\n'),
            'esm.mjs': 'export class Test { static value = 42; }\n',
            'folder/entry.js': 'exports.value = require("..").Test.Test.value;\n',
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import withDeps from "npm:@denotest/cjs-with-deps@1.0.0";
            import * as requireEsm from "npm:@denotest/cjs-require-esm@1.0.0";
            console.log(withDeps.depRoot);
            console.log(withDeps.depSub);
            console.log(withDeps.directoryMain);
            console.log(requireEsm.Test.Test.value);
            console.log(requireEsm.default.Test.Test.value);
            console.log(requireEsm.default.Test === requireEsm.Test, Object.hasOwn(requireEsm, "module.exports"));
            console.log(requireEsm.local);
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            'dep-root',
            'dep-root:sub',
            'directory-main',
            '42',
            '42',
            'true false',
            '42',
        ]);
    });
});

Deno.test({ name: 'cli stage upstream npm: package createRequire validates inputs and loads package files', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-create-require', async (root) => {
        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`]);
        strictEqual(setup.code, 0, setup.stderr);

        await writeCachedNpmPackage(cacheDir, '@denotest/create-require', '1.0.0', {
            type: 'module',
        }, {
            'index.js': [
                'import { createRequire } from "node:module";',
                'const reqFromUrl = createRequire(import.meta.url);',
                'const reqFromUrlObject = createRequire(new URL(import.meta.url));',
                'console.log(typeof reqFromUrl);',
                'console.log(reqFromUrl("./fixture.cjs").value);',
                'console.log(reqFromUrlObject("./package.json").name);',
                'for (const value of ["https://example.com/", 1, "foo", "./foo"]) {',
                '  try { createRequire(value); } catch (err) { console.log(err instanceof TypeError, String(err).includes("file URL object")); }',
                '}',
            ].join('\n'),
            'fixture.cjs': 'exports.value = "fixture";\n',
        });
        await Deno.writeTextFile(join(root, 'main.ts'), 'import "npm:@denotest/create-require@1.0.0";\n');

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            'function',
            'fixture',
            '@denotest/create-require',
            'true true',
            'true true',
            'true true',
            'true true',
        ]);
    });
});

Deno.test({ name: 'cli stage upstream npm: CJS and ESM package condition interop matches runtime entry', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dual-condition-interop', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/dual-cjs-esm', '1.0.0', {
            type: 'module',
            exports: {
                '.': {
                    import: './esm.js',
                    require: './cjs.cjs',
                },
            },
        }, {
            'esm.js': 'export function getKind() { return "esm"; }\n',
            'cjs.cjs': 'exports.getKind = () => "cjs";\n',
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/cjs-import-dual', '1.0.0', {
            dependencies: { '@denotest/dual-cjs-esm': '1.0.0' },
        }, {
            'index.js': 'module.exports = require("@denotest/dual-cjs-esm");\n',
        });
        await writeCachedNpmMeta(cacheDir, '@denotest/cjs-import-dual', {
            '1.0.0': {
                version: '1.0.0',
                dist: { tarball: 'https://example.invalid/cjs-import-dual-1.0.0.tgz' },
            },
        }, { latest: '1.0.0' });
        await writeCachedNpmPackage(cacheDir, '@denotest/cjs-default-export', '1.0.0', {}, {
            'index.js': [
                'exports.default = () => 1;',
                'exports.named = () => 2;',
                'exports.MyClass = class MyClass { static someStaticMethod() { return "static method"; } };',
            ].join('\n'),
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/esm-import-cjs-default', '1.0.0', {
            type: 'module',
            dependencies: { '@denotest/cjs-default-export': '1.0.0' },
        }, {
            'index.js': [
                'import cjsDefault from "@denotest/cjs-default-export";',
                'export default function getValue() { return cjsDefault.default() + 4; }',
            ].join('\n'),
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { getKind } from "npm:@denotest/cjs-import-dual@1";
            import cjsDefault, { MyClass, named } from "npm:@denotest/cjs-default-export@1.0.0";
            import * as cjsNamespace from "npm:@denotest/cjs-default-export@1.0.0";
            import esmDefault from "npm:@denotest/esm-import-cjs-default@1.0.0";
            console.log(getKind());
            console.log(cjsDefault.default(), named(), MyClass.someStaticMethod());
            console.log(cjsNamespace.default.default(), cjsNamespace.named());
            console.log(cjsNamespace.default === cjsDefault, Object.hasOwn(cjsNamespace, "module.exports"));
            console.log(esmDefault());
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            'cjs',
            '1 2 static method',
            '1 2',
            'true false',
            '5',
        ]);
    });
});
