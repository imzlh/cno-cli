import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage: test discovers nested tests and reports failures with exit code 1', timeout: 15000 }, async () => {
    await withTempDir('cli-test', async (root) => {
        const nested = join(root, 'nested');
        await Deno.mkdir(nested);
        await Deno.writeTextFile(join(nested, 'sample.test.ts'), `
            import { strictEqual } from 'node:assert';

            Deno.test('sample pass', () => strictEqual(1 + 1, 2));
        `);
        await Deno.writeTextFile(join(root, 'ignored.ts'), `
            throw new Error('should not be discovered');
        `);

        const pass = await runCno(['test', '--concurrency', '1', root], root);
        strictEqual(pass.code, 0, pass.stderr);
        ok(pass.stdout.includes('PASS'), pass.stdout);
        ok(pass.stdout.includes('sample.test.ts'), pass.stdout);
        ok(pass.stdout.includes('✔ 1/1'), pass.stdout);
        ok(!pass.stderr.includes('unknown flag --concurrency'), pass.stderr);

        const failing = join(root, 'failing.test.ts');
        await Deno.writeTextFile(failing, `
            Deno.test('sample fail', () => {
                throw new Error('expected cli failure');
            });
        `);
        const fail = await runCno(['test', failing], root);
        strictEqual(fail.code, 1);
        const failureOutput = fail.stdout + fail.stderr;
        ok(failureOutput.includes('sample fail'), failureOutput);
        ok(failureOutput.includes('expected cli failure'), failureOutput);
        ok(failureOutput.includes('0/1'), failureOutput);
    });
});

Deno.test({ name: 'cli stage: test supports filter fail-fast and permit-no-files', timeout: 20000 }, async () => {
    await withTempDir('cli-test-flags', async (root) => {
        const empty = join(root, 'empty');
        await Deno.mkdir(empty);

        const noFiles = await runCno(['test'], empty);
        strictEqual(noFiles.code, 1);
        ok(noFiles.stderr.includes('No test modules found'), noFiles.stdout + noFiles.stderr);

        const permitNoFiles = await runCno(['test', '--permit-no-files'], empty);
        strictEqual(permitNoFiles.code, 0, permitNoFiles.stderr);
        ok(permitNoFiles.stdout.includes('0/0'), permitNoFiles.stdout);

        const filterDir = join(root, 'filter');
        await Deno.mkdir(filterDir);
        for (const name of ['a_test.ts', 'b_test.ts', 'c_test.ts']) {
            await Deno.writeTextFile(join(filterDir, name), `
                Deno.test('foo', () => {});
                Deno.test('bar', () => { throw new Error('bar should be filtered'); });
            `);
        }
        const filtered = await runCno(['test', '--filter=foo', filterDir], root);
        strictEqual(filtered.code, 0, filtered.stderr);
        ok(filtered.stdout.includes('✔ 3/3'), filtered.stdout);
        ok(!filtered.stderr.includes('bar should be filtered'), filtered.stdout + filtered.stderr);

        const failFastDir = join(root, 'fail-fast');
        await Deno.mkdir(failFastDir);
        const first = join(failFastDir, 'first_test.ts');
        const second = join(failFastDir, 'second_test.ts');
        await Deno.writeTextFile(first, `
            Deno.test('first failure', () => { throw new Error('first boom'); });
            Deno.test('second in same file', () => { throw new Error('should not run same file'); });
        `);
        await Deno.writeTextFile(second, `
            Deno.test('other file failure', () => { throw new Error('should not run other file'); });
        `);

        const failed = await runCno(['test', '--fail-fast', '--concurrency=4', first, second], root);
        strictEqual(failed.code, 1);
        ok(failed.stderr.includes('first failure') || failed.stdout.includes('first failure'), failed.stdout + failed.stderr);
        ok(!failed.stderr.includes('should not run same file'), failed.stdout + failed.stderr);
        ok(!failed.stderr.includes('should not run other file'), failed.stdout + failed.stderr);
    });
});

