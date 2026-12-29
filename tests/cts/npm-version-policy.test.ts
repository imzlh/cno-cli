import { ok, rejects, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { cachedNpmMetaPath, writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { npmNameVersion } from '../../cts/src/utils/misc.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { CacheWorkflow } from '../../src/loader/cache-workflow.ts';

async function seed(cacheDir: string, name: string, versions: string[]) {
    for (const version of versions) {
        await writeCachedNpmPackage(cacheDir, name, version, { main: 'index.js', type: 'module' }, {
            'index.js': 'export const version = ' + JSON.stringify(version) + ';',
        });
    }
}

async function scan(root: string, specs: string[]) {
    const project = joinPaths(root, 'project');
    const entry = joinPaths(project, 'main.ts');
    mkdirSync(project, { recursive: true });
    writeFileSync(entry, specs.map(spec => 'import ' + JSON.stringify('npm:' + spec) + ';').join('\n'));
    const application = createLoaderApplication({
        cacheDir: joinPaths(root, 'cache'), lockDir: project, npmConfigDir: project,
        enableCache: true, enableNode: false, enableHttp: false, enableJsr: false,
        cachedOnly: true, silent: true, disableLock: true, ignoreScripts: true, nodeModulesMode: 'normal',
    }, project, { execution: false });
    try {
        const { modules, errors } = await new CacheWorkflow(application).scan([entry], project);
        const versions = new Map<string, string>();
        for (const { specPath } of modules) {
            const pkg = npmNameVersion(specPath);
            if (pkg) versions.set(pkg.name, pkg.version);
        }
        return { versions, errors };
    } finally {
        application.cleanup();
    }
}

for (const scenario of [
    { name: 'fresh metadata prefers dist-tags.latest', store: ['1.0.0', '99.0.0'], published: ['1.0.0', '2.0.0'], latest: '1.0.0', expected: '1.0.0' },
    { name: 'stale metadata excludes unpublished store versions', store: ['2.20.3', '99.0.0'], published: ['1.0.0', '2.20.3', '15.0.0'], latest: '15.0.0', stale: true, expected: '2.20.3' },
    { name: 'without metadata the highest cached version wins', store: ['0.9.0', '1.0.0', '10.0.0'], expected: '10.0.0' },
    { name: 'cached-only refuses to substitute for missing latest', store: ['1.0.0'], published: ['1.0.0', '15.0.0'], latest: '15.0.0' },
]) {
    Deno.test('npm version policy: ' + scenario.name, () => withPosixTempDir('npm-verpolicy', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const project = joinPaths(root, 'project');
        const name = 'version-policy';
        await seed(cacheDir, name, scenario.store);
        if (scenario.published) {
            mkdirSync(project, { recursive: true });
            const records = Object.fromEntries(scenario.published.map(version => [version, {
                version, dist: { tarball: 'https://registry.invalid/pkg-' + version + '.tgz' },
            }]));
            await writeCachedNpmMeta(cacheDir, name, records, { latest: scenario.latest }, project);
            if (scenario.stale) {
                const path = cachedNpmMetaPath(cacheDir, name, project);
                writeFileSync(path + '.ts', String(Date.now() - 100 * 3600_000));
            }
        }
        if (scenario.expected === undefined) {
            await rejects(scan(root, [name]), /Dependency scan failed with 1 error/);
            return;
        }
        const { versions, errors } = await scan(root, [name]);
        strictEqual(errors.length, 0, JSON.stringify(errors));
        strictEqual(versions.get(name), scenario.expected);
    }));
}

Deno.test('npm version policy: constrained warm-store hits need no metadata and work alongside unversioned imports', () =>
    withPosixTempDir('npm-verpolicy-mixed', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const specs: string[] = [];
        for (let index = 0; index < 12; index++) {
            const name = 'verfast' + index;
            await seed(cacheDir, name, ['1.0.0', '2.3.4']);
            specs.push(name + '@' + ['^1.0.0', '~2.3.0', '2.3.4'][index % 3]);
        }
        const started = performance.now();
        const { versions, errors } = await scan(root, specs);
        const elapsed = performance.now() - started;
        strictEqual(errors.length, 0, JSON.stringify(errors));
        for (let index = 0; index < 12; index++) {
            strictEqual(versions.get('verfast' + index), index % 3 === 0 ? '1.0.0' : '2.3.4');
        }
        ok(!existsSync(joinPaths(cacheDir, 'npm', '.meta')));
        ok(elapsed < 5000, 'constrained store hits took ' + elapsed + ' ms');
        await seed(cacheDir, 'offline', ['3.0.0']);
        const mixed = await scan(root, ['verfast0@^1.0.0', 'offline']);
        strictEqual(mixed.errors.length, 0, JSON.stringify(mixed.errors));
        strictEqual(mixed.versions.get('verfast0'), '1.0.0');
        strictEqual(mixed.versions.get('offline'), '3.0.0');
    }));
