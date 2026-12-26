import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';

const offline = ['--cached-only', '--no-http', '--no-jsr'];

function writeRuntime(root: string, name: string): void {
    const directory = join(root, 'node_modules', name);
    Deno.mkdirSync(directory, { recursive: true });
    Deno.writeTextFileSync(join(directory, 'package.json'), JSON.stringify({
        name, version: '1.0.0', type: 'module',
        exports: { './jsx-runtime': './jsx-runtime.js', './jsx-dev-runtime': './jsx-dev-runtime.js' },
    }));
    Deno.writeTextFileSync(join(directory, 'jsx-runtime.js'), `
        export const Fragment = '${name}:fragment';
        export const jsx = (tag, props) => ['${name}:production', tag, props];
        export const jsxs = jsx;
    `);
    Deno.writeTextFileSync(join(directory, 'jsx-dev-runtime.js'), `
        export const Fragment = '${name}:fragment';
        export const jsxDEV = (tag, props) => ['${name}:development', tag, props];
    `);
}

Deno.test({ name: 'bun cli: JSX runtime, source and factory overrides survive a shared cache', timeout: 45000 }, async () => {
    await withTempDir('bun-jsx-cli', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        writeRuntime(root, 'react');
        writeRuntime(root, 'widget');
        Deno.writeTextFileSync(join(root, 'main.tsx'), `
            const ui = {
                create: (tag: string, props: unknown, ...children: unknown[]) => [tag, props, ...children],
                Group: 'classic-fragment',
            };
            const view = <><div data="ok" /></>;
            console.log('JSX:' + JSON.stringify({ view }));
        `);
        const render = async (flags: string[], mode = 'development') => {
            const result = await runCno(['bun', 'run', ...offline, '--no-lock', ...flags, './main.tsx'], root, cache, {
                BUN_ENV: mode, NODE_ENV: mode === 'production' ? 'development' : 'production',
            });
            strictEqual(result.code, 0, outputOf(result));
            return jsonLine(result, 'JSX:').view;
        };
        const automatic = (runtime: string, name = 'react') => [
            name + ':' + runtime, name + ':fragment', { children: [name + ':' + runtime, 'div', { data: 'ok' }] },
        ];
        const classic = ['classic-fragment', null, ['div', { data: 'ok' }]];

        deepStrictEqual(await render([]), automatic('development'));
        deepStrictEqual(await render([], 'production'), automatic('production'));
        deepStrictEqual(await render(['--no-oxc'], 'production'), automatic('production'));
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), 'jsx = "react-jsx"\njsxImportSource = "widget"\n');
        deepStrictEqual(await render([]), automatic('production', 'widget'));
        deepStrictEqual(await render(['--jsx-import-source=react']), automatic('production'));
        const inline = await runCno(['bun', ...offline, '--no-lock', '-p', 'JSON.stringify(<input value={42 as number} />)'], root, cache);
        strictEqual(inline.code, 0, outputOf(inline));
        deepStrictEqual(JSON.parse(inline.stdout.trim()), ['widget:production', 'input', { value: 42 }]);
        deepStrictEqual(await render(['--jsx-runtime=classic', '--jsx-factory', 'ui.create', '--jsx-fragment=ui.Group']), classic);
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), 'jsx = "react"\njsxFactory = "ui.create"\njsxFragment = "ui.Group"\n');
        deepStrictEqual(await render([]), classic);
        deepStrictEqual(await render(['--jsx-runtime=automatic']), automatic('production'));

        Deno.writeTextFileSync(join(root, 'worker-view.js'), `
            const ui = { create: (tag, props) => [tag, props] };
            export const view = <div data="ok" />;
        `);
        Deno.writeTextFileSync(join(root, 'worker.tsx'), `
            import { parentPort } from 'node:worker_threads';
            import { view } from './worker-view.js';
            const ui = { create: (tag, props, ...children) => [tag, props, ...children], Group: 'classic-fragment' };
            parentPort.postMessage(<>{view}</>);
        `);
        Deno.writeTextFileSync(join(root, 'parent.ts'), `
            import { Worker } from 'node:worker_threads';
            const worker = new Worker(new URL('./worker.tsx', import.meta.url));
            const timer = setTimeout(() => { worker.terminate(); process.exitCode = 1; }, 4000);
            worker.once('error', error => { console.error(error); process.exitCode = 1; });
            worker.once('message', view => console.log('WORKER:' + JSON.stringify({ view })));
            worker.once('exit', code => { clearTimeout(timer); if (code) process.exitCode = code; });
        `);
        const worker = await runCno(['bun', ...offline, '--no-lock', './parent.ts'], root, cache);
        strictEqual(worker.code, 0, outputOf(worker));
        deepStrictEqual(jsonLine(worker, 'WORKER:').view, classic);

        Deno.writeTextFileSync(join(root, 'tsconfig.json'), JSON.stringify({
            compilerOptions: { jsx: 'react-jsxdev', jsxImportSource: 'widget' },
        }));
        deepStrictEqual(await render(['--jsx-runtime=classic']), automatic('development', 'widget'));
        deepStrictEqual(await render(['--jsx-import-source=react'], 'production'), automatic('production', 'widget'));
        Deno.writeTextFileSync(join(root, 'custom.json'), '{"compilerOptions":{"jsx":"react"}}');
        deepStrictEqual(await render(['--tsconfig-override=custom.json']), classic);

        const invalid = await runCno(['bun', '--jsx-runtime=unknown', './main.tsx'], root, cache);
        ok(invalid.code !== 0 && invalid.stderr.includes('jsx-runtime'), outputOf(invalid));
    });
});

