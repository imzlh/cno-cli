import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage upstream npm: dynamic dependency resolution failures are catchable', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dynamic-resolution-failure', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/esm-basic', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export const ok = true;\n',
        });
        await writeCachedNpmMeta(cacheDir, '@denotest/esm-basic', {
            '1.0.0': {
                version: '1.0.0',
                dist: { tarball: 'https://example.invalid/esm-basic-1.0.0.tgz' },
            },
        }, { latest: '1.0.0' });
        await writeCachedNpmPackage(cacheDir, '@denotest/dep-cannot-parse', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'await import("npm:@denotest/esm-basic@unknown-scheme:unknown");\n',
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            console.log("Hi");
            try {
                await import("npm:@denotest/dep-cannot-parse@1.0.0");
                console.log("UNREACHABLE");
            } catch (err) {
                console.log(err instanceof Error);
                console.log(String(err).includes("@denotest/esm-basic"));
            }
            console.log("Bye");
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['Hi', 'true', 'true', 'Bye']);
    });
});

Deno.test({ name: 'cli stage upstream npm: package code can exec bundled cno and preserve globals', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-exec-and-globals', async (root) => {
        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`]);
        strictEqual(setup.code, 0, setup.stderr);

        await writeCachedNpmPackage(cacheDir, '@denotest/exec-file', '1.0.0', {}, {
            'index.js': [
                'const { execFileSync } = require("node:child_process");',
                'const exe = process.execPath.replace(/ \\\\(deleted\\\\)$/, "");',
                'const out = execFileSync(exe, ["eval", "-p", "\\"Hello, world!\\""], { encoding: "utf8" });',
                'console.log(out.trim());',
            ].join('\n'),
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/globals', '1.0.0', {}, {
            'index.js': [
                'exports.globalIsGlobalThis = global === globalThis;',
                'exports.processIsGlobal = process === globalThis.process;',
                'exports.execArgvIsArray = Array.isArray(process.execArgv);',
                'exports.getFoo = () => globalThis.foo;',
                'exports.ownKeysIncludeConsole = () => Reflect.ownKeys(globalThis).includes("console");',
            ].join('\n'),
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import "npm:@denotest/exec-file@1.0.0";
            import * as globals from "npm:@denotest/globals@1.0.0";
            globalThis.foo = "bar";
            console.log(globals.globalIsGlobalThis);
            console.log(globals.processIsGlobal);
            console.log(globals.execArgvIsArray);
            console.log(globals.getFoo());
            console.log(globals.ownKeysIncludeConsole());
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            'Hello, world!',
            'true',
            'true',
            'true',
            'bar',
            'true',
        ]);
    });
});

Deno.test({ name: 'cli stage upstream npm: package origins resolve mixed-case and raw subpath imports', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-package-origin-imports', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/CAPITALS', '1.0.0', {}, {
            'index.js': 'module.exports = 5;\n',
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/MixedCase', '1.0.0', {
            dependencies: { '@denotest/CAPITALS': '1.0.0' },
        }, {
            'index.js': 'module.exports = require("@denotest/CAPITALS");\n',
        });
        await writeCachedNpmMeta(cacheDir, '@denotest/MixedCase', {
            '1.0.0': {
                version: '1.0.0',
                dist: { tarball: 'https://example.invalid/MixedCase-1.0.0.tgz' },
            },
        }, { latest: '1.0.0' });

        const packageDir = join(root, 'node_modules', 'package');
        await Deno.mkdir(packageDir, { recursive: true });
        await Deno.writeTextFile(join(packageDir, 'package.json'), JSON.stringify({
            name: 'package',
            version: '1.0.0',
            exports: {
                './style.css': './style.css',
            },
        }));
        await Deno.writeTextFile(join(packageDir, 'style.css'), 'div {\\n  border-color: green;\\n}\\n');
        await Deno.writeTextFile(join(root, 'remote.ts'), `
            import value from "npm:@denotest/MixedCase";
            console.log(value);
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import "./remote.ts";
            import bytes from "package/style.css" with { type: "bytes" };
            import text from "package/style.css" with { type: "text" };
            console.log(bytes.length);
            console.log(text.includes("border-color: green"));
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['5', '34', 'true']);
    });
});

