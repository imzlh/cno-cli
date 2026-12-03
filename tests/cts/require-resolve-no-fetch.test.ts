import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from '../../cno/src/node/module/mod.ts';
import { createConfig } from '../../cts/src/config.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { ModuleOperation } from '../../cts/src/types.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('require.resolve: inspects local state without loading or fetching', async () => {
    await withTempDir('require-inspection', root => {
        const directory = root.replaceAll('\\', '/');
        const filename = joinPaths(directory, 'entry.js');
        const dependency = joinPaths(directory, 'local.js');
        writeFileSync(filename, 'export {};');
        writeFileSync(dependency, 'throw new Error("inspection evaluated source");');
        const application = createLoaderApplication({
            cacheDir: joinPaths(directory, 'cache'), disableLock: true,
            enableCache: false, enableOxc: false, silent: true,
        }, directory);
        const calls: Array<{ specifier: string; cachedOnly: boolean }> = [];
        const resolve = application.resolver.resolve;
        application.resolver.resolve = function (specifier, parent, attributes) {
            calls.push({ specifier, cachedOnly: application.config.cachedOnly });
            if (specifier === 'registry-probe') {
                throw Object.assign(new Error('registry probe'), {
                    code: application.config.cachedOnly ? 'MODULE_NOT_FOUND' : 'FETCH_PATH',
                });
            }
            return resolve.call(this, specifier, parent, attributes);
        };
        try {
            const require = createRequire(filename);
            strictEqual(require.resolve('./local.js').replaceAll('\\', '/'), dependency);
            strictEqual(application.runtime.graph.get(dependency), undefined);
            deepStrictEqual(calls, [{ specifier: './local.js', cachedOnly: true }]);

            throws(() => require.resolve('registry-probe'), { code: 'MODULE_NOT_FOUND' });
            throws(() => require('registry-probe'), { code: 'FETCH_PATH' });
            deepStrictEqual(calls.slice(1), [
                { specifier: 'registry-probe', cachedOnly: true },
                { specifier: 'registry-probe', cachedOnly: false },
            ]);
            strictEqual(application.config.cachedOnly, false);

            const count = calls.length;
            for (const specifier of ['fs', 'node:fs', 'node:test']) {
                strictEqual(require.resolve(specifier), specifier);
                strictEqual(require.resolve.paths(specifier), null);
            }
            strictEqual(calls.length, count);
            const paths = require.resolve.paths('some-pkg');
            ok(Array.isArray(paths) && paths.length > 1);
            ok(paths.every(path => path.endsWith('node_modules')));
            deepStrictEqual(require.resolve.paths('./local.js'), [root]);
        } finally {
            application.resolver.resolve = resolve;
            application.cleanup();
        }
    });
});

Deno.test('resolveForInspection: store misses stay local and restore fetching policy', async () => {
    await withTempDir('require-store-inspection', root => {
        const directory = root.replaceAll('\\', '/');
        const cacheDir = joinPaths(directory, 'cache');
        const projectDir = joinPaths(directory, 'project');
        const dependency = joinPaths(cacheDir, 'npm', 'dep@1.0.0');
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(dependency, { recursive: true });
        writeFileSync(join(dependency, 'index.js'), 'module.exports = 1;');
        writeFileSync(join(dependency, 'package.json'), JSON.stringify({
            name: 'dep', version: '1.0.0', main: 'index.js',
        }));
        const config = createConfig({
            cacheDir, lockDir: projectDir, enableNode: false, enableHttp: false,
            enableJsr: false, silent: true, disableLock: true, ignoreScripts: true,
        });
        const resolver = new ModuleResolver(config, projectDir, true);
        try {
            strictEqual(config.cachedOnly, false);
            const parent = joinPaths(projectDir, 'entry.js');
            const hit = resolver.resolveForInspection('npm:dep@1.0.0', parent, {
                operation: ModuleOperation.Require,
            });
            ok(hit.localPath.includes('dep@1.0.0'));
            throws(() => resolver.resolveForInspection('npm:dep@^2.0.0', parent, {
                operation: ModuleOperation.Require,
            }), /cache|not found|Cannot find|cached-only/i);
            strictEqual(config.cachedOnly, false);
        } finally {
            resolver.close();
        }
    });
});

Deno.test('structural: download diagnostics go to stderr', () => {
    const source = readFileSync(join(import.meta.dirname!, '../../cts/src/utils/log.ts'), 'utf8');
    const start = source.indexOf('download(url: string)');
    ok(start >= 0);
    const body = source.slice(start, start + 200);
    ok(body.includes('nativeError'));
    ok(!body.includes('nativeLog'));
});
