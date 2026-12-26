import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { jsonLine, outputOf, prepareCache, type CommandResult } from '../_helpers/bun-cli.ts';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { makeNpmTarball } from '../_helpers/npm-tarball.ts';
import { withTempDir } from '../_helpers/temp.ts';

interface RegistryFixture {
    base: string;
    cache: string;
    project: string;
    globalConfig: string;
    projectConfig: string;
    manifest: string;
    requests: string[];
    invoke(args: string[], env?: Record<string, string>): Promise<CommandResult>;
    publish(name: string, fields: Record<string, unknown>, files: Record<string, string>): void;
}

async function withRegistry(check: (fixture: RegistryFixture) => Promise<void>) {
    await withTempDir('bun-registry', async root => {
        const home = join(root, 'home');
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const userConfig = join(home, 'user.npmrc');
        const globalConfig = join(home, '.bunfig.toml');
        const projectConfig = join(project, 'bunfig.toml');
        const manifest = join(project, 'package.json');
        Deno.mkdirSync(home);
        Deno.mkdirSync(project);
        prepareCache(cache);
        const requests: string[] = [];
        const metadata = new Map<string, object>();
        const archives = new Map<string, Uint8Array>();
        const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, request => {
            const path = decodeURIComponent(new URL(request.url).pathname);
            requests.push(request.headers.has('authorization') ? 'unexpected authorization' : path);
            if (path.endsWith('.tgz')) {
                const archive = archives.get(path);
                return archive ? new Response(archive) : new Response(null, { status: 404 });
            }
            const name = path.slice(path.indexOf('/', 1) + 1);
            return Response.json({
                'dist-tags': { latest: '1.0.0', next: '1.0.0' },
                versions: { '1.0.0': metadata.get(name) ?? { version: '1.0.0' } },
            });
        });
        const base = 'http://127.0.0.1:' + (server.addr as Deno.NetAddr).port;
        const publish: RegistryFixture['publish'] = (name, fields, files) => {
            const pkg = { name, version: '1.0.0', ...fields };
            const { tarball, shasum } = makeNpmTarball({ 'package.json': JSON.stringify(pkg), ...files });
            const path = '/tar/' + name + '.tgz';
            archives.set(path, tarball);
            metadata.set(name, { ...pkg, dist: { tarball: base + path, shasum } });
        };
        const systemRoot = Deno.env.get('SystemRoot');
        const invoke = async (args: string[], env: Record<string, string> = {}) => {
            requests.length = 0;
            const result = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
                cwd: project, args: ['bun', ...args], clearEnv: true,
                env: {
                    ...(systemRoot ? { SystemRoot: systemRoot } : {}),
                    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, NPM_CONFIG_USERCONFIG: userConfig,
                    TMPDIR: root, TEMP: root, TMP: root,
                    CTS_CACHE_DIR: cache, CTS_SILENT: 'true', CTS_REQUEST_TIMEOUT: '2000', NPM_TOKEN: 'private-fixture',
                    CTS_EXT_PATH: Deno.env.get('CTS_EXT_PATH') ?? '',
                    HTTP_PROXY: base, HTTPS_PROXY: base, NO_PROXY: '127.0.0.1', ...env,
                },
            }).output();
            return { code: result.code, stdout: decodeUtf8(result.stdout), stderr: decodeUtf8(result.stderr) };
        };
        try {
            Deno.writeTextFileSync(join(home, '.npmrc'), 'registry=' + base + '/home/\n');
            Deno.writeTextFileSync(userConfig, 'registry=' + base + '/user/\n@user:registry=' + base + '/user-scope/\n');
            Deno.writeTextFileSync(join(project, '.npmrc'), [
                'registry=' + base + '/project-rc/', '@pkg:registry=' + base + '/overridden/',
                '@rc:registry=' + base + '/rc/', '_authToken=private-fixture',
                '//' + new URL(base).host + '/:_authToken=private-fixture',
            ].join('\n'));
            Deno.writeTextFileSync(globalConfig,
                '[install]\nregistry="' + base + '/global/"\n[install.scopes]\n' +
                '"@pkg"="' + base + '/overridden/"\nshared={url="' + base + '/shared/"}\n');
            Deno.writeTextFileSync(projectConfig,
                '[install]\nregistry={url="' + base + '/project/"}\n[install.scopes]\npkg="' + base + '/pkg/"\n');
            await check({ base, cache, project, globalConfig, projectConfig, manifest, requests, invoke, publish });
        } finally {
            await server.shutdown();
        }
    });
}

