import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';

const checkOmitted = `
    for (const name of Deno.args) {
        try { require(name); } catch (error) {
            if (String(error).includes(name)) continue;
            throw error;
        }
        throw new Error("Unexpectedly resolved omitted package: " + name);
    }
`;

Deno.test({ name: 'bun install: offline roots, aliases, shared cache isolation, bins and frozen replay', timeout: 120000 }, async () => {
    await withTempDir('bun-install', async sandbox => {
        const cache = join(sandbox, 'cache');
        const root = join(sandbox, 'app with spaces');
        Deno.mkdirSync(root);
        const modules = join(root, 'node_modules');
        const bins = join(modules, '.bin');
        const devBin = 'cno-install-dev-tool';
        const replacedBin = 'cno-install-custom-tool';
        const binFile = (name: string) => Deno.build.os === 'windows' ? name + '.cmd' : name;
        const lock = join(root, 'cts.lock');
        const project = join(root, 'package.json');
        const manifest = {
            name: 'app', scripts: { postinstall: 'exit 71' },
            dependencies: {
                alpha: '^1.0.0', alias: 'npm:@fixture/actual@2.0.0', 'subpath-only': '1.0.0',
            },
            devDependencies: { devtool: '3.0.0' },
            optionalDependencies: { absent: '1.0.0' },
            peerDependencies: { peer: '4.0.0' },
        };
        prepareCache(cache);
        await writeCachedNpmPackage(cache, 'alpha', '1.1.0', {
            dependencies: { child: '^1.0.0' },
            optionalDependencies: { 'alpha-addon': '^1.0.0' },
            bin: { 'alpha-tool': './bin/alpha tool.ts' },
            scripts: { install: 'exit 77' },
        }, {
            'index.js': 'export { value } from "child";',
            'bin/alpha tool.ts': '#!/usr/bin/env bun\nimport { value } from "../index.js"; console.log("ALPHA:" + value);',
        });
        const child = await writeCachedNpmPackage(cache, 'child', '1.0.0', {}, { 'index.js': 'export const value = "1.0.0";' });
        const addon = await writeCachedNpmPackage(cache, 'alpha-addon', '1.0.0', {}, {});
        await writeCachedNpmPackage(cache, '@fixture/actual', '2.0.0', {}, { 'index.js': 'export const name = "actual";' });
        await writeCachedNpmPackage(cache, 'subpath-only', '1.0.0', {
            exports: { './tool': './tool.js' },
        }, { 'tool.js': 'export const value = 1;' });
        await writeCachedNpmPackage(cache, 'devtool', '3.0.0', { bin: { [devBin]: './cli.js', [replacedBin]: './cli.js' } }, {
            'index.js': 'export const dev = true;',
            'cli.js': '#!/usr/bin/env bun\nconsole.log("DEVTOOL");',
        });
        await writeCachedNpmPackage(cache, 'peer', '4.0.0', {}, { 'index.js': 'export const peer = true;' });
        Deno.writeTextFileSync(project, JSON.stringify(manifest));
        Deno.writeTextFileSync(join(root, 'deno.json'), '{"imports":{"wrong":"npm:not-in-cache@1.0.0"}}');
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), '[install]\noffline = true\n');
        const invoke = (command: string, ...args: string[]) =>
            runCno(['bun', command, command === 'run' ? '--cached-only' : '--offline', ...args], root, cache, { XDG_CONFIG_HOME: root });
        const preview = await invoke('install', '--dry-run');
        strictEqual(preview.code, 0, outputOf(preview));
        ok(preview.stdout.includes('alpha') && preview.stdout.includes('devtool'), outputOf(preview));
        ok(!existsSync(modules) && !existsSync(lock));
        const cold = await invoke('i', '--frozen-lockfile');
        ok(cold.code !== 0 && outputOf(cold).includes('cts.lock'), outputOf(cold));
        ok(!existsSync(modules) && !existsSync(lock));

        const install = await invoke('install');
        strictEqual(install.code, 0, outputOf(install));
        strictEqual(Deno.readTextFileSync(project), JSON.stringify(manifest));
        ok(!existsSync(join(root, 'bun.lock')) && !existsSync(join(root, 'bun.lockb')));
        for (const name of ['alpha', 'alias', 'subpath-only', 'devtool', 'peer', 'alpha/node_modules/child']) {
            ok(existsSync(join(modules, name, 'package.json')), name);
        }
        ok(!existsSync(join(modules, 'absent')) && !existsSync(join(modules, '@fixture', 'actual')));
        strictEqual(JSON.parse(Deno.readTextFileSync(join(modules, 'alias', 'package.json'))).name, '@fixture/actual');
        const devStat = Deno.lstatSync(join(bins, binFile(devBin)));
        ok(Deno.build.os === 'windows' ? devStat.isFile : devStat.isSymlink);
        const dev = await invoke('run', devBin);
        strictEqual(dev.code, 0, outputOf(dev));
        ok(dev.stdout.includes('DEVTOOL'), outputOf(dev));
        const bin = await invoke('run', 'alpha-tool');
        strictEqual(bin.code, 0, outputOf(bin));
        ok(bin.stdout.includes('ALPHA:1.0.0'), outputOf(bin));

        const originalLock = Deno.readFileSync(lock);
        const assertSoftLinks = (dir: string, required: string, optional?: string) => {
            const deps = join(dir, 'node_modules', 'alpha', 'node_modules');
            strictEqual(Deno.realPathSync(join(deps, 'child')), Deno.realPathSync(required));
            if (optional) strictEqual(Deno.realPathSync(join(deps, 'alpha-addon')), Deno.realPathSync(optional));
            else ok(!readdirSync(deps).includes('alpha-addon'));
        };
        const newerChild = await writeCachedNpmPackage(cache, 'child', '1.1.0', {}, { 'index.js': 'export const value = "1.1.0";' });
        const newerAddon = await writeCachedNpmPackage(cache, 'alpha-addon', '1.1.0', {}, { 'index.js': 'export const addon = true;' });
        const other = join(sandbox, 'other');
        Deno.mkdirSync(other);
        Deno.writeTextFileSync(join(other, 'package.json'), JSON.stringify({
            dependencies: { alpha: '^1.0.0' }, optionalDependencies: { 'alpha-addon': '^1.0.0' },
            devDependencies: manifest.devDependencies, peerDependencies: manifest.peerDependencies,
        }));
        const otherInstall = await invoke('install', '--cwd', other, '--npm-mode=hard');
        strictEqual(otherInstall.code, 0, outputOf(otherInstall));
        assertSoftLinks(root, child, addon);
        const otherBin = await invoke('run', '--cwd', other, 'alpha-tool');
        strictEqual(otherBin.code, 0, outputOf(otherBin));
        ok(otherBin.stdout.includes('ALPHA:1.1.0'), outputOf(otherBin));
        assertSoftLinks(root, child, addon);

        const otherSoft = await invoke('install', '--cwd', other, '--npm-mode=soft');
        strictEqual(otherSoft.code, 0, outputOf(otherSoft));
        assertSoftLinks(other, newerChild, newerAddon);
        assertSoftLinks(root, child, addon);

        const soft = await invoke('install', '--frozen-lockfile', '--npm-mode=soft');
        strictEqual(soft.code, 0, outputOf(soft));
        const checkImport = async (dir: string, version: string, omitted: string[] = []) => {
            Deno.writeTextFileSync(join(dir, 'check.ts'), 'import { value } from "alpha"; console.log(value);' + checkOmitted);
            const check = await invoke('run', '--cwd', dir, './check.ts', ...omitted);
            strictEqual(check.code, 0, outputOf(check));
            strictEqual(check.stdout.trim(), version);
        };
        await checkImport(root, '1.0.0');
        assertSoftLinks(root, child, addon);
        assertSoftLinks(other, newerChild, newerAddon);
        deepStrictEqual(Deno.readFileSync(lock), originalLock);

        const otherModules = join(other, 'node_modules');
        const omitted = ['alpha-addon', 'devtool', 'peer'];
        for (const name of omitted) ok(existsSync(join(otherModules, name)), name);
        const omit = await invoke('install', '--cwd', other, '--frozen-lockfile', '--omit=optional', '--omit', 'peer', '--omit=dev');
        strictEqual(omit.code, 0, outputOf(omit));
        await checkImport(other, '1.1.0', omitted);
        const remaining = readdirSync(otherModules);
        for (const name of omitted) ok(!remaining.includes(name), name);
        assertSoftLinks(other, newerChild);
        assertSoftLinks(root, child, addon);

        Deno.mkdirSync(bins, { recursive: true });
        const userBins = [join(bins, binFile('user-tool')), join(bins, binFile(replacedBin))];
        const userScript = join(root, 'user-tool.ts');
        Deno.writeTextFileSync(userScript, '#!/usr/bin/env bun\n');
        Deno.removeSync(join(bins, binFile(replacedBin)));
        for (const target of userBins) {
            if (Deno.build.os === 'windows') Deno.copyFileSync(userScript, target);
            else Deno.symlinkSync(userScript, target);
        }
        const hard = await invoke('i', '-p', '--frozen-lockfile', '--ignore-scripts', '--npm-mode=hard');
        strictEqual(hard.code, 0, outputOf(hard));
        ok(!readdirSync(bins).includes(binFile(devBin)));
        for (const target of userBins) strictEqual(Deno.readTextFileSync(target), '#!/usr/bin/env bun\n');
        const missingDev = await invoke('run', devBin);
        ok(missingDev.code !== 0 && outputOf(missingDev).includes(devBin), outputOf(missingDev));
        const hardAlpha = Deno.realPathSync(join(modules, 'alpha'));
        const assertProductionTree = () => {
            strictEqual(Deno.realPathSync(join(modules, 'alpha')), hardAlpha);
            const hardChild = join(hardAlpha, '..', 'child', 'package.json');
            strictEqual(JSON.parse(Deno.readTextFileSync(hardChild)).version, '1.0.0');
            ok(!existsSync(join(modules, 'devtool')));
            deepStrictEqual(Deno.readFileSync(lock), originalLock);
        };
        assertProductionTree();
        Deno.writeTextFileSync(join(root, 'subpath-check.ts'),
            'import { value } from "subpath-only/tool"; console.log("SUBPATH:" + value);' + checkOmitted);
        const subpath = await invoke('run', './subpath-check.ts', 'devtool');
        strictEqual(subpath.code, 0, outputOf(subpath));
        strictEqual(subpath.stdout.trim(), 'SUBPATH:1');
        Deno.writeTextFileSync(join(root, 'root-check.ts'), 'import "npm:subpath-only@1.0.0";');
        const blocked = await invoke('run', './root-check.ts');
        ok(blocked.code !== 0 && /not exported/i.test(outputOf(blocked)), outputOf(blocked));

        const removed = join(root, 'removed-child');
        Deno.renameSync(child, removed);
        const missing = await invoke('install', '--frozen-lockfile');
        ok(missing.code !== 0, outputOf(missing));
        assertProductionTree();
        Deno.renameSync(removed, child);

        Deno.writeTextFileSync(project, JSON.stringify({ ...manifest, dependencies: { extra: '7.0.0' } }));
        await writeCachedNpmPackage(cache, 'extra', '7.0.0', {}, {});
        const changed = await invoke('ci');
        ok(changed.code !== 0 && outputOf(changed).includes('extra'), outputOf(changed));
        ok(!existsSync(join(modules, 'extra')));
        assertProductionTree();
    });
});

