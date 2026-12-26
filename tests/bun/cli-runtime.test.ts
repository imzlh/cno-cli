import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { commandEnv, jsonLine, normalizedPath, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { runCnoWithInput } from '../_helpers/cli-stage-run.ts';
import { withTempDir } from '../_helpers/temp.ts';

const offline = ['--cached-only', '--no-lock', '--no-http', '--no-jsr'];

Deno.test({ name: 'bun cli: effective cwd owns bunfig and preloads; the entry selects the nearest tsconfig', timeout: 110000 }, async () => {
    await withTempDir('bun-cli-project', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const source = join(project, 'src');
        const configs = join(project, 'configs');
        prepareCache(cache);
        Deno.mkdirSync(source, { recursive: true });
        Deno.mkdirSync(configs);
        const tsconfig = (target: string) => JSON.stringify({ compilerOptions: { paths: { fixture: [target] } } });
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), 'preload = "./missing.ts"');
        Deno.writeTextFileSync(join(project, 'deno.json'), '{"imports":{"fixture":"./deno.ts"}}');
        Deno.writeTextFileSync(join(project, 'tsconfig.json'), tsconfig('./parent.ts'));
        Deno.writeTextFileSync(join(project, 'parent.ts'), 'export default "parent";');
        Deno.writeTextFileSync(join(project, 'deno.ts'), 'export default "deno";');
        Deno.writeTextFileSync(join(source, 'tsconfig.json'), tsconfig('./child.ts'));
        Deno.writeTextFileSync(join(source, 'child.ts'), 'export default "child";');
        Deno.writeTextFileSync(join(source, 'main.ts'), `
            import value from 'fixture';
            console.log('PROJECT:' + JSON.stringify({
                value, events: globalThis.events ?? [], bun: 'path' in import.meta,
                configured: typeof CONFIGURED === 'undefined' ? null : CONFIGURED,
            }));
        `);
        const check = async (
            args: string[], value: string, events: string[], configured: number | null, bun = true, entry = './src/main.ts',
        ) => {
            const result = await runCno([...args, ...offline, entry], project, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'PROJECT:'), { value, events, bun, configured });
        };
        await check(['bun'], 'child', [], null);
        Deno.writeTextFileSync(join(project, 'bunfig.toml'), 'preload = "./init.ts"\n[define]\nCONFIGURED = "10"');
        Deno.writeTextFileSync(join(source, 'bunfig.toml'), 'preload = "./should-not-run.ts"');
        Deno.writeTextFileSync(join(project, 'init.ts'), 'globalThis.events = ["default"];');
        const custom = join(configs, 'custom.toml');
        Deno.writeTextFileSync(custom, 'preload = ["./custom.ts"]\n[define]\nCONFIGURED = "20"');
        Deno.writeTextFileSync(join(project, 'custom.ts'), 'globalThis.events = ["custom"];');
        await check(['run', '--bun'], 'child', ['default'], 10);
        await check(['bun', 'run', '-c', 'configs/custom.toml'], 'child', ['custom'], 20);
        await check(['--bun', '--config=' + custom, 'run', '--tsconfig-override=tsconfig.json'], 'parent', ['custom'], 20);
        await check(['bun', '--no-config'], 'child', [], null);
        await check(['run'], 'deno', [], null, false);
        Deno.copyFileSync(join(source, 'main.ts'), join(source, 'index.ts'));
        await check(['bun'], 'child', ['default'], 10, true, './src');
        Deno.writeTextFileSync(join(project, 'src.js'), 'throw new Error("unexpected file");');
        await check(['bun', 'run'], 'child', ['default'], 10, true, './src/');
        Deno.writeTextFileSync(join(project, 'package.json'), JSON.stringify({ module: './src/main.js', main: './parent.ts' }));
        await check(['run', '--bun'], 'child', ['default'], 10, true, '.');
        Deno.writeTextFileSync(join(source, 'project.spec.ts'), `
            import value from 'fixture';
            test('tsconfig', () => console.log('TEST_PROJECT:' + value + ':' + CONFIGURED));
        `);
        for (const [args, expected] of [[['--bun', 'test'], 'child'], [['test', '--bun', '--tsconfig-override=tsconfig.json'], 'parent']] as const) {
            const result = await runCno([...args, ...offline, './src/project.spec.ts'], project, cache);
            strictEqual(result.code, 0, outputOf(result));
            ok(result.stdout.includes('TEST_PROJECT:' + expected + ':10'), outputOf(result));
        }
    });
});

