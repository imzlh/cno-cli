import { ok, strictEqual } from 'node:assert';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';

const offline = ['--cached-only', '--no-lock', '--no-http', '--no-jsr'];

Deno.test({ name: 'bun: automatic installation distinguishes local trees, the shared store and explicit npm requests', timeout: 90000 }, async () => {
    await withTempDir('bun-auto-install', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const modules = join(project, 'node_modules');
        const source = join(project, 'src');
        const name = 'cno-policy-fixture';
        const manifest = { name, version: '1.0.0', main: 'index.js' };
        const dependencies = { [name]: manifest.version };
        prepareCache(cache);
        await writeCachedNpmPackage(cache, name, manifest.version, manifest, { 'index.js': 'export const origin = "store";' });
        Deno.mkdirSync(source, { recursive: true });
        Deno.writeTextFileSync(join(project, 'package.json'), JSON.stringify({
            dependencies, imports: { '#fixture': name },
        }));
        Deno.writeTextFileSync(join(source, 'main.ts'), [
            'import { origin } from "cno-policy-fixture";',
            'console.log(origin, require("cno-policy-fixture").origin, (await import("#fixture")).origin);',
        ].join('\n'));
        Deno.writeTextFileSync(join(source, 'explicit.ts'), 'console.log(require("npm:cno-policy-fixture@1.0.0").origin);');
        Deno.writeTextFileSync(join(source, 'versioned.ts'), 'console.log(require("cno-policy-fixture@1.0.0").origin);');
        Deno.writeTextFileSync(join(source, 'origin.spec.ts'), [
            'import { origin } from "cno-policy-fixture";',
            'test("local only", () => expect(origin).toBe("local"));',
        ].join('\n'));
        const configure = (auto: boolean | string) => {
            Deno.writeTextFileSync(join(project, 'bunfig.toml'), '[install]\nauto = ' + JSON.stringify(auto));
        };
        const check = async (args: string[], expected: string | null, entry = './src/main.ts') => {
            const result = await runCno([...args, ...offline, entry], project, cache, { XDG_CONFIG_HOME: root });
            const details = args.join(' ') + ': ' + outputOf(result);
            if (expected === null) {
                ok(result.code !== 0 && outputOf(result).includes(name), details);
            } else {
                strictEqual(result.code, 0, details);
                strictEqual(result.stdout.trim(), expected, details);
            }
        };
        const stored = 'store store store';
        const local = 'local local local';
        await check(['bun'], stored);
        configure(false);
        await check(['bun', 'run'], null);
        await check(['bun', '--no-install'], 'store', './src/explicit.ts');
        await check(['bun', 'run', '--install=fallback'], stored);
        const invalid = await runCno(['bun', '--install=true', ...offline, './src/main.ts'], project, cache);
        ok(invalid.code !== 0 && outputOf(invalid).includes('--install'), outputOf(invalid));
        configure('auto');
        Deno.mkdirSync(modules);
        await check(['run', '--bun'], null);
        await check(['run'], stored);
        configure(true);
        await check(['bun'], stored);
        await check(['bun', '--install=disable'], null);
        await check(['bun', '--install=disable', '-i'], stored);
        await check(['bun', '-i', '--no-install', '--install=force'], null);
        await check(['bun', 'test', '--install=force'], null, './src/origin.spec.ts');

        const installed = join(modules, name);
        Deno.mkdirSync(installed);
        Deno.writeTextFileSync(join(installed, 'package.json'), JSON.stringify(manifest));
        Deno.writeTextFileSync(join(installed, 'index.js'), 'export const origin = "local";');
        await check(['bun'], local);
        await check(['bun'], 'store', './src/versioned.ts');
        configure('force');
        await check(['bun', 'run'], stored);
        await check(['bun', 'run', '--no-install'], local);
        await check(['bun', '--install=auto'], local);
        await check(['bun', '--install=auto'], null, './src/versioned.ts');
        await check(['run'], local);
        const tests = await runCno(['bun', 'test', ...offline, './src/origin.spec.ts'], project, cache);
        strictEqual(tests.code, 0, outputOf(tests));

        const sibling = join(root, 'sibling');
        Deno.mkdirSync(sibling);
        const siblingManifest = join(sibling, 'package.json');
        Deno.writeTextFileSync(siblingManifest, '{}');
        Deno.writeTextFileSync(join(sibling, 'main.ts'), 'console.log(require("cno-policy-fixture").origin);');
        configure('auto');
        const cached = await runCno(['cache', '--bun', '--cached-only', '--npm-mode=soft', './main.ts'], sibling, cache);
        strictEqual(cached.code, 0, outputOf(cached));
        ok(!existsSync(join(sibling, 'node_modules')));
        const replay = await runCno(['bun', '--cached-only', '--frozen', './main.ts'], sibling, cache);
        strictEqual(replay.code, 0, outputOf(replay));
        strictEqual(replay.stdout.trim(), 'store');
        Deno.writeTextFileSync(siblingManifest, JSON.stringify({ dependencies }));
        await check(['bun'], 'store', '../sibling/main.ts');
        await check(['bun', '--no-install'], null, '../sibling/main.ts');

        Deno.writeTextFileSync(join(source, 'worker.ts'), [
            'import { parentPort } from "node:worker_threads";',
            'import { origin } from "cno-policy-fixture";',
            'parentPort.postMessage(origin);',
        ].join('\n'));
        Deno.writeTextFileSync(join(source, 'parent.ts'), `
            import { Worker } from 'node:worker_threads';
            const worker = new Worker(new URL('./worker.ts', import.meta.url));
            const timer = setTimeout(() => { worker.terminate(); process.exitCode = 1; }, 8000);
            worker.once('error', error => { console.error(error); process.exitCode = 1; });
            worker.once('message', origin => console.log(origin));
            worker.once('exit', code => { clearTimeout(timer); if (code) process.exitCode = code; });
        `);
        await check(['bun', '--install=force'], 'store', './src/parent.ts');
    });
});

