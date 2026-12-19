import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';

Deno.test({ name: 'bun module: unknown bun:* imports fail closed without npm or network fallback', timeout: 110000 }, async () => {
    await withTempDir('bun-module-unknown', async (root) => {
        const specifier = 'bun:not-a-supported-m1-module';
        const caught = join(root, 'caught.ts');
        const staticEntry = join(root, 'static.ts');
        await Deno.writeTextFile(caught, `
            const specifier = ${JSON.stringify(specifier)};
            let dynamic = '';
            let cjs = '';
            let dynamicCode = '';
            let cjsCode = '';
            try {
                await import(specifier);
            } catch (error) {
                dynamic = String(error);
                dynamicCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
            }
            try {
                require(specifier);
            } catch (error) {
                cjs = String(error);
                cjsCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
            }
            console.log('BUN_UNKNOWN:' + JSON.stringify({ dynamic, cjs, dynamicCode, cjsCode }));
        `);
        await Deno.writeTextFile(staticEntry, `import ${JSON.stringify(specifier)};\n`);

        const flags = ['--cached-only', '--no-http', '--no-jsr', '--no-node', '--no-lock', '--no-oxc'];
        const cacheDir = join(root, 'cache-caught');
        prepareCache(cacheDir);
        const caughtResult = await runCno([
            'run',
            `--cache-dir=${cacheDir}`,
            ...flags,
            caught,
        ], root, cacheDir);
        strictEqual(caughtResult.code, 0, outputOf(caughtResult));
        const caughtProbe = jsonLine(caughtResult, 'BUN_UNKNOWN:');
        ok(String(caughtProbe.dynamic).includes(specifier), String(caughtProbe.dynamic));
        ok(String(caughtProbe.cjs).includes(specifier), String(caughtProbe.cjs));
        strictEqual(caughtProbe.dynamicCode, 'ERR_UNKNOWN_BUILTIN_MODULE');
        strictEqual(caughtProbe.cjsCode, 'ERR_UNKNOWN_BUILTIN_MODULE');
        ok(!outputOf(caughtResult).includes('npm package'), outputOf(caughtResult));

        const staticCache = join(root, 'cache-static');
        prepareCache(staticCache);
        const staticResult = await runCno([
            'run',
            `--cache-dir=${staticCache}`,
            ...flags,
            staticEntry,
        ], root, staticCache);
        strictEqual(staticResult.code !== 0, true, outputOf(staticResult));
        ok(outputOf(staticResult).includes(specifier), outputOf(staticResult));
        ok(!outputOf(staticResult).includes('npm package'), outputOf(staticResult));

        let npmCacheExists = false;
        try {
            npmCacheExists = Deno.statSync(join(root, 'cache-caught', 'npm')).isDirectory;
        } catch {
            // A failed bun:* lookup must not create an npm cache namespace.
        }
        strictEqual(npmCacheExists, false);
    });
});