Deno.test({ name: 'cli stage: test accepts default TypeScript extensionless and --ext entries', timeout: 20000 }, async () => {
    await withTempDir('cli-test-default-ts', async (root) => {
        const extensionless = join(root, 'extensionless');
        await Deno.writeTextFile(extensionless, `
            Deno.test(function foo() {
                const x: string = "foo";
                if (x !== "foo") throw new Error("bad extensionless");
            });
        `);
        const extlessTest = await runCno(['test', '--concurrency=1', extensionless], root);
        strictEqual(extlessTest.code, 0, extlessTest.stderr);
        ok(extlessTest.stdout.includes('PASS'), extlessTest.stdout);
        ok(extlessTest.stdout.includes('extensionless'), extlessTest.stdout);

        const asTsJs = join(root, 'as_ts.js');
        await Deno.writeTextFile(asTsJs, `
            Deno.test(function foo() {
                const x: string = "foo";
                if (x !== "foo") throw new Error("bad ext flag");
            });
        `);
        const extFlag = await runCno(['test', '--concurrency=1', '--ext=ts', asTsJs], root);
        strictEqual(extFlag.code, 0, extFlag.stderr);
        ok(extFlag.stdout.includes('PASS'), extFlag.stdout);
        ok(extFlag.stdout.includes('as_ts.js'), extFlag.stdout);
        ok(!extFlag.stderr.includes('unknown flag --ext'), extFlag.stderr);
    });
});

Deno.test({ name: 'cli stage upstream: CJS re-export analysis reports deterministic first missing dependency', timeout: 15000 }, async () => {
    await withTempDir('cli-cjs-analysis-multiple-errors', async (root) => {
        const pkgDir = join(root, 'node_modules', 'package');
        await Deno.mkdir(pkgDir, { recursive: true });
        await Deno.writeTextFile(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'package',
            version: '1.0.0',
        }));
        await Deno.writeTextFile(join(pkgDir, 'a.js'), `
            var external001 = require("./not_exists.js");
            Object.keys(external001).forEach(function(key) {
                exports[key] = external001[key];
            });
        `);
        await Deno.writeTextFile(join(pkgDir, 'b.js'), `
            var external001 = require("./not_exists2.js");
            Object.keys(external001).forEach(function(key) {
                exports[key] = external001[key];
            });
        `);
        await Deno.writeTextFile(join(pkgDir, 'index.js'), `
            var external001 = require("./a.js");
            Object.keys(external001).forEach(function(key) {
                exports[key] = external001[key];
            });
            var external002 = require("./b.js");
            Object.keys(external002).forEach(function(key) {
                exports[key] = external002[key];
            });
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import * as pkg from "package";
            console.log(pkg);
        `);

        const result = await runCno(['run', 'main.ts'], root);
        strictEqual(result.code, 1);
        ok(result.stderr.includes('not_exists.js'), result.stderr);
        ok(result.stderr.includes('/package/a.js'), result.stderr);
        ok(!result.stderr.includes('not_exists2.js'), result.stderr);
    });
});

Deno.test({ name: 'cli stage upstream: spawned package entry keeps npm parent resolution state', timeout: 20000 }, async () => {
    await withTempDir('cli-spawn-keeps-npm-state', async (root) => {
        const pkgDir = join(root, 'node_modules', '@denotest', 'spawn-keeps-npm-state');
        const depDir = join(pkgDir, 'node_modules', '@denotest', 'add');
        await Deno.mkdir(depDir, { recursive: true });
        await Deno.writeTextFile(join(pkgDir, 'package.json'), JSON.stringify({
            name: '@denotest/spawn-keeps-npm-state',
            version: '1.0.0',
            type: 'module',
            exports: './index.js',
            dependencies: { '@denotest/add': '*' },
        }));
        await Deno.writeTextFile(join(pkgDir, 'index.js'), `
            import { spawnSync } from "node:child_process";
            import { fileURLToPath } from "node:url";

            const result = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve("./spawned.js"))], {
                stdio: "inherit",
            });
            if (result.error) {
                console.error("Failed:", result.error);
                process.exit(1);
            }
            if (result.status !== 0) process.exit(result.status);
        `);
        await Deno.writeTextFile(join(pkgDir, 'spawned.js'), `
            import { add } from "@denotest/add";
            console.log(add(1, 2));
        `);
        await Deno.writeTextFile(join(depDir, 'package.json'), JSON.stringify({
            name: '@denotest/add',
            version: '1.0.0',
            main: './index.js',
        }));
        await Deno.writeTextFile(join(depDir, 'index.js'), 'exports.add = (a, b) => a + b;\n');
        await Deno.writeTextFile(join(root, 'main.ts'), 'import "@denotest/spawn-keeps-npm-state";\n');

        const result = await runCno(['run', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), '3');
    });
});