Deno.test({ name: 'cli stage upstream npm: bin and package subpaths resolve without explicit versions', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-unversioned-bin-subpaths', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/bin', '1.0.0', {
            type: 'module',
            bin: {
                'cli-esm': './cli.mjs',
            },
        }, {
            'cli.mjs': 'for (const arg of process.argv.slice(2)) console.log(arg);\n',
        });
        await writeCachedNpmMeta(cacheDir, '@denotest/bin', {
            '1.0.0': {
                version: '1.0.0',
                dist: { tarball: 'https://example.invalid/bin-1.0.0.tgz' },
            },
        }, { latest: '1.0.0' });
        await writeCachedNpmPackage(cacheDir, '@denotest/render-dom', '1.0.0', {
            type: 'module',
            exports: {
                '.': './index.js',
                './server': './server.js',
            },
        }, {
            'index.js': 'export const client = "client";\n',
            'server.js': 'export function renderToString(value) { return "<div>" + value + "</div>"; }\n',
        });
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({
            name: 'run-existing-npm-package',
            dependencies: { '@denotest/bin': '1.0.0' },
        }));
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { renderToString } from "npm:@denotest/render-dom@1.0.0/server";
            console.log(renderToString("World"));
        `);

        const bin = await runCno(['run', `--cache-dir=${cacheDir}`, 'npm:@denotest/bin/cli-esm', 'dev', '--help'], root);
        strictEqual(bin.code, 0, bin.stderr);
        deepStrictEqual(bin.stdout.trim().split(/\r?\n/), ['dev', '--help']);

        const subpath = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(subpath.code, 0, subpath.stderr);
        strictEqual(subpath.stdout.trim(), '<div>World</div>');
    });
});

Deno.test({ name: 'cli stage upstream npm: project package names do not shadow npm dependencies', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-same-name-dependency', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/add', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export function add(a, b) { return a + b; }\n',
        });
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({
            name: '@denotest/add',
            version: '1.0.0',
            dependencies: {
                '@denotest/add': '1.0.0',
            },
        }));
        await Deno.writeTextFile(join(root, 'index.ts'), `
            import { add } from "@denotest/add";
            console.log(add(1, 2));
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'index.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), '3');
    });
});

Deno.test({ name: 'cli stage upstream npm: package require can see node_modules folders added at runtime', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-runtime-node-modules-folder', async (root) => {
        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`]);
        strictEqual(setup.code, 0, setup.stderr);

        await writeCachedNpmPackage(cacheDir, '@denotest/require-added-nm-folder', '1.0.0', {}, {
            'index.js': [
                'const { createRequire } = require("node:module");',
                'exports.getValue = () => createRequire(process.cwd() + "/main.js")(".other-package").get();',
            ].join('\n'),
        });
        await Deno.writeTextFile(join(root, 'main.js'), `
            import { getValue } from "npm:@denotest/require-added-nm-folder@1.0.0";
            Deno.mkdirSync("./node_modules/.other-package", { recursive: true });
            Deno.writeTextFileSync("./node_modules/.other-package/package.json", "{}");
            Deno.writeTextFileSync("./node_modules/.other-package/index.js", "exports.get = () => 5;");
            console.log(getValue());
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.js'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), '5');
    });
});

Deno.test({ name: 'cli stage upstream npm: package sources decode lossy UTF-8 without aborting', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-lossy-utf8', async (root) => {
        const cacheDir = join(root, 'cache');
        const encoder = new TextEncoder();
        const esmDir = await writeCachedNpmPackage(cacheDir, '@denotest/lossy-utf8-module', '1.0.0', {
            type: 'module',
        }, {});
        await Deno.writeFile(join(esmDir, 'index.js'), new Uint8Array([
            ...encoder.encode('export default "'),
            0xff, 0xfe, 0xfd,
            ...encoder.encode('";\n'),
        ]));
        const cjsDir = await writeCachedNpmPackage(cacheDir, '@denotest/lossy-utf8-script', '1.0.0', {}, {});
        await Deno.writeFile(join(cjsDir, 'index.js'), new Uint8Array([
            ...encoder.encode('module.exports = "'),
            0xff, 0xfe, 0xfd,
            ...encoder.encode('";\n'),
        ]));
        await Deno.writeTextFile(join(root, 'main.mjs'), `
            import esm from "npm:@denotest/lossy-utf8-module@1.0.0";
            import cjs from "npm:@denotest/lossy-utf8-script@1.0.0";
            const codes = (value) => Array.from(value, (char) => char.charCodeAt(0)).join(",");
            console.log(codes(esm));
            console.log(codes(cjs));
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.mjs'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            '65533,65533,65533',
            '65533,65533,65533',
        ]);
    });
});

Deno.test({ name: 'cli stage upstream npm: cached-only rejects packages missing from cache', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-cached-only', async (root) => {
        const cacheDir = join(root, 'cache');
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import value from "npm:@denotest/not-cached@1.0.0";
            console.log(value);
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, '--cached-only', 'main.ts'], root);
        strictEqual(result.code, 1);
        ok(result.stderr.includes('not-cached'), result.stderr);
        ok(result.stderr.includes('--cached-only'), result.stderr);
        ok(!result.stderr.includes('Download'), result.stderr);
    });
});
