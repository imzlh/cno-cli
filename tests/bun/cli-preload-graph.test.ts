import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';

const offline = ['--cached-only', '--no-http', '--no-jsr', '--no-node', '--no-oxc'];

Deno.test({ name: 'bun: caller preloads and JSX coexist with per-importer aliases and a package-owned graph', timeout: 90000 }, async () => {
    await withTempDir('bun-graph-roots', async root => {
        const caller = join(root, 'caller');
        const project = join(root, 'package');
        const source = join(project, 'src');
        const nested = join(source, 'nested');
        const cache = join(root, 'cache');
        const pack = join(root, 'app.jspack');
        const entry = '../package/src/main';
        const config = (target: string, factory: string) => JSON.stringify({ compilerOptions: {
            baseUrl: '.', paths: { label: [target] }, jsx: 'react', jsxFactory: factory,
        } });
        Deno.mkdirSync(caller);
        Deno.mkdirSync(join(nested, 'data'), { recursive: true });
        Deno.writeTextFileSync(join(caller, 'package.json'), '{"dependencies":{"should-not-install":"1.0.0"}}');
        Deno.writeTextFileSync(join(caller, 'bunfig.toml'), 'preload = "./pre.ts"');
        Deno.writeTextFileSync(join(caller, 'tsconfig.json'), config('./caller', 'render'));
        Deno.writeTextFileSync(join(caller, 'caller.ts'), 'export default "caller";');
        Deno.writeTextFileSync(join(caller, 'pre.ts'), 'import label from "label"; globalThis.pre = label;');
        Deno.writeTextFileSync(join(project, 'package.json'), '{}');
        Deno.writeTextFileSync(join(project, 'bunfig.toml'), 'preload = "./should-not-run.ts"');
        Deno.writeTextFileSync(join(project, 'tsconfig.json'), config('./package', 'wrong'));
        Deno.writeTextFileSync(join(project, 'package.ts'), 'export default "package";');
        Deno.writeTextFileSync(join(source, 'deno.json'), '{"imports":{"label":"./missing.ts"}}');
        Deno.writeTextFileSync(join(nested, 'jsconfig.json'), config('./data/', 'wrong'));
        Deno.writeTextFileSync(join(nested, 'data.ts'), 'throw new Error("lost trailing slash");');
        Deno.writeTextFileSync(join(nested, 'data', 'index.ts'), 'export default "nested";');
        Deno.writeTextFileSync(join(nested, 'read.ts'), `
            import label from 'label';
            export const pair = [label, require('label').default];
        `);
        Deno.writeTextFileSync(join(source, 'main.tsx'), `
            import label from 'label';
            import { pair } from './nested/read';
            const render = tag => tag;
            console.log([globalThis.pre, label, ...pair, <tag />].join(':'));
        `);
        const run = (args: string[]) => runCno([...args, ...offline, entry], caller, cache);
        const mixed = await run(['cache', '--bun', './pre.ts']);
        ok(mixed.code !== 0 && outputOf(mixed).includes('different project config roots'), outputOf(mixed));
        for (const directory of [cache, caller, project, source]) ok(!existsSync(join(directory, 'cts.lock')));
        ok(!existsSync(cache));
        prepareCache(cache);
        const override = await run(['bun', '--tsconfig-override=tsconfig.json']);
        strictEqual(override.code, 0, outputOf(override));
        strictEqual(override.stdout.trim(), 'caller:caller:caller:caller:tag');
        const cached = await run(['cache', '--bun', '../package/src/nested/read.ts']);
        strictEqual(cached.code, 0, outputOf(cached));
        ok(existsSync(join(project, 'cts.lock')));
        for (const directory of [cache, caller, source]) ok(!existsSync(join(directory, 'cts.lock')));
        const frozen = await run(['run', '--bun', '--frozen']);
        strictEqual(frozen.code, 0, outputOf(frozen));
        strictEqual(frozen.stdout.trim(), 'caller:package:nested:nested:tag');
        const packed = await run(['pack', '--bun', '--frozen', '--out=' + pack]);
        strictEqual(packed.code, 0, outputOf(packed));
        for (const directory of [caller, project]) Deno.removeSync(directory, { recursive: true });
        const replay = await runCno(['run', ...offline, pack], root, cache);
        strictEqual(replay.code, 0, outputOf(replay));
        strictEqual(replay.stdout, frozen.stdout);
    });
});

Deno.test({ name: 'bun preload graph: cache freezes bunfig preloads and packs replay them offline', timeout: 120000 }, async () => {
    await withTempDir('bun-preload-graph', async root => {
        const project = join(root, 'project');
        const relocated = join(root, 'relocated');
        const cache = join(root, 'cache');
        prepareCache(cache);
        Deno.mkdirSync(project);
        Deno.mkdirSync(relocated);
        Deno.writeTextFileSync(join(project, 'bunfig.toml'), 'preload = ["./pre.ts"]\n');
        Deno.writeTextFileSync(join(project, 'pre.ts'), `
            globalThis.order ??= [];
            globalThis.order.push('configured');
            await import('./dependency.ts');
            globalThis.preloadMain = Bun.main;
        `);
        Deno.writeTextFileSync(join(project, 'dependency.ts'), "globalThis.order.push('dependency');");
        Deno.writeTextFileSync(join(project, 'extra.ts'), `
            await new Promise(resolve => setTimeout(resolve, 5));
            globalThis.order.push('cli');
        `);
        Deno.writeTextFileSync(join(project, 'app.ts'), `
            globalThis.order.push('entry');
            console.log('PRELOAD_GRAPH:' + JSON.stringify({
                order: globalThis.order,
                main: import.meta.main && globalThis.preloadMain === Bun.main,
                url: Bun.main === import.meta.url || Bun.pathToFileURL(Bun.main).href === import.meta.url,
            }));
        `);
        const expected = { order: ['configured', 'dependency', 'cli', 'entry'], main: true, url: true };
        const entry = join(project, 'app.ts');
        const flags = [...offline, '--lock-dir=' + project, '-r', './extra.ts'];
        const cached = await runCno(['cache', '--bun', ...flags, entry], project, cache);
        strictEqual(cached.code, 0, outputOf(cached));
        const frozen = await runCno(['bun', 'run', ...flags, '--frozen', entry], project, cache);
        strictEqual(frozen.code, 0, outputOf(frozen));
        deepStrictEqual(jsonLine(frozen, 'PRELOAD_GRAPH:'), expected);
        const pack = join(project, 'app.jspack');
        const packed = await runCno(['pack', '--bun', ...flags, '--out=' + pack, entry], project, cache);
        strictEqual(packed.code, 0, outputOf(packed));
        ok(Deno.statSync(pack).isFile, outputOf(packed));
        for (const directory of [project, relocated]) {
            if (directory === relocated) {
                Deno.copyFileSync(pack, join(relocated, 'app.jspack'));
                Deno.removeSync(project, { recursive: true });
            }
            Deno.writeTextFileSync(join(directory, 'external.ts'), `
                await Promise.resolve();
                globalThis.order ??= [];
                globalThis.order.push('external');
            `);
            for (const command of [['run'], ['run', '--preload=./external.ts'], ['bun', 'run', '-r', './external.ts']]) {
                const result = await runCno([...command, ...offline, '--no-lock', './app.jspack'], directory, cache);
                strictEqual(result.code, 0, outputOf(result));
                const order = command.length === 1 ? expected.order : ['external', ...expected.order];
                deepStrictEqual(jsonLine(result, 'PRELOAD_GRAPH:'), { ...expected, order });
            }
        }
    });
});