Deno.test({ name: 'bun: changing install policy keeps equal-version local and store graphs distinct', timeout: 60000 }, async () => {
    await withTempDir('bun-policy-lock', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const name = 'cno-policy-origin';
        const local = join(project, 'node_modules', name);
        const manifest = { name, version: '1.0.0', main: 'index.js', imports: { '#value': './value.js' } };
        const files = (origin: string) => ({
            'index.js': 'import child from "./value"; import value from "#value"; export default [child, value].join(":");',
            'value.js': 'export default ' + JSON.stringify(origin) + ';',
        });
        prepareCache(cache);
        const store = await writeCachedNpmPackage(cache, name, manifest.version, manifest, files('store'));
        Deno.mkdirSync(local, { recursive: true });
        Deno.writeTextFileSync(join(local, 'package.json'), JSON.stringify(manifest));
        for (const [path, source] of Object.entries(files('local'))) Deno.writeTextFileSync(join(local, path), source);
        Deno.writeTextFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { [name]: manifest.version } }));
        Deno.writeTextFileSync(join(project, 'bunfig.toml'), '[install]\nauto = "force"');
        Deno.writeTextFileSync(join(project, 'main.ts'), `
            import bare from 'cno-policy-origin';
            import local from './node_modules/cno-policy-origin/index.js';
            console.log(bare, local, require('cno-policy-origin').default);
        `);
        const invoke = async (args: string[], expected?: string) => {
            const result = await runCno([...args, '--cached-only', './main.ts'], project, cache);
            strictEqual(result.code, 0, outputOf(result));
            if (expected) strictEqual(result.stdout.trim(), expected, outputOf(result));
        };
        const forced = 'store:store local:local store:store';
        const installed = 'local:local local:local local:local';
        await invoke(['cache', '--bun']);
        await invoke(['bun', '--frozen'], forced);
        await invoke(['bun', '--no-install'], installed);
        const incompatible = await runCno(['bun', '--no-install', '--frozen', './main.ts'], project, cache);
        ok(incompatible.code !== 0 && outputOf(incompatible).includes('Resolved edge not in lock'), outputOf(incompatible));
        await invoke(['cache', '--bun', '--install=auto']);
        await invoke(['cache', '--bun', '--install=auto', '--frozen']);
        await invoke(['run', '--bun', '--install=auto', '--frozen'], installed);
        await invoke(['bun', '--install=force'], forced);
        const pack = join(root, 'force.jspack');
        await invoke(['pack', '--bun', '--install=force', '--out=' + pack]);
        for (const path of [project, store]) Deno.removeSync(path, { recursive: true });
        const result = await runCno(['run', ...offline, pack], root, cache);
        strictEqual(result.code, 0, outputOf(result));
        strictEqual(result.stdout.trim(), forced, outputOf(result));
    });
});

