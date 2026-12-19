import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage upstream npm: invalid static package specifier fails before entry completes', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-invalid-static-specifier', async (root) => {
        await Deno.writeTextFile(join(root, 'main.js'), `
            import * as foo from "npm:@foo";
            console.log(foo);
        `);

        const result = await runCno(['run', 'main.js'], root);
        strictEqual(result.code, 1);
        ok(result.stderr.includes('Invalid scoped package') || result.stderr.includes('Invalid package'), result.stderr);
        ok(!result.stdout.includes('[object Module]'), result.stdout);
    });
});

Deno.test({ name: 'cli stage upstream npm: invalid dynamic package specifier is catchable', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-invalid-dynamic-specifier', async (root) => {
        await Deno.writeTextFile(join(root, 'main.ts'), `
            try {
                await import("npm:@foo");
                console.log("UNREACHABLE");
            } catch (err) {
                console.log("FAILED");
                console.log(err instanceof Error);
            }
            console.log("DONE");
        `);

        const result = await runCno(['run', '--reload', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['FAILED', 'true', 'DONE']);
    });
});

Deno.test({ name: 'cli stage upstream npm: missing dynamic package version is catchable', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-missing-dynamic-version', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmMeta(cacheDir, '@denotest/esm-basic', {
            '1.0.0': {
                version: '1.0.0',
                dist: { tarball: 'https://example.invalid/esm-basic-1.0.0.tgz' },
            },
        }, { latest: '1.0.0' });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            try {
                await import("npm:@denotest/esm-basic@99.99.99");
                console.log("UNREACHABLE");
            } catch (err) {
                console.log("FAILED");
                console.log(err instanceof Error);
                console.log(String(err).includes("99.99.99"));
            }
            console.log("DONE");
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['FAILED', 'true', 'true', 'DONE']);
    });
});

Deno.test({ name: 'cli stage upstream npm: missing package subpaths fail without fallback', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-missing-subpath', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/subpath', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export const ok = true;\n',
        });
        await Deno.writeTextFile(join(root, 'cached.ts'), `
            import value from "npm:@denotest/subpath@1.0.0/non-existent";
            console.log(value);
        `);

        const cached = await runCno(['run', `--cache-dir=${cacheDir}`, 'cached.ts'], root);
        strictEqual(cached.code, 1);
        ok(cached.stderr.includes('non-existent') || cached.stderr.includes('Cannot resolve'), cached.stderr);

        const pkgDir = join(root, 'node_modules', '@denotest', 'subpath');
        await Deno.mkdir(pkgDir, { recursive: true });
        await Deno.writeTextFile(join(pkgDir, 'package.json'), JSON.stringify({
            name: '@denotest/subpath',
            version: '1.0.0',
            type: 'module',
            main: './index.js',
        }));
        await Deno.writeTextFile(join(pkgDir, 'index.js'), 'export const ok = true;\n');
        await Deno.writeTextFile(join(pkgDir, 'non-existent.js'),
            "export default 'LOCAL_FALLBACK';\n");
        await Deno.writeTextFile(join(root, 'node_modules_entry.ts'), `
            import value from "npm:@denotest/subpath@1.0.0/non-existent";
            console.log(value);
        `);

        const local = await runCno(['run', `--cache-dir=${cacheDir}`, 'node_modules_entry.ts'], root);
        strictEqual(local.code, 1);
        ok(local.stderr.includes('non-existent') || local.stderr.includes('Cannot resolve'), local.stderr);
    });
});