Deno.test({ name: 'bun install: manifest-only scope, offline dist-tags and install group settings', timeout: 120000 }, async () => {
    await withTempDir('bun-install-settings', async root => {
        const cache = join(root, 'cache');
        const modules = join(root, 'node_modules');
        const project = join(root, 'package.json');
        prepareCache(cache);
        const install = (...args: string[]) => runCno(['bun', 'install', '--offline', ...args], root, cache, { XDG_CONFIG_HOME: root });
        const missing = await install();
        ok(missing.code !== 0 && outputOf(missing).includes('package.json'), outputOf(missing));
        Deno.writeTextFileSync(project, '{}');
        const addition = await install('new-package');
        ok(addition.code !== 0 && outputOf(addition).includes('package.json'), outputOf(addition));
        strictEqual(Deno.readTextFileSync(project), '{}');
        ok(!existsSync(modules));
        for (const mode of ['normal', 'bad']) {
            const result = await install('--npm-mode=' + mode, '--dry-run');
            ok(result.code !== 0 && result.stderr.includes('--npm-mode'), outputOf(result));
        }
        Deno.writeTextFileSync(project, '{"devDependencies":{"dev":"1.0.0"}}');
        const skipped = await install('--frozen-lockfile', '--omit=dev');
        ok(skipped.code !== 0 && outputOf(skipped).includes('cts.lock'), outputOf(skipped));
        Deno.writeTextFileSync(project, '{}');
        const empty = await install('--frozen-lockfile', '-y');
        strictEqual(empty.code, 0, outputOf(empty));
        ok(existsSync(modules));
        ok(!existsSync(join(root, 'cts.lock')));

        Deno.writeTextFileSync(project, JSON.stringify({
            dependencies: { main: 'next' }, devDependencies: { dev: '2.0.0' }, optionalDependencies: { opt: '3.0.0' },
            peerDependencies: { 'app-peer': '1.0.0' },
        }));
        await writeCachedNpmPackage(cache, 'main', '1.0.0', {
            dependencies: { runtime: '1.0.0' }, optionalDependencies: { addon: '1.0.0' },
            peerDependencies: { 'main-peer': '1.0.0' },
        }, {});
        await writeCachedNpmPackage(cache, 'main', '1.1.0', {}, {});
        await writeCachedNpmMeta(cache, 'main', {
            '1.0.0': { version: '1.0.0' }, '1.1.0': { version: '1.1.0' },
        }, { next: '1.0.0', latest: '1.1.0' });
        for (const name of ['runtime', 'app-peer', 'main-peer']) await writeCachedNpmPackage(cache, name, '1.0.0', {}, {});
        await writeCachedNpmPackage(cache, 'dev', '2.0.0', {}, {});
        await writeCachedNpmPackage(cache, 'opt', '3.0.0', {}, {});
        const tarball = 'offline-probe://unused/addon.tgz';
        await writeCachedNpmMeta(cache, 'addon', { '1.0.0': { dist: { tarball } } });
        const offline = await runCno(['bun', 'install', '--offline'], root, cache, { XDG_CONFIG_HOME: root, DEBUG: 'fetch' });
        strictEqual(offline.code, 0, outputOf(offline));
        strictEqual(JSON.parse(Deno.readTextFileSync(join(modules, 'main', 'package.json'))).version, '1.0.0');
        ok(!outputOf(offline).includes(tarball), outputOf(offline));
        ok(existsSync(join(modules, 'dev')) && existsSync(join(modules, 'opt')));
        const appPeer = join(modules, 'app-peer');
        const nested = join(modules, 'main', 'node_modules');
        const mainPeer = join(nested, 'main-peer');
        ok(existsSync(appPeer) && existsSync(mainPeer));
        const invalid = await install('--omit=invalid', '--omit=peer');
        ok(invalid.code !== 0 && outputOf(invalid).includes('--omit'), outputOf(invalid));
        ok(existsSync(appPeer) && existsSync(mainPeer));

        Deno.writeTextFileSync(join(root, 'bunfig.toml'), '[install]\ndev = false\noptional = false\npeer = false\n');
        const restricted = await install('--silent');
        strictEqual(restricted.code, 0, outputOf(restricted));
        strictEqual(restricted.stdout, '');
        ok(existsSync(join(modules, 'main')) && !existsSync(join(modules, 'dev')) && !existsSync(join(modules, 'opt')));
        ok(existsSync(join(nested, 'runtime')) && !existsSync(appPeer) && !existsSync(mainPeer));
        Deno.writeTextFileSync(project, '{"dependencies":{"local":"workspace:*"}}');
        const unsupported = await install();
        ok(unsupported.code !== 0 && outputOf(unsupported).includes('workspace:'), outputOf(unsupported));
        ok(existsSync(join(modules, 'main')));
    });
});