Deno.test({ name: 'bun cache: repeated soft and hard projections preserve aliases, bins and user-owned directories', timeout: 120000 }, async () => {
    await withTempDir('bun-cache-roots', async root => {
        const cache = join(root, 'cache');
        const bin = 'cno-policy-alias-tool';
        const manifest = { dependencies: { foo: '1.0.0', alias: 'npm:@fixture/actual@1.0.0' } };
        prepareCache(cache);
        await writeCachedNpmPackage(cache, 'foo', '1.0.0', { dependencies: { 'foo-child': '1.0.0' } }, {
            'index.js': 'export { value } from "foo-child";',
        });
        await writeCachedNpmPackage(cache, 'foo-child', '1.0.0', {}, { 'index.js': 'export const value = "child";' });
        await writeCachedNpmPackage(cache, '@fixture/actual', '1.0.0', { bin: { [bin]: './cli.js' } }, {
            'index.js': 'export const value = "scoped";',
            'cli.js': '#!/usr/bin/env bun\nimport { value } from "./index.js"; console.log("TOOL:" + value);',
        });

        for (const installed of [false, true]) {
            const project = join(root, installed ? 'installed' : 'fresh');
            const modules = join(project, 'node_modules');
            const bins = join(modules, '.bin');
            const packageFile = join(project, 'package.json');
            const env = { XDG_CONFIG_HOME: root };
            Deno.mkdirSync(project);
            Deno.writeTextFileSync(packageFile, JSON.stringify(manifest));
            Deno.writeTextFileSync(join(project, 'main.ts'), `
                import { value as foo } from 'foo';
                import { value as alias } from 'alias';
                console.log(foo, alias);
            `);
            const invoke = async (args: string[], expected?: string) => {
                const result = await runCno(args, project, cache, env);
                const details = project + ' ' + args.join(' ') + ': ' + outputOf(result);
                strictEqual(result.code, 0, details);
                if (expected !== undefined) strictEqual(result.stdout.trim(), expected, details);
            };
            const checkBin = async () => {
                const names = readdirSync(bins);
                ok(names.includes(bin) || names.includes(bin + '.cmd'), names.join(', '));
                await invoke(['bun', 'run', '--cached-only', '--no-lock', bin], 'TOOL:scoped');
            };
            if (installed) {
                await writeCachedNpmPackage(cache, 'subpath-only', '1.0.0', {
                    exports: { './child': './child.js' },
                }, { 'child.js': 'export const child = "subpath";' });
                Deno.writeTextFileSync(packageFile, JSON.stringify({
                    dependencies: { ...manifest.dependencies, 'subpath-only': '1.0.0' },
                    optionalDependencies: { unavailable: '1.0.0' },
                    devDependencies: { 'foo-child': '1.0.0' },
                }));
                await invoke(['bun', 'install', '--offline', '--omit=dev']);
                await checkBin();
                await invoke(['cache', '--bun', '--cached-only', '--npm-mode=soft']);
                Deno.writeTextFileSync(join(project, 'child.ts'), 'import { child } from "subpath-only/child"; console.log(child);');
                await invoke(['cache', '--bun', '--cached-only', '--npm-mode=hard', './child.ts']);
                await invoke(['bun', '--cached-only', '--frozen', './child.ts'], 'subpath');
                ok(!existsSync(join(modules, 'foo-child')) && !existsSync(join(modules, 'unavailable')));
                await invoke(['bun', 'ci', '--offline', '--omit=dev']);
            }
            for (const mode of installed ? ['hard'] : ['soft', 'soft', 'hard', 'hard', 'soft']) {
                await invoke(['cache', '--bun', '--cached-only', '--npm-mode=' + mode, './main.ts']);
                const virtual = join(modules, '.cts');
                if (mode === 'soft' && existsSync(virtual)) Deno.removeSync(virtual, { recursive: true });
                for (const [name, target] of [['foo', 'foo'], ['alias', '@fixture/actual']] as const) {
                    const pkg = JSON.parse(Deno.readTextFileSync(join(modules, name, 'package.json')));
                    strictEqual(pkg.name, target);
                }
                await invoke(['bun', '--cached-only', '--frozen', './main.ts'], 'child scoped');
                await invoke(['bun', '--cached-only', '--no-lock', './main.ts'], 'child scoped');
            }
            await checkBin();
            if (!installed) {
                Deno.writeTextFileSync(packageFile, JSON.stringify({
                    dependencies: { ...manifest.dependencies, another: 'npm:foo@1.0.0' },
                }));
                await invoke(['cache', '--bun', '--cached-only', '--npm-mode=hard']);
                strictEqual(Deno.realPathSync(join(modules, 'another')), Deno.realPathSync(join(modules, 'foo')));
                Deno.writeTextFileSync(packageFile, JSON.stringify({ dependencies: { foo: '1.0.0' } }));
                await invoke(['cache', '--bun', '--cached-only', '--npm-mode=soft']);
                const stale = await runCno(['bun', '--cached-only', '--frozen', './main.ts'], project, cache, env);
                ok(stale.code !== 0 && outputOf(stale).includes('Resolved edge not in lock'), outputOf(stale));
                const removed = await runCno(['bun', 'run', '--cached-only', bin], project, cache, env);
                ok(removed.code !== 0 && outputOf(removed).includes('Script not found'), outputOf(removed));
                Deno.writeTextFileSync(packageFile, '{}');
                await invoke(['cache', '--bun', '--cached-only', '--npm-mode=hard']);
                ok(!existsSync(join(modules, 'foo')));
                Deno.writeTextFileSync(packageFile, JSON.stringify({
                    dependencies: { renamed: manifest.dependencies.alias },
                }));
                await invoke(['bun', 'install', '--offline']);
                await checkBin();
                strictEqual(existsSync(join(modules, 'alias')), false);
                Deno.writeTextFileSync(packageFile, '{}');
                await invoke(['bun', 'install', '--offline']);
                ok(!readdirSync(bins).some(name => name === bin || name === bin + '.cmd'));
                continue;
            }

            const local = join(modules, 'foo');
            const marker = join(local, 'user-marker');
            Deno.renameSync(local, join(project, 'previous-foo'));
            const missing = await runCno(['cache', '--bun', '--cached-only'], project, cache, env);
            ok(missing.code !== 0 && outputOf(missing).includes('Missing installed package: foo'), outputOf(missing));
            Deno.mkdirSync(local);
            Deno.writeTextFileSync(join(local, 'package.json'), JSON.stringify({ name: 'foo', version: '1.0.0' }));
            Deno.writeTextFileSync(join(local, 'index.js'), 'export const value = "local";');
            Deno.writeTextFileSync(marker, 'keep me');
            await invoke(['cache', '--bun', '--cached-only', '--install=force', '--npm-mode=soft', './main.ts']);
            const rejected = await runCno(['bun', 'install', '--offline'], project, cache, env);
            ok(rejected.code !== 0 && outputOf(rejected).includes('unmanaged package'), outputOf(rejected));
            strictEqual(Deno.readTextFileSync(marker), 'keep me');
            Deno.writeTextFileSync(packageFile, '{}');
            await invoke(['bun', 'install', '--offline']);
            strictEqual(Deno.readTextFileSync(marker), 'keep me');
        }
    });
});