Deno.test({ name: 'cli stage upstream npm: run resolves package bin entrypoints', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-run-bin', async (root) => {
        const cacheDir = join(root, 'cache');
        const argvSource = 'for (const arg of process.argv.slice(2)) console.log(arg);';
        await writeCachedNpmPackage(cacheDir, '@denotest/bin', '1.0.0', {
            bin: {
                'cli-esm': './cli.mjs',
                'cli-no-ext': './cli-no-ext',
                'cli-cjs': './cli-cjs.js',
            },
        }, {
            'cli-cjs.js': argvSource,
            'cli.mjs': argvSource,
            'cli-no-ext': argvSource,
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/special-chars-in-bin-name', '1.0.0', {
            type: 'module',
            bin: { '\\foo"': './main.mjs' },
        }, {
            'main.mjs': argvSource,
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/single-bin', '1.0.0', {
            bin: './main.mjs',
        }, {
            'main.mjs': 'console.log("single", process.argv.slice(2).join(","));\n',
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/direct-file', '0.6.0', {}, {
            'cli-cjs.js': argvSource,
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/esm-basic', '1.0.0', {
            type: 'module',
            main: './main.mjs',
        }, {
            'main.mjs': 'console.log("not a bin");\n',
        });

        const cacheFlag = `--cache-dir=${cacheDir}`;
        for (const spec of [
            'npm:@denotest/bin@1.0.0/cli-cjs',
            'npm:@denotest/bin@1.0.0/cli-esm',
            'npm:@denotest/bin@1.0.0/cli-no-ext',
            'npm:@denotest/special-chars-in-bin-name@1.0.0/\\foo"',
            'npm:@denotest/direct-file@0.6.0/cli-cjs.js',
        ]) {
            const result = await runCno(['run', cacheFlag, spec, 'this', 'is', 'a', 'test'], root);
            strictEqual(result.code, 0, `${spec}\n${result.stderr}`);
            deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['this', 'is', 'a', 'test'], `${spec}\n${result.stdout}`);
        }

        const single = await runCno(['run', cacheFlag, 'npm:@denotest/single-bin@1.0.0', 'x', 'y'], root);
        strictEqual(single.code, 0, single.stderr);
        strictEqual(single.stdout.trim(), 'single x,y');

        const noBin = await runCno(['run', cacheFlag, 'npm:@denotest/esm-basic@1.0.0'], root);
        strictEqual(noBin.code, 1);
        ok(noBin.stderr.includes('no bin entrypoint'), noBin.stderr);
    });
});

Deno.test({ name: 'cli stage: exec resolves bins from CTS cache, not local node_modules', timeout: 20000 }, async () => {
    await withTempDir('cli-exec-cache-bin', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, 'tool', '1.0.0', {
            bin: { tool: './cli.mjs' },
        }, {
            'cli.mjs': 'console.log("cache");\n',
        });
        await Deno.mkdir(join(root, 'node_modules', '.bin'), { recursive: true });
        await Deno.writeTextFile(join(root, 'node_modules', '.bin', 'tool'), '#!/bin/sh\necho local\n');

        const result = await runCno(['exec', `--cache-dir=${cacheDir}`, 'tool'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'cache');

        await writeCachedNpmPackage(cacheDir, 'extensionless-tool', '1.0.0', {
            bin: { 'extensionless-tool': './cli' },
        }, {
            cli: '#!/usr/bin/env node\nimport { unused } from "./effect.js";\nconsole.log("args:" + JSON.stringify(process.argv.slice(2)));\n',
            'effect.js': 'console.log("side-effect");\nexport const unused = 1;\n',
        });
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'extensionless-tool': '1.0.0' },
            scripts: { extensionless: 'extensionless-tool' },
        }));
        const flags = [`--cache-dir=${cacheDir}`, '--no-lock', '--no-http'];
        const args = ['hello world', '--literal'];
        for (const command of [
            ['run', 'npm:extensionless-tool@1.0.0'],
            ['exec', 'extensionless-tool'],
            ['exec', 'npm:extensionless-tool@1.0.0'],
            ['task', 'extensionless'],
        ]) {
            const output = await runCno([...flags, ...command, ...args], root);
            strictEqual(output.code, 0, `${command.join(' ')}\n${output.stderr}`);
            deepStrictEqual(output.stdout.trim().split(/\r?\n/), ['side-effect', `args:${JSON.stringify(args)}`], command.join(' '));
        }
        const explicitTypeScript = await runCno([...flags, '--ext=ts', 'exec', 'extensionless-tool', ...args], root);
        strictEqual(explicitTypeScript.code, 0, explicitTypeScript.stderr);
        strictEqual(explicitTypeScript.stdout.trim(), `args:${JSON.stringify(args)}`);
    });
});

Deno.test({ name: 'cli stage: exec without a command prints usage instead of resolving the repl sentinel', timeout: 10000 }, async () => {
    await withTempDir('cli-exec-missing-command', async (root) => {
        const result = await runCno(['exec'], root);
        strictEqual(result.code, 1, result.stderr);
        ok(result.stderr.includes('Usage: cno exec <command> [args…]'), result.stderr);
        ok(!result.stderr.includes('Could not be resolved'), result.stderr);
    });
});
