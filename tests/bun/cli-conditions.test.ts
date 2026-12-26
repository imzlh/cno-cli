import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun cli: import, require and #imports keep mode-specific conditions across locks and packs', timeout: 60000 }, async () => {
    await withTempDir('bun-conditions', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const dependency = join(project, 'node_modules', 'condition-fixture');
        const pack = join(root, 'graph.jspack');
        const offline = ['--cached-only', '--no-jsr', '--no-http'];
        const options = [...offline, '--lock-dir=' + project];
        prepareCache(cache);
        Deno.mkdirSync(dependency, { recursive: true });
        const targets = { 'module-sync': './sync.js', bun: './bun.js', default: './fallback.js' };
        Deno.writeTextFileSync(join(project, 'package.json'), JSON.stringify({ imports: { '#runtime': targets } }));
        Deno.writeTextFileSync(join(dependency, 'package.json'), JSON.stringify({
            name: 'condition-fixture', version: '1.0.0',
            exports: {
                '.': targets,
                './mode': {
                    custom: './custom.js',
                    bun: { import: './import.js', require: './require.js' },
                    default: './fallback.js',
                },
            },
        }));
        for (const name of ['sync', 'bun', 'fallback', 'custom', 'import', 'require']) {
            const source = 'export default ' + JSON.stringify(name) + ';';
            Deno.writeTextFileSync(join(dependency, name + '.js'), source);
            if (name !== 'import' && name !== 'require' && name !== 'custom') {
                Deno.writeTextFileSync(join(project, name + '.js'), source);
            }
        }
        const entry = './main.ts';
        Deno.writeTextFileSync(join(project, entry), `
            import main from 'condition-fixture';
            import mode from 'condition-fixture/mode';
            import runtime from '#runtime';
            console.log('CONDITIONS:' + JSON.stringify({
                main, runtime, mode,
                dynamic: (await import('condition-fixture')).default,
                required: require('condition-fixture').default,
                requiredMode: require('condition-fixture/mode').default,
            }));
        `);
        const check = async (args: string[], target: string, mode: string, requiredMode: string, cwd = project) => {
            const result = await runCno(args, cwd, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'CONDITIONS:'), {
                main: target, runtime: target, mode, dynamic: target, required: target, requiredMode,
            });
        };
        await check(['run', ...options, entry], 'sync', 'fallback', 'fallback');
        await check(['--conditions=bun', 'run', ...options, entry], 'sync', 'import', 'require');
        await check(['bun', '--conditions=module-sync', ...options, entry], 'sync', 'import', 'require');
        await check(['run', '--bun', '--conditions=custom', ...options, entry], 'bun', 'custom', 'custom');

        const cached = await runCno(['cache', '--bun', ...options, entry], project, cache);
        strictEqual(cached.code, 0, outputOf(cached));
        await check(['bun', 'run', ...options, '--frozen', entry], 'bun', 'import', 'require');
        const mismatch = await runCno(['--conditions=bun', 'run', ...options, '--frozen', entry], project, cache);
        ok(mismatch.code !== 0 && /frozen/i.test(mismatch.stderr), outputOf(mismatch));

        const packed = await runCno(['pack', '--bun', ...options, '--out=' + pack, entry], project, cache);
        strictEqual(packed.code, 0, outputOf(packed));
        const custom = join(root, 'custom.jspack');
        const configured = await runCno([
            'pack', '--bun', '--conditions=module-sync', '--conditions=custom', '--install=disable',
            ...options, '--out=' + custom, entry,
        ], project, cache);
        strictEqual(configured.code, 0, outputOf(configured));
        const explicitImport = join(root, 'import.jspack');
        const imported = await runCno(['pack', '--bun', '--conditions=import', ...options, '--out=' + explicitImport, entry], project, cache);
        strictEqual(imported.code, 0, outputOf(imported));
        Deno.removeSync(project, { recursive: true });
        await check(['bun', 'run', ...offline, pack], 'bun', 'import', 'require', root);
        await check(['run', ...offline, pack], 'bun', 'import', 'require', root);
        await check(['run', ...offline, custom], 'sync', 'custom', 'custom', root);
        await check(['bun', 'run', '--install=force', ...offline, custom], 'sync', 'custom', 'custom', root);
        await check(['run', ...offline, explicitImport], 'bun', 'import', 'import', root);
        const wrong = await runCno(['--conditions=other', 'run', ...offline, custom], root, cache);
        ok(wrong.code !== 0 && outputOf(wrong).includes('no matching typed edge'), outputOf(wrong));
    });
});