Deno.test({ name: 'bun install: independent lock and tree writes, read-only pins and ci replay', timeout: 120000 }, async () => {
    await withTempDir('bun-install-lock', async root => {
        const cache = join(root, 'cache');
        const modules = join(root, 'node_modules');
        const lock = join(root, 'cts.lock');
        const project = join(root, 'package.json');
        const dependencies = { pinned: '^1.0.0' };
        prepareCache(cache);
        await writeCachedNpmPackage(cache, 'pinned', '1.0.0', {}, {});
        Deno.writeTextFileSync(project, JSON.stringify({ dependencies }));
        const run = async (command: string, ...args: string[]) => {
            const result = await runCno(['bun', command, '--offline', ...args], root, cache, { XDG_CONFIG_HOME: root });
            strictEqual(result.code, 0, outputOf(result));
        };
        await run('install', '--no-save', '--lockfile-only');
        ok(!existsSync(modules) && !existsSync(lock));
        await run('install', '--lockfile-only');
        ok(!existsSync(modules));
        const originalLock = Deno.readFileSync(lock);
        await writeCachedNpmPackage(cache, 'pinned', '1.1.0', {}, {});
        const moved = join(root, 'relocated');
        Deno.mkdirSync(moved);
        Deno.copyFileSync(project, join(moved, 'package.json'));
        Deno.copyFileSync(lock, join(moved, 'cts.lock'));
        await run('ci', '--cwd', moved);
        const installed = join(moved, 'node_modules', 'pinned', 'package.json');
        strictEqual(JSON.parse(Deno.readTextFileSync(installed)).version, '1.0.0');
        Deno.writeTextFileSync(join(moved, 'package.json'), '{}');
        await run('install', '--cwd', moved, '--lockfile-only');
        ok(existsSync(installed));
        const assertPinned = () => {
            strictEqual(JSON.parse(Deno.readTextFileSync(join(modules, 'pinned', 'package.json'))).version, '1.0.0');
            deepStrictEqual(Deno.readFileSync(lock), originalLock);
        };
        await run('ci');
        assertPinned();

        const installWithoutSaving = async (extra: string, ...args: string[]) => {
            Deno.renameSync(modules, join(root, 'previous-' + extra));
            await writeCachedNpmPackage(cache, extra, '2.0.0', {}, {});
            Deno.writeTextFileSync(project, JSON.stringify({ dependencies: { ...dependencies, [extra]: '2.0.0' } }));
            await run('install', ...args);
            ok(existsSync(join(modules, extra, 'package.json')), extra);
            assertPinned();
        };
        await installWithoutSaving('from-cli', '--no-save');
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), '[install.lockfile]\nsave = false\n');
        await installWithoutSaving('from-config');
    });
});