Deno.test({ name: 'bun cli: freeze and relocate JSX graphs with generated and explicit imports', timeout: 45000 }, async () => {
    await withTempDir('bun-jsx-graph', async root => {
        const project = join(root, 'project');
        const cache = join(root, 'cache');
        const pack = join(root, 'graph.jspack');
        prepareCache(cache);
        writeRuntime(project, 'widget');
        Deno.writeTextFileSync(join(project, 'bunfig.toml'), 'jsx = "react-jsx"\njsxImportSource = "widget"\n');
        Deno.writeTextFileSync(join(project, 'value.ts'), 'export const value: number = 42;');
        Deno.writeTextFileSync(join(project, 'view.js'), `
            import { value } from './value.ts';
            export const child = <section value={value} />;
        `);
        Deno.writeTextFileSync(join(project, 'main.tsx'), `
            import { child } from './view.js';
            const view = <main>{child}</main>;
            console.log('JSX:' + JSON.stringify({ view }));
        `);
        const flags = [...offline, '--no-oxc', '--lock-dir=' + project];
        const cached = await runCno(['cache', '--bun', ...flags, './main'], project, cache);
        strictEqual(cached.code, 0, outputOf(cached));
        const frozen = await runCno(['bun', 'run', ...flags, '--frozen', './main.tsx'], project, cache);
        strictEqual(frozen.code, 0, outputOf(frozen));
        const expected = { view: ['widget:production', 'main', { children: ['widget:production', 'section', { value: 42 }] }] };
        deepStrictEqual(jsonLine(frozen, 'JSX:'), expected);

        const packed = await runCno(['pack', '--bun', ...flags, '--out=' + pack, './main'], project, cache);
        strictEqual(packed.code, 0, outputOf(packed));
        Deno.removeSync(project, { recursive: true });
        const result = await runCno(['bun', 'run', ...offline, '--no-lock', pack], root, cache, { BUN_ENV: 'development' });
        strictEqual(result.code, 0, outputOf(result));
        deepStrictEqual(jsonLine(result, 'JSX:'), expected);
    });
});

Deno.test({ name: 'bun cli: only plain .js defaults to JSX and an explicit loader can override it', timeout: 45000 }, async () => {
    await withTempDir('bun-js-loader', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), 'jsx = "react"\njsxFactory = "create"\n');
        Deno.writeTextFileSync(join(root, 'plain.js'), 'export const label = "ready";');
        for (const extension of ['js', 'mjs', 'cjs']) {
            Deno.writeTextFileSync(join(root, 'view.' + extension), `
                import { label } from './plain.js';
                const create = (tag, props) => [tag, props];
                console.log('VIEW:' + JSON.stringify({ view: <button title={label} /> }));
            `);
        }
        const flags = [...offline, '--no-lock'];
        const rendered = await runCno(['bun', ...flags, './view.js'], root, cache);
        strictEqual(rendered.code, 0, outputOf(rendered));
        deepStrictEqual(jsonLine(rendered, 'VIEW:'), { view: ['button', { title: 'ready' }] });
        for (const args of [
            ['run', ...flags, './view.js'], ['bun', ...flags, '--loader=.js:js', './view.js'],
            ['bun', ...flags, './view.mjs'], ['bun', ...flags, './view.cjs'],
        ]) {
            const rejected = await runCno(args, root, cache);
            ok(rejected.code !== 0 && rejected.stderr.includes('view.'), outputOf(rejected));
        }
    });
});