Deno.test({ name: 'bun install: project, user, scoped and CLI settings select public registries without credentials', timeout: 60000 }, async () => {
    await withRegistry(async ({ base, cache, project, globalConfig, projectConfig, manifest, requests, invoke }) => {
        const check = async (routes: Record<string, string>, flags: string[] = [], env: Record<string, string> = {}) => {
            const dependencies: Record<string, string> = {};
            for (const name of Object.keys(routes)) {
                dependencies[name] = 'next';
                await writeCachedNpmPackage(cache, name, '1.0.0', {}, {});
            }
            Deno.writeTextFileSync(manifest, JSON.stringify({ dependencies }));
            const result = await invoke(['install', ...flags], env);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(requests.sort(), Object.entries(routes).map(([name, route]) => '/' + route + '/' + name).sort());
            for (const name of Object.keys(routes)) ok(existsSync(join(project, 'node_modules', name, 'package.json')), name);
        };
        const environment = { NPM_CONFIG_REGISTRY: base + '/npm', BUN_CONFIG_REGISTRY: base + '/bun' };
        await check({
            plain: 'cli', '@pkg/tool': 'pkg', '@shared/tool': 'shared', '@user/tool': 'user-scope', '@rc/tool': 'rc',
        }, ['--registry', base + '/cli/'], environment);
        await check({ 'from-env': 'bun' }, [], environment);
        await check({ 'from-project': 'project' });
        Deno.removeSync(projectConfig);
        await check({ 'from-global': 'global' });
        Deno.removeSync(globalConfig);
        await check({ 'from-rc': 'project-rc' });
        Deno.removeSync(join(project, '.npmrc'));
        await check({ 'from-user': 'user' });

        const marker = 'not-for-output';
        const credentials = 'http://user:' + marker + '@' + new URL(base).host + '/';
        const reject = async (args: string[]) => {
            const rejected = await invoke(args);
            ok(rejected.code !== 0 && /registry/i.test(outputOf(rejected)), outputOf(rejected));
            ok(!outputOf(rejected).includes(marker));
            deepStrictEqual(requests, []);
        };
        await reject(['install', '--registry=' + credentials, '--dry-run']);
        await reject(['x', '--registry', credentials, 'never-run']);
        for (const setting of [
            'registry="' + credentials + '"', 'registry="' + base + '/?' + marker + '"',
            'registry="' + base + '/#' + marker + '"', 'registry={url="' + base + '/", token="' + marker + '"}',
            'scopes={pkg={url="' + base + '/", username="user", password="' + marker + '"}}',
        ]) {
            Deno.writeTextFileSync(projectConfig, '[install]\n' + setting);
            await reject(['install', '--dry-run']);
        }
        Deno.removeSync(projectConfig);
        Deno.writeTextFileSync(join(project, '.npmrc'), 'registry=' + credentials);
        Deno.writeTextFileSync(manifest, JSON.stringify({ dependencies: { missing: '1.0.0' } }));
        await reject(['install']);
    });
});

