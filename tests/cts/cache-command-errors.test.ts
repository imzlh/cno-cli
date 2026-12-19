import { strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { prepareLocalSetupSource, runCacheCommand } from './_cache-command.ts';

const decoder = new TextDecoder();

Deno.test({ name: 'cache command: rejects an unwritable lock destination without reporting success', timeout: 30000 }, () =>
    withPosixTempDir('cache-lock-open-fail', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const entry = join(root, 'valid.json');
        const lockDir = joinPaths(root, 'not-a-directory');
        const original = 'preserve the blocking file\n';
        writeFileSync(entry, '{"value":42}\n');
        writeFileSync(lockDir, original);

        const result = await runCacheCommand(root, cacheDir, [entry], lockDir);

        strictEqual(result.code, 1, result.output);
        strictEqual(result.output.includes(joinPaths(lockDir, 'cts.lock')), true, result.output);
        strictEqual(/unable to open|open failed|failed to open|cannot open/i.test(result.output), true, result.output);
        strictEqual(result.output.includes('modules cached'), false, result.output);
        strictEqual(readFileSync(lockDir, 'utf8'), original);
        strictEqual(existsSync(join(lockDir, 'cts.lock')), false);

        const missingEntry = join(root, 'main.ts');
        writeFileSync(missingEntry, "import './missing.ts';\n");
        const failedScan = await runCacheCommand(root, cacheDir, [missingEntry], lockDir);
        strictEqual(failedScan.code, 1, failedScan.output);
        strictEqual(failedScan.output.includes('Dependency scan failed with 1 error(s)'), true, failedScan.output);
        strictEqual(failedScan.output.includes('modules cached'), false, failedScan.output);
        strictEqual(readFileSync(lockDir, 'utf8'), original);
    }));

Deno.test({ name: 'cache command: scans every provided entry file', timeout: 30000 }, () =>
    withPosixTempDir('cache-multi-entry', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const first = join(root, 'first.ts');
        const second = join(root, 'nested', 'second.ts');
        mkdirSync(join(root, 'nested'));
        writeFileSync(first, `import './missing-from-first.ts';\n`);
        writeFileSync(second, `import './missing-from-second.ts';\n`);

        const result = await runCacheCommand(root, cacheDir, [first, second]);

        strictEqual(result.code, 1, result.output);
        strictEqual(/Dependency scan failed with 2 error\(s\)/.test(result.output), true, result.output);
        strictEqual(result.output.includes('missing-from-first.ts'), true, result.output);
        strictEqual(result.output.includes('missing-from-second.ts'), true, result.output);
    }));

Deno.test({ name: 'cache command: releases owned stores on success and every failure path', timeout: 30000 }, () =>
    withPosixTempDir('cache-command-cleanup', async root => {
        prepareLocalSetupSource(root);
        writeFileSync(join(root, 'valid.json'), '{"value":1}\n');
        const harness = join(root, 'cleanup.ts');
        // A second runtime replaces engine hooks. Isolate the command calls so
        // their teardown cannot disturb the test runner's runtime.
        writeFileSync(harness, `
            import { runCache } from ${JSON.stringify(new URL('../../src/commands/cache.ts', import.meta.url).href)};
            import { LockStore } from ${JSON.stringify(new URL('../../cts/src/lock.ts', import.meta.url).href)};
            const stores = Reflect.get(LockStore, 'openStores');
            if (!(stores instanceof Set)) throw new Error('LockStore registry is unavailable');
            const before = new Set(stores);
            const flags = {
                'cache-dir': ${JSON.stringify(joinPaths(root, 'cache'))},
                'lock-dir': ${JSON.stringify(root)},
                'no-oxc': true, 'silent': true, 'ignore-scripts': true,
            };
            const cases = [
                { files: [], error: 'CLI exited with code 1' },
                { files: ['missing-entry.ts'], error: 'CLI exited with code 1' },
                { files: [], scan: true, error: 'Dependency scan failed with 1 error(s)' },
                { files: ['valid.json'], error: '' },
            ];
            for (const testCase of cases) {
                if (testCase.scan) {
                    Deno.writeTextFileSync('deno.json', JSON.stringify({ imports: { missing: './missing-dependency.ts' } }));
                }
                let message = '';
                try { await runCache(testCase.files, flags); }
                catch (error) { message = error instanceof Error ? error.message : String(error); }
                if (testCase.scan) Deno.removeSync('deno.json');
                if (message !== testCase.error) throw new Error('Unexpected command result: ' + message);
                if ([...stores].some(store => !before.has(store))) {
                    throw new Error('Command retained a LockStore after ' + JSON.stringify(testCase.files));
                }
            }
            console.log('CACHE_CLEANUP_OK');
            // The source runtime has replaced the outer CLI's event hooks.
            // Stores were checked before exit; do not resume that outer runtime.
            import.meta.use('os').exit(0);
        `);
        const output = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
            args: ['run', harness], cwd: root,
            env: { NODE_OPTIONS: '', CTS_SILENT: 'true' },
            stdout: 'piped', stderr: 'piped',
        }).output();
        const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);
        strictEqual(output.code, 0, text);
        strictEqual(text.includes('CACHE_CLEANUP_OK'), true, text);
    }));
