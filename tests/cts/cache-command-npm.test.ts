import { deepStrictEqual, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { runCacheCommand, seedCachedPackage } from './_cache-command.ts';

Deno.test({ name: 'cache command: remote entry targets do not seed project package dependencies', timeout: 30000 }, () =>
    withPosixTempDir('cache-remote-entry-only', async root => {
        const cacheDir = joinPaths(root, 'cache');
        await seedCachedPackage(cacheDir, 'remote-entry-fixture', '1.0.0');
        await seedCachedPackage(cacheDir, 'project-only-fixture', '1.0.0');
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: {
                'project-only-fixture': '1.0.0',
            },
        }));

        const result = await runCacheCommand(root, cacheDir, ['npm:remote-entry-fixture@1.0.0']);

        strictEqual(result.code, 0, result.output);
        const lock = new LockStore(root, true);
        try {
            strictEqual(lock.getModule('npm:remote-entry-fixture@1.0.0/index.js') !== undefined, true);
            strictEqual(lock.getModule('npm:project-only-fixture@1.0.0/index.js'), undefined);
        } finally {
            lock.close();
        }
    }));

Deno.test({ name: 'cache command: cached-only scans do not trust packages from another cache', timeout: 30000 }, () =>
    withPosixTempDir('cache-cross-cache-boundary', async root => {
        const firstCache = joinPaths(root, 'cache-a');
        const emptyCache = joinPaths(root, 'cache-b');
        await seedCachedPackage(firstCache, 'marked', '15.0.12');
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { marked: '15.0.12' },
        }));
        writeFileSync(join(root, 'main.js'), 'import marked from "marked"; console.log(marked);\n');

        const seeded = await runCacheCommand(root, firstCache, ['main.js']);
        strictEqual(seeded.code, 0, seeded.output);

        const result = await runCacheCommand(root, emptyCache, [], root, {}, ['--cached-only']);
        strictEqual(result.code, 1, result.output);
        strictEqual(result.output.includes('package not found in cache'), true, result.output);
    }));

Deno.test({ name: 'cache command: executes lifecycle scripts for cached npm packages', timeout: 30000 }, () =>
    withPosixTempDir('cache-lifecycle-run', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-fixture@1.0.0');
        const moduleDir = joinPaths(pkgDir, 'lib');
        const nestedDir = joinPaths(pkgDir, 'nested');
        const scripts = {
            install: Deno.build.os === 'windows'
                ? 'cd nested && set "SESSION_VALUE=install" && set "PARENT_ONLY=" && node ../capture.js'
                : 'cd nested && export SESSION_VALUE=install && unset PARENT_ONLY && node ../capture.js',
            postinstall: 'node capture.js',
        };
        mkdirSync(nestedDir, { recursive: true });
        mkdirSync(moduleDir, { recursive: true });
        writeFileSync(join(moduleDir, 'index.js'), `import text from './value.js' with { type: 'text' };\nmodule.exports = text;\n`);
        writeFileSync(join(moduleDir, 'value.js'), 'export const value = 1;\n');
        writeFileSync(join(moduleDir, 'package.json'), JSON.stringify({
            scripts: { install: `node -e "import.meta.use('os').exit(91)"` },
        }));
        writeFileSync(join(pkgDir, 'capture.js'), `
            const os = import.meta.use('os');
            const env = os.environ();
            const record = {
                event: env.npm_lifecycle_event,
                script: env.npm_lifecycle_script,
                name: env.npm_package_name,
                version: env.npm_package_version,
                packageJson: env.npm_package_json,
                cwd: os.cwd.replace(/\\\\/g, '/'),
                session: env.SESSION_VALUE ?? null,
                parent: env.PARENT_ONLY || null,
            };
            const output = record.packageJson.slice(0, -'package.json'.length) + record.event + '.json';
            import.meta.use('fs').writeFile(output,
                import.meta.use('engine').encodeString(JSON.stringify(record)));
        `);
        const manifest = {
            name: 'native-fixture',
            version: '1.0.0',
            main: 'lib/index.js',
            exports: './lib/index.js?copy#view',
            scripts,
        };
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'native-fixture': '1.0.0' },
        }));
        const env = {
            npm_lifecycle_event: 'parent-build',
            npm_lifecycle_script: 'parent-command',
            npm_package_name: 'parent-project',
            npm_package_version: '9.9.9',
            npm_package_json: joinPaths(root, 'package.json'),
            SESSION_VALUE: 'parent',
            PARENT_ONLY: 'parent',
        };
        const assertCaptures = () => {
            for (const lifecycle of ['install', 'postinstall'] as const) {
                deepStrictEqual(JSON.parse(readFileSync(join(pkgDir, lifecycle + '.json'), 'utf8')), {
                    event: lifecycle,
                    script: scripts[lifecycle],
                    name: 'native-fixture',
                    version: '1.0.0',
                    packageJson: joinPaths(pkgDir, 'package.json'),
                    cwd: lifecycle === 'install' ? nestedDir : pkgDir,
                    session: lifecycle === 'install' ? 'install' : 'parent',
                    parent: lifecycle === 'install' ? null : 'parent',
                });
            }
        };
        const seeded = await runCacheCommand(root, cacheDir, [], root, env, ['--ignore-scripts']);
        strictEqual(seeded.code, 0, seeded.output);
        for (const lifecycle of ['install', 'postinstall']) {
            strictEqual(existsSync(join(pkgDir, lifecycle + '.json')), false);
        }
        const warmed = await runCacheCommand(root, cacheDir, [], root, env);
        strictEqual(warmed.code, 0, warmed.output);
        assertCaptures();
        for (const lifecycle of ['install', 'postinstall']) {
            rmSync(join(pkgDir, lifecycle + '.json'));
        }

        const nextCacheDir = joinPaths(root, 'next-cache');
        const nextPackageDir = joinPaths(nextCacheDir, 'npm', 'native-fixture@1.0.0');
        mkdirSync(nextPackageDir, { recursive: true });
        const changed = {
            ...manifest,
            exports: './missing-after-lock.js',
            scripts: { install: `node -e "import.meta.use('os').exit(92)"` },
        };
        writeFileSync(join(nextPackageDir, 'package.json'), JSON.stringify(changed));
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ ...manifest, exports: changed.exports }));

        const ignored = await runCacheCommand(root, nextCacheDir, [], root, env, ['--frozen', '--ignore-scripts', '--cached-only']);
        strictEqual(ignored.code, 0, ignored.output);
        for (const lifecycle of ['install', 'postinstall']) {
            strictEqual(existsSync(join(pkgDir, lifecycle + '.json')), false);
        }
        const result = await runCacheCommand(root, nextCacheDir, [], root, env, ['--frozen', '--cached-only']);

        strictEqual(result.code, 0, result.output);
        assertCaptures();
    }));