Deno.test({ name: 'bun cli: local tsconfig chains inherit path roots and JSX options', timeout: 45000 }, async () => {
    await withTempDir('bun-cli-extends', async root => {
        const cache = join(root, 'cache');
        const configs = join(root, 'configs');
        const project = join(root, 'app');
        prepareCache(cache);
        Deno.mkdirSync(join(configs, 'lib'), { recursive: true });
        Deno.mkdirSync(project);
        Deno.writeTextFileSync(join(configs, 'base.json'), `{
            "compilerOptions": {
                "jsx": "react", "jsxFactory": "unused", "jsxFragmentFactory": "Group",
                "paths": { "@lib/*": ["./lib/*",], },
            },
        }`);
        Deno.writeTextFileSync(join(configs, 'ui.json'), JSON.stringify({
            extends: './base.json', compilerOptions: { jsxFactory: 'render' },
        }));
        Deno.writeTextFileSync(join(project, 'tsconfig.json'), '{"extends":"../configs/ui.json"}');
        Deno.writeTextFileSync(join(project, 'custom.json'), JSON.stringify({
            extends: './tsconfig.json', compilerOptions: { paths: { '@lib/*': ['./*'] } },
        }));
        Deno.writeTextFileSync(join(configs, 'lib', 'label.ts'), 'export default "base";');
        Deno.writeTextFileSync(join(project, 'label.ts'), 'export default "app";');
        Deno.writeTextFileSync(join(project, 'view.tsx'), `
            import label from '@lib/label';
            const Group = 'group';
            const render = (tag, props, ...children) => [tag, props, ...children];
            console.log('VIEW:' + JSON.stringify({ view: <><span title={label} /></> }));
        `);
        Deno.writeTextFileSync(join(project, 'view.ts'), 'throw new Error("wrong extension order");');
        for (const [flags, title, entry] of [
            [[], 'base', './view.tsx'], [[], 'base', './view'], [['--tsconfig-override=custom.json'], 'app', 'view'],
        ] as const) {
            const result = await runCno(['bun', 'run', ...offline, ...flags, entry], project, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'VIEW:'), { view: ['group', null, ['span', { title }]] });
        }
    });
});

Deno.test({ name: 'bun cli: module identity, per-module metadata, argv and preload order are preserved', timeout: 90000 }, async () => {
    await withTempDir('bun-cli-argv', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        prepareCache(cache);
        Deno.mkdirSync(project);
        Deno.writeTextFileSync(join(project, 'bunfig.toml'), 'preload = "./first.ts"');
        Deno.writeTextFileSync(join(project, 'first.ts'), `
            globalThis.order = [import.meta.file];
            globalThis.initialMain = Bun.main;
            globalThis.initialArg = process.argv[1];
            import.meta.env.CNO_BUN_META = 'from preload';
        `);
        for (const name of ['second', 'third', 'fourth']) {
            Deno.writeTextFileSync(join(project, name + '.ts'), 'globalThis.order.push(import.meta.file);');
        }
        Deno.writeTextFileSync(join(project, 'dep.ts'), 'export const main = import.meta.main;');
        Deno.writeTextFileSync(join(project, 'entry.ts'), `
            import runtime, { version } from 'bun';
            import * as dep from './dep.ts';
            const meta = import.meta;
            console.log('IDENTITY:' + JSON.stringify({
                order, version, stable: !Reflect.set(Bun, 'version', 'invalid') && version === Bun.version,
                identity: runtime === globalThis.Bun && runtime === meta.require('bun'),
                main: meta.main && !dep.main && meta.path === Bun.main && initialMain === Bun.main &&
                    initialArg === meta.path && process.argv[1] === meta.path,
                path: meta.path, file: meta.file, dir: meta.dir, resolved: meta.resolveSync('./dep.ts'),
                builtin: meta.resolveSync('fs'), same: meta.require('./dep.ts') === dep,
                env: meta.env === Bun.env && meta.env === process.env && meta.env.CNO_BUN_META,
                argv: Bun.argv === process.argv && Bun.argv.slice(2), args: Deno.args,
            }));
        `);
        const args = ['--define', 'ARG:7', '--', '', 'two words'];
        const result = await runCno([
            'bun', '--cwd=project', '-r', './second.ts', 'run', '--require=./third.ts', '--import', './fourth.ts',
            ...offline, './entry', '--', ...args,
        ], root, cache);
        strictEqual(result.code, 0, outputOf(result));
        const { path, dir, resolved, ...identity } = jsonLine(result, 'IDENTITY:');
        const canonical = Deno.realPathSync(project);
        strictEqual(normalizedPath(path), normalizedPath(join(canonical, 'entry.ts')));
        strictEqual(normalizedPath(dir), normalizedPath(canonical));
        strictEqual(normalizedPath(resolved), normalizedPath(join(canonical, 'dep.ts')));
        deepStrictEqual(identity, {
            order: ['first.ts', 'second.ts', 'third.ts', 'fourth.ts'], version: '1.4.4', stable: true, identity: true,
            main: true, file: 'entry.ts', builtin: 'node:fs', same: true, env: 'from preload', argv: args, args,
        });
        for (const target of ['./entry.js', 'entry', Bun.pathToFileURL(join(project, 'entry')).href + '?query#hash']) {
            const shorthand = await runCno(['bun', ...offline, target, ...args], project, cache);
            strictEqual(shorthand.code, 0, outputOf(shorthand));
            const record = jsonLine(shorthand, 'IDENTITY:');
            strictEqual(record.main, true, outputOf(shorthand));
            strictEqual(record.file, 'entry.ts');
            deepStrictEqual(record.argv, args);
        }
        const piped = await runCnoWithInput(['bun', 'run', ...offline, '--jsx-runtime=classic', '--jsx-factory=render', '-', '--', 'arg'], `
            const render = (tag: string) => tag;
            console.log('STDIN:' + JSON.stringify({ main: Bun.main.endsWith('[stdin]'), view: <span />, args: Bun.argv.slice(1) }));
        `, root, commandEnv(cache), 35000);
        strictEqual(piped.code, 0, outputOf(piped));
        deepStrictEqual(jsonLine(piped, 'STDIN:'), { main: true, view: 'span', args: ['-', 'arg'] });
    });
});