Deno.test({ name: 'bun ci: compare current root declarations before filtering install groups', timeout: 120000 }, async () => {
    await withTempDir('bun-install-snapshot', async root => {
        const cache = join(root, 'cache');
        const modules = join(root, 'node_modules');
        const lock = join(root, 'cts.lock');
        const project = join(root, 'package.json');
        const installedVersion = (name: string) => JSON.parse(Deno.readTextFileSync(join(modules, name, 'package.json'))).version;
        const invoke = (manifest: object, command: string, ...args: string[]) => {
            Deno.writeTextFileSync(project, JSON.stringify(manifest));
            return runCno(['bun', command, '--offline', ...args], root, cache, { XDG_CONFIG_HOME: root });
        };
        const run = async (manifest: object, command: string, ...args: string[]) => {
            const result = await invoke(manifest, command, ...args);
            strictEqual(result.code, 0, outputOf(result));
        };
        prepareCache(cache);
        const versions = { '1.0.0': { version: '1.0.0' }, '2.0.0': { version: '2.0.0' } };
        await writeCachedNpmMeta(cache, 'dev-only', versions, { latest: '2.0.0' });
        for (const name of ['@scope/item', 'shared', 'guarded']) {
            for (const version of Object.keys(versions)) await writeCachedNpmPackage(cache, name, version, {}, {});
        }
        for (const name of ['optional-peer', 'extra']) await writeCachedNpmPackage(cache, name, '1.0.0', {}, {});
        const dependencies = { alias: 'npm:@scope/item@2', shared: '1.0.0', guarded: '1.0.0' };
        const manifest = {
            dependencies, devDependencies: { shared: '2.0.0', 'dev-only': '1.0.0' },
            optionalDependencies: { guarded: '2.0.0' }, peerDependencies: { 'optional-peer': '1.0.0' },
            peerDependenciesMeta: { 'optional-peer': { optional: true } },
        };
        const first = { ...manifest, dependencies: { ...dependencies, alias: 'npm:@scope/item@1' } };
        await run(first, 'install', '--production');
        strictEqual(installedVersion('shared'), '1.0.0');
        ok(!existsSync(lock) && !existsSync(join(modules, 'dev-only')));
        for (const version of Object.keys(versions)) await writeCachedNpmPackage(cache, 'dev-only', version, {}, {});
        await run(first, 'install');
        strictEqual(installedVersion('alias'), '1.0.0');
        strictEqual(installedVersion('shared'), '2.0.0');
        strictEqual(installedVersion('guarded'), '2.0.0');
        ok(existsSync(lock) && !existsSync(join(modules, 'optional-peer')));

        await run(manifest, 'install');
        strictEqual(installedVersion('alias'), '2.0.0');
        strictEqual(installedVersion('dev-only'), '1.0.0');
        const snapshot = Deno.readFileSync(lock);
        const tree = readdirSync(modules).sort();
        const rejectChange = async (changed: object, ...args: string[]) => {
            const result = await invoke(changed, 'ci', ...args);
            ok(result.code !== 0, JSON.stringify(changed) + outputOf(result));
            deepStrictEqual(Deno.readFileSync(lock), snapshot);
            deepStrictEqual(readdirSync(modules).sort(), tree);
            strictEqual(installedVersion('alias'), '2.0.0');
            strictEqual(installedVersion('guarded'), '2.0.0');
        };
        await rejectChange(first);
        await rejectChange({ ...manifest, dependencies: { shared: '1.0.0', guarded: '1.0.0' } });
        await rejectChange({ ...manifest, devDependencies: { shared: '2.0.0', 'dev-only': '2.0.0' } }, '--production');
        await rejectChange({ ...manifest, optionalDependencies: {} });
        await rejectChange({ ...manifest, optionalDependencies: { ...manifest.optionalDependencies, extra: '1.0.0' } });
        const reordered = {
            scripts: { test: 'exit 1' }, ...manifest,
            dependencies: { guarded: '1.0.0', shared: '1.0.0', alias: dependencies.alias },
        };
        await run(reordered, 'ci');
        deepStrictEqual(Deno.readFileSync(lock), snapshot);
        await run(reordered, 'ci', '--production', '--omit=optional');
        strictEqual(installedVersion('alias'), '2.0.0');
        strictEqual(installedVersion('shared'), '2.0.0');
        for (const name of ['guarded', 'dev-only', 'optional-peer']) ok(!existsSync(join(modules, name)), name);
        deepStrictEqual(Deno.readFileSync(lock), snapshot);
    });
});