Deno.test({ name: 'bun x: fetch bin-only packages from user registries and reuse them outside the project', timeout: 90000 }, async () => {
    await withRegistry(async ({ base, cache, project, globalConfig, manifest, requests, invoke, publish }) => {
        const original = JSON.stringify({ dependencies: { unrelated: '1.0.0' } });
        Deno.writeTextFileSync(manifest, original);
        Deno.writeTextFileSync(join(project, '.env'), 'BUN_CONFIG_REGISTRY=' + base + '/dotenv/\n');
        const check = async (name: string, route: string, flags: string[] = [], repeat = false) => {
            publish(name, { bin: './tool.js' }, {
                'tool.js': 'console.log("BIN:" + JSON.stringify({ name: ' + JSON.stringify(name) +
                    ', cwd: process.cwd(), args: process.argv.slice(2) }));',
            });
            const args = ['--registry', 'two words'];
            const run = async (options: string[]) => {
                const result = await invoke(['x', ...options, ...flags, name, ...args]);
                strictEqual(result.code, 0, outputOf(result));
                deepStrictEqual(jsonLine(result, 'BIN:'), { name, cwd: project, args });
                ok(!existsSync(join(project, 'node_modules')) && !existsSync(join(project, 'cts.lock')));
                strictEqual(Deno.readTextFileSync(manifest), original);
            };
            await run([]);
            deepStrictEqual(requests, ['/' + route + '/' + name, '/tar/' + name + '.tgz']);
            if (repeat) {
                await run(['--no-install']);
                deepStrictEqual(requests, []);
            }
        };
        const override = ['--registry', base + '/cli/'];
        await check('fixture-user-global', 'global', [], true);
        await check('fixture-from-cli', 'cli', override);
        await check('@shared/fixture', 'shared', override, true);
        await check('@user/fixture', 'user-scope', override);
        await check('fixture-env', 'dotenv', ['--env-file', '.env']);
        Deno.removeSync(globalConfig);
        await check('fixture-user-rc', 'user');

        const tool = 'cno-x-tool';
        const dependency = 'cno-x-dep';
        const fields = { bin: './bin.js', dependencies: { [dependency]: '^1.0.0' }, scripts: { install: 'exit 32' } };
        const files = { 'bin.js': '#!/usr/bin/env bun\nimport { version } from "cno-x-dep"; console.log(version);' };
        publish(tool, fields, files);
        publish(dependency, {}, { 'index.js': 'export const version = "1.0.0";' });
        const runTool = async (args: string[], version: string, expectedRequests: string[] = []) => {
            const result = await invoke(['x', ...args]);
            strictEqual(result.code, 0, outputOf(result));
            strictEqual(result.stdout.trim(), version);
            deepStrictEqual(requests, expectedRequests);
            ok(!existsSync(join(project, 'node_modules')) && !existsSync(join(project, 'cts.lock')));
            strictEqual(Deno.readTextFileSync(manifest), original);
        };
        await runTool([...override, '-y', '--ignore-scripts', tool], '1.0.0', [
            '/cli/cno-x-tool', '/tar/cno-x-tool.tgz', '/cli/cno-x-dep', '/tar/cno-x-dep.tgz',
        ]);
        await writeCachedNpmPackage(cache, dependency, '1.1.0', {}, { 'index.js': 'export const version = "1.1.0";' });
        await runTool(['--no-install', tool], '1.0.0');
        await runTool(['--cached-only', tool + '@^1.0.0'], '1.0.0');
        await runTool(['--package', tool + '@1.0.0', tool], '1.0.0');
        await writeCachedNpmPackage(cache, tool, '2.0.0', fields, files);
        await runTool(['--no-install', tool + '@2.0.0'], '1.1.0');
        ok(!existsSync(join(cache, 'npm', tool + '@2.0.0', 'node_modules')));
    });
});

Deno.test({ name: 'bun eval: project bunfig and dotenv choose the auto-install registry', timeout: 45000 }, async () => {
    await withRegistry(async ({ base, project, manifest, requests, invoke, publish }) => {
        Deno.writeTextFileSync(manifest, '{}');
        for (const route of ['project', 'dotenv']) {
            const name = 'eval-fixture-' + route;
            if (route === 'dotenv') Deno.writeTextFileSync(join(project, '.env'), 'BUN_CONFIG_REGISTRY=' + base + '/dotenv/\n');
            publish(name, { main: './index.js' }, { 'index.js': 'export const source = ' + JSON.stringify(name) + ';' });
            const result = await invoke(['-e', 'import { source } from "' + name + '"; console.log(source);']);
            strictEqual(result.code, 0, outputOf(result));
            strictEqual(result.stdout.trim(), name);
            deepStrictEqual(requests, ['/' + route + '/' + name, '/tar/' + name + '.tgz']);
            ok(!existsSync(join(project, 'node_modules')));
        }
    });
});