Deno.test({ name: 'bun cli: file, alias and package lookup preserve operation order in caches and packs', timeout: 60000 }, async () => {
    await withTempDir('bun-file-lookup', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        const modules = join(project, 'node_modules');
        const pack = join(root, 'graph.jspack');
        const flags = ['--cached-only', '--no-jsr', '--no-http', '--lock-dir=' + project];
        prepareCache(cache);
        Deno.mkdirSync(join(project, 'folder'), { recursive: true });
        Deno.writeTextFileSync(join(project, 'tsconfig.json'), JSON.stringify({
            compilerOptions: { jsx: 'react', jsxFactory: 'render', paths: { alias: ['./pick'] } },
        }));
        Deno.writeTextFileSync(join(project, 'package.json'), JSON.stringify({ imports: { '#source': './mapped.mjs' } }));
        for (const file of ['pick.ts', 'pick.jsx', 'mapped.mts', 'folder.js', 'folder/index.ts', 'folder/.ts']) {
            Deno.writeTextFileSync(join(project, file), 'export default ' + JSON.stringify(file));
        }
        const manifest = { main: './main.js', module: './other.js' };
        const files = {
            'main.ts': `
                import picked from "./pick";
                import * as named from "./named.cts";
                export default [picked, require("./pick").default, require("./named.cts") === named, require("./result.cjs").value];
            `,
            'named.cts': 'export const value = 42;',
            'result.cjs': 'module.exports = { value: 42 };',
            'other.js': 'export default "module";',
            'pick.ts': 'export default "ts";',
            'pick.mjs': 'export default "mjs";',
            'pick.cjs': 'export default "cjs";',
        };
        const store = await writeCachedNpmPackage(cache, 'stored-pick', '1.0.0', manifest, files);
        const local = join(modules, 'local-pick');
        Deno.mkdirSync(local, { recursive: true });
        Deno.writeTextFileSync(join(local, 'package.json'), JSON.stringify({ name: 'local-pick', version: '1.0.0', ...manifest }));
        for (const [name, content] of Object.entries(files)) Deno.writeTextFileSync(join(local, name), content);
        const mapped = join(modules, 'mapped-pick');
        Deno.mkdirSync(mapped);
        Deno.writeTextFileSync(join(mapped, 'package.json'), JSON.stringify({
            name: 'mapped-pick', version: '1.0.0', exports: { '.': './source.js', './exact': './source' },
        }));
        Deno.writeTextFileSync(join(mapped, 'source.ts'), 'export default "source.ts";');
        Deno.writeTextFileSync(join(project, 'view'), `
            const render = (tag: string) => tag;
            export default <answer />;
        `);
        Deno.writeTextFileSync(join(project, 'entry'), `
            import alias from 'alias';
            import local from 'local-pick';
            import stored from 'npm:stored-pick@1.0.0';
            import subpath from 'local-pick/pick';
            import mapped from 'mapped-pick';
            import source from '#source';
            import file from './folder';
            import index from './folder/';
            import view from './view';
            const pair: string[] = [alias, require('alias').default];
            console.log('LOOKUP:' + JSON.stringify({
                pair, local, stored, mapped, source, file, index, view,
                dynamic: (await import('./pick')).default,
                subpath: [subpath, require('local-pick/pick').default],
            }));
        `);
        const check = async (args: string[], cwd = project) => {
            const result = await runCno(args, cwd, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'LOOKUP:'), {
                pair: ['pick.jsx', 'pick.ts'], local: ['mjs', 'cjs', true, 42], stored: ['mjs', 'cjs', true, 42],
                mapped: 'source.ts', source: 'mapped.mts', file: 'folder.js', index: 'folder/index.ts',
                view: 'answer', dynamic: 'pick.jsx', subpath: ['mjs', 'cjs'],
            });
        };
        await check(['bun', ...flags, './entry']);
        const exact = await runCno(['bun', ...flags, '-e', 'import "mapped-pick/exact";'], project, cache);
        ok(exact.code !== 0 && outputOf(exact).includes('source'), outputOf(exact));
        const ordinary = await runCno(['--conditions=bun', 'eval', ...flags, 'import "local-pick/pick";'], project, cache);
        ok(ordinary.code !== 0 && outputOf(ordinary).includes('local-pick'), outputOf(ordinary));

        const cacheResult = await runCno(['cache', '--bun', ...flags, './entry'], project, cache);
        strictEqual(cacheResult.code, 0, outputOf(cacheResult));
        await check(['run', '--bun', ...flags, '--frozen', './entry']);
        const packed = await runCno(['pack', '--bun', ...flags, '--out=' + pack, './entry'], project, cache);
        strictEqual(packed.code, 0, outputOf(packed));
        Deno.removeSync(project, { recursive: true });
        Deno.removeSync(store, { recursive: true });
        await check(['run', '--cached-only', '--no-lock', pack], root);
    });
});