Deno.test({ name: 'bun cache: declared roots are not imports or install pins', timeout: 90000 }, async () => {
    await withTempDir('bun-cache-declared', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const modules = join(project, 'node_modules');
        const manifest = join(project, 'package.json');
        const dependencies = { 'subpath-only': '1.0.0', alias: 'npm:external@1' };
        const optionalDependencies = { unavailable: '1', incompatible: '1' };
        const env = { XDG_CONFIG_HOME: root };
        prepareCache(cache);
        await writeCachedNpmPackage(cache, 'subpath-only', '1.0.0', {
            exports: { './child': './child.js' },
        }, { 'child.js': 'export default "child";' });
        await writeCachedNpmPackage(cache, 'tagged', '1.0.0+meta', {}, { 'index.js': 'export default "new";' });
        const incompatibleBin = 'cno-incompatible-tool';
        await writeCachedNpmPackage(cache, 'incompatible', '1.0.0', {
            os: ['unsupported-os'], scripts: { install: 'node fail.js' }, bin: { [incompatibleBin]: './cli.js' },
        }, { 'fail.js': 'throw new Error("unsupported package installed");', 'cli.js': 'console.log("unexpected");' });
        const alias = join(modules, 'alias');
        Deno.mkdirSync(alias, { recursive: true });
        Deno.writeTextFileSync(join(alias, 'package.json'), JSON.stringify({ name: 'external', version: '1.0.0' }));
        Deno.writeTextFileSync(join(alias, 'index.js'), 'export default "local";');
        Deno.writeTextFileSync(manifest, JSON.stringify({ dependencies, optionalDependencies }));
        const source = 'import value from "subpath-only/child"; import alias from "alias";';
        Deno.writeTextFileSync(join(project, 'main.ts'), source + 'console.log(value, alias);');
        const check = async (args: string[], expected?: string, error?: string) => {
            const result = await runCno(args, project, cache, env);
            const details = args.join(' ') + ': ' + outputOf(result);
            if (error) {
                ok(result.code !== 0 && outputOf(result).includes(error), details);
            } else {
                strictEqual(result.code, 0, details);
                if (expected) strictEqual(result.stdout.trim(), expected, details);
            }
        };
        const scan = ['cache', '--bun', '--cached-only'];
        const replay = ['bun', '--cached-only', '--frozen', './main.ts'];
        await check(scan);
        await check(['bun', 'run', '--cached-only', incompatibleBin], undefined, 'Script not found');
        await check([...scan, '--npm-mode=soft', './main.ts']);
        await check(replay, 'child local');
        await check(['bun', 'ci', '--offline'], undefined, 'install records');
        await check([...scan, 'npm:subpath-only@1.0.0'], undefined, 'subpath-only');
        Deno.writeTextFileSync(manifest, JSON.stringify({
            dependencies: { ...dependencies, tagged: '1.0.0+meta' }, optionalDependencies,
        }));
        Deno.writeTextFileSync(join(project, 'main.ts'), source + 'import tagged from "tagged"; console.log(value, alias, tagged);');
        await check([...scan, '--frozen', './main.ts'], undefined, 'tagged');
        for (const mode of ['hard', 'soft']) {
            await check([...scan, '--npm-mode=' + mode, './main.ts']);
            const target = Deno.realPathSync(join(modules, 'tagged'));
            const otherMode = mode === 'soft' ? 'hard' : 'soft';
            await check([...scan, '--frozen', '--npm-mode=' + otherMode, './main.ts']);
            strictEqual(Deno.realPathSync(join(modules, 'tagged')), target);
            await check(replay, 'child local new');
        }
        for (const name of Object.keys(optionalDependencies)) ok(!existsSync(join(modules, name)), name);
        Deno.writeTextFileSync(join(project, 'missing.ts'), 'import "unavailable";');
        await check([...scan, './missing.ts'], undefined, 'unavailable');
        Deno.writeTextFileSync(manifest, JSON.stringify({
            dependencies: { required: 'npm:unavailable@1' }, optionalDependencies,
        }));
        await check(scan, undefined, 'unavailable');
    });
});