Deno.test({ name: 'bun cli: help and version skip project side effects; invalid settings stop before entry', timeout: 30000 }, async () => {
    await withTempDir('bun-cli-errors', async root => {
        const cache = join(root, 'cache');
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), '[loader]\n".txt" = "invalid"');
        Deno.writeTextFileSync(join(root, 'entry.ts'), 'console.log("entered")');
        for (const [args, expected, unrelated] of [
            [['bun'], 'BUN COMMANDS', 'DENO COMPATIBILITY'],
            [['bun', 'help'], 'bunfig.toml', 'DENO COMPATIBILITY'],
            [['bun', 'run', '--help'], '--if-present', '--production'],
            [['test', '--bun', '--help'], 'Timeout per test or hook', 'Per-file worker timeout'],
            [['bun', 'ci', '-h'], '--production', '--package'],
            [['bunx', '--help'], '--package', '--production'],
            [['bun', 'run', '--version'], '1.4.4', 'USAGE'],
        ] as const) {
            const result = await runCno([...args], root, cache, { BUN_OPTIONS: '--invalid' });
            strictEqual(result.code, 0, outputOf(result));
            ok(result.stdout.includes(expected) && !result.stdout.includes(unrelated), outputOf(result));
        }
        for (const [option, diagnostic] of [
            ['--no-env-file', 'bunfig.toml'], ['--config=missing.toml', 'missing.toml'], ['--config=deno.json', 'TOML'],
        ]) {
            const result = await runCno(['bun', 'run', option, './entry.ts'], root, cache);
            ok(result.code !== 0 && result.stderr.includes(diagnostic), outputOf(result));
            strictEqual(result.stdout, '', outputOf(result));
        }
        for (const [source, diagnostic] of [
            ['[run]\nsilent = true\nsilent = false', /Cannot redefine key 'silent'.*line 3, column/],
            ['run = 2026-12-25', /\[run\] must be a table/],
        ] as const) {
            Deno.writeTextFileSync(join(root, 'bunfig.toml'), source);
            const result = await runCno(['bun', 'run', './entry.ts'], root, cache);
            ok(result.code !== 0 && diagnostic.test(result.stderr), outputOf(result));
            strictEqual(result.stdout, '');
        }
        Deno.writeFileSync(join(root, 'bunfig.toml'), new Uint8Array([0x70, 0x72, 0x65, 0x6c, 0x6f, 0x61, 0x64, 0x3d, 0x22, 0xff, 0x22]));
        const invalidUtf8 = await runCno(['bun', 'run', './entry.ts'], root, cache);
        ok(invalidUtf8.code !== 0 && invalidUtf8.stderr.includes('Invalid UTF-8'), outputOf(invalidUtf8));
        strictEqual(invalidUtf8.stdout, '');
    });
});