Deno.test({ name: 'bun install --lockfile-only: resolve transitive metadata before ci fetches archives', timeout: 45000 }, async () => {
    await withRegistry(async ({ cache, project, manifest, requests, invoke, publish }) => {
        const lock = join(project, 'cts.lock');
        const modules = join(project, 'node_modules');
        Deno.writeTextFileSync(manifest, JSON.stringify({ dependencies: { parent: '^1.0.0' } }));
        publish('parent', { dependencies: { '@pkg/child': '1.0.0' } }, { 'index.js': 'export * from "@pkg/child";' });
        publish('@pkg/child', {}, { 'index.js': 'export const value = 42;' });
        const resolve = await invoke(['install', '--lockfile-only']);
        strictEqual(resolve.code, 0, outputOf(resolve));
        deepStrictEqual(requests, ['/project/parent', '/pkg/@pkg/child']);
        ok(!existsSync(modules));
        for (const name of ['parent', '@pkg/child']) ok(!existsSync(join(cache, 'npm', name + '@1.0.0')));
        const originalLock = Deno.readFileSync(lock);
        const replay = await invoke(['ci']);
        strictEqual(replay.code, 0, outputOf(replay));
        deepStrictEqual(requests, ['/tar/parent.tgz', '/tar/@pkg/child.tgz']);
        deepStrictEqual(Deno.readFileSync(lock), originalLock);
        const nested = join(modules, 'parent', 'node_modules', '@pkg', 'child', 'index.js');
        strictEqual(Deno.readTextFileSync(nested), 'export const value = 42;');
    });
});

Deno.test({ name: 'bun install: omit defers archives, not lock resolution, and ci checks omitted groups', timeout: 45000 }, async () => {
    await withRegistry(async ({ cache, project, manifest, requests, invoke, publish }) => {
        const modules = join(project, 'node_modules');
        const lock = join(project, 'cts.lock');
        const fields = { dependencies: { app: '1.0.0' }, devDependencies: { tool: '^1.0.0' } };
        Deno.writeTextFileSync(manifest, JSON.stringify(fields));
        publish('app', { peerDependencies: { peer: '1.0.0' } }, {});
        publish('tool', { dependencies: { helper: '1.0.0' } }, {});
        for (const name of ['peer', 'helper']) publish(name, {}, {});
        const install = await invoke(['install', '--omit=dev', '--omit=peer']);
        strictEqual(install.code, 0, outputOf(install));
        deepStrictEqual(requests.sort(), ['/project/app', '/project/helper', '/project/peer', '/project/tool', '/tar/app.tgz']);
        ok(existsSync(join(modules, 'app', 'package.json')));
        ok(!existsSync(join(modules, 'tool')) && !existsSync(join(modules, 'app', 'node_modules', 'peer')));
        const originalLock = Deno.readFileSync(lock);
        const metadata = join(cache, 'npm', '.meta');
        const hidden = join(cache, 'npm', '.hidden-meta');
        Deno.renameSync(metadata, hidden);
        try {
            const offline = await invoke(['install', '--omit=dev', '--omit=peer', '--offline']);
            strictEqual(offline.code, 0, outputOf(offline));
            deepStrictEqual(requests, []);
            deepStrictEqual(Deno.readFileSync(lock), originalLock);
        } finally {
            Deno.renameSync(hidden, metadata);
        }
        Deno.writeTextFileSync(manifest, JSON.stringify({ ...fields, devDependencies: { tool: '2.0.0' } }));
        const changed = await invoke(['install', '--production']);
        ok(changed.code !== 0 && outputOf(changed).includes('tool'), outputOf(changed));
        deepStrictEqual(requests, []);
        Deno.writeTextFileSync(manifest, JSON.stringify(fields));
        const replay = await invoke(['ci']);
        strictEqual(replay.code, 0, outputOf(replay));
        deepStrictEqual(requests.sort(), ['/tar/helper.tgz', '/tar/peer.tgz', '/tar/tool.tgz']);
        for (const [parent, child] of [['app', 'peer'], ['tool', 'helper']]) {
            ok(existsSync(join(modules, parent, 'node_modules', child, 'package.json')));
        }
        deepStrictEqual(Deno.readFileSync(lock), originalLock);
        publish('replacement', {}, {});
        Deno.writeTextFileSync(manifest, JSON.stringify({ ...fields, devDependencies: { replacement: '1.0.0' } }));
        const update = await invoke(['install', '--omit=dev']);
        strictEqual(update.code, 0, outputOf(update));
        deepStrictEqual(requests, ['/project/replacement']);
        ok(!existsSync(join(modules, 'replacement')) && !existsSync(join(modules, 'tool')));
        const refreshed = await invoke(['ci']);
        strictEqual(refreshed.code, 0, outputOf(refreshed));
        deepStrictEqual(requests, ['/tar/replacement.tgz']);
        ok(existsSync(join(modules, 'replacement', 'package.json')));
    });
});