Deno.test({ name: 'bun cache: frozen graphs follow the installed tree across production, layout and store changes', timeout: 90000 }, async () => {
    await withTempDir('bun-install-graph', async root => {
        const project = join(root, 'app');
        const env = { XDG_CONFIG_HOME: root };
        const modules = join(project, 'node_modules');
        const development = { tool: '1.0.0' };
        const dependencies = { parent: '1.0.0', alias: 'npm:leaf@1' };
        const manifest = join(project, 'package.json');
        Deno.mkdirSync(project);
        Deno.writeTextFileSync(manifest, JSON.stringify({ dependencies, devDependencies: development }));
        Deno.writeTextFileSync(join(project, 'main.ts'), 'import value from "parent"; console.log(value);');
        Deno.writeTextFileSync(join(project, 'dev.ts'), 'import value from "tool"; console.log(value);');
        const prepare = async (name: string) => {
            const dir = join(root, name);
            prepareCache(dir);
            await writeCachedNpmPackage(dir, 'parent', '1.0.0', { optionalDependencies: { leaf: '1' }, bin: './index.js' }, {
                'index.js': 'export { default } from "leaf";',
            });
            await writeCachedNpmPackage(dir, 'leaf', '1.0.0', {}, { 'index.js': 'export default "' + name + '";' });
            await writeCachedNpmPackage(dir, 'tool', '1.0.0', {}, { 'index.js': 'export default "dev";' });
            return dir;
        };
        let cache = await prepare('first');
        const check = async (args: string[], expected?: string) => {
            const result = await runCno(args, project, cache, env);
            const details = args.join(' ') + ': ' + outputOf(result);
            strictEqual(result.code, 0, details);
            if (expected) strictEqual(result.stdout.trim(), expected, details);
        };
        const rejected = async (entry: string, frozen: boolean) => {
            const args = ['bun', '--cached-only', ...(frozen ? ['--frozen'] : []), entry];
            const result = await runCno(args, project, cache, env);
            ok(result.code !== 0 && outputOf(result).includes(frozen ? 'Resolved edge not in lock' : 'tool'), outputOf(result));
        };
        const scan = ['cache', '--bun', '--cached-only'];
        const replay = ['bun', '--cached-only', '--frozen', './main.ts'];
        const production = ['bun', 'ci', '--production', '--offline'];
        await check([...scan, './dev.ts']);
        await check(['bun', '--cached-only', '--frozen', './dev.ts'], 'dev');
        Deno.mkdirSync(modules, { recursive: true });
        const binDir = join(modules, '.bin');
        Deno.writeTextFileSync(binDir, 'block link creation');
        const interrupted = await runCno(['bun', 'install', '--production', '--offline'], project, cache, env);
        ok(interrupted.code !== 0, outputOf(interrupted));
        for (const flags of [[], ['--frozen']]) {
            const result = await runCno(['bun', '--cached-only', ...flags, './dev.ts'], project, cache, env);
            ok(result.code !== 0 && outputOf(result).includes('Retry cno bun install'), outputOf(result));
        }
        Deno.removeSync(binDir);
        await check(['bun', 'install', '--production', '--offline']);
        await rejected('./dev.ts', false);
        await rejected('./dev.ts', true);
        await check(['bun', 'install', '--offline']);
        await check([...scan, './main.ts', './dev.ts']);
        Deno.writeTextFileSync(manifest, JSON.stringify({
            dependencies: { alias: dependencies.alias, parent: dependencies.parent }, devDependencies: development,
        }));
        await check(['bun', 'ci', '--offline']);
        await check(replay, 'first');
        await check(production);
        await rejected('./dev.ts', false);
        await rejected('./dev.ts', true);
        for (const mode of ['soft', 'hard', 'soft']) {
            await check([...production, '--npm-mode=' + mode]);
            await check(['bun', '--cached-only', './main.ts'], 'first');
            await rejected('./main.ts', true);
            await check([...scan, './main.ts']);
            await check(replay, 'first');
        }
        cache = await prepare('second');
        await check(production);
        await rejected('./main.ts', true);
        await check(['bun', '--cached-only', './main.ts'], 'second');
        strictEqual(Deno.realPathSync(join(modules, 'alias')), Deno.realPathSync(join(cache, 'npm', 'leaf@1.0.0')));
    });
});
