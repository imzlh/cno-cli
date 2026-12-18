import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { createRequire } from '../../cno/src/node/module/mod.ts';
import { createConfig } from '../../cts/src/config.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { ModuleOperation } from '../../cts/src/types.ts';
import { joinPaths, toFileUrl } from '../../cts/src/utils/path.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('require.resolve: inspects local state without loading or fetching', async () => {
    await withTempDir('require-inspection', async root => {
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
        const sourceParents: Array<string | undefined> = [];
        const resolve = application.resolver.resolve;
        application.resolver.resolve = function (specifier, parent, attributes, sourceParentPath) {
            calls.push({ specifier, cachedOnly: application.config.cachedOnly });
            sourceParents.push(sourceParentPath);
            if (specifier === 'registry-probe') {
                throw Object.assign(new Error('registry probe'), {
                    code: application.config.cachedOnly ? 'MODULE_NOT_FOUND' : 'FETCH_PATH',
                });
            }
            return resolve.call(this, specifier, parent, attributes, sourceParentPath);
        };
        try {
            const require = createRequire(filename);
            strictEqual(require.resolve('./local.js').replaceAll('\\', '/'), dependency);
            strictEqual(application.runtime.graph.get(toFileUrl(dependency)), undefined);
            deepStrictEqual(calls, [{ specifier: './local.js', cachedOnly: true }]);

            throws(() => require.resolve('registry-probe'), { code: 'MODULE_NOT_FOUND' });
            throws(() => require('registry-probe'), { code: 'FETCH_PATH' });
            deepStrictEqual(calls.slice(1), [
                { specifier: 'registry-probe', cachedOnly: true },
                { specifier: 'registry-probe', cachedOnly: false },
            ]);
            strictEqual(application.config.cachedOnly, false);

            const callCount = calls.length;
            const inline = await application.runtime.evaluateSource(
                'export const resolved = require.resolve("./local.js");',
                'inline:require-inspection',
                { localPath: filename },
            );
            strictEqual((inline.resolved as string).replaceAll('\\', '/'), dependency);
            strictEqual(application.runtime.graph.get(toFileUrl(dependency)), undefined);
            deepStrictEqual(calls.slice(callCount), [{ specifier: './local.js', cachedOnly: true }]);
            strictEqual(sourceParents.at(-1), filename);

            const count = calls.length;
            for (const specifier of ['fs', 'node:fs', 'node:test']) {
                strictEqual(require.resolve(specifier), specifier);
                strictEqual(require.resolve.paths(specifier), null);
            }
            strictEqual(calls.length, count);
            const paths = require.resolve.paths('some-pkg');
            ok(Array.isArray(paths) && paths.length > 1);
            ok(paths.every(path => path.endsWith('node_modules')));
            deepStrictEqual(require.resolve.paths('./local.js'), [resolvePath(root)]);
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
