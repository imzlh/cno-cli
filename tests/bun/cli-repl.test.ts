import { deepStrictEqual, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { commandEnv, jsonLine, outputOf, prepareCache } from '../_helpers/bun-cli.ts';
import { runCnoWithInput } from '../_helpers/cli-stage-run.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun repl: transform each input with the project config and preserve session state', timeout: 110000 }, async () => {
    await withTempDir('bun-cli-repl', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const env = commandEnv(cache, {
            HOME: root, USERPROFILE: root, BUN_ENV: 'development', REPL_PS1: '', REPL_PS2: '',
        });
        const evaluate = async (args: string[], input: string[]) => {
            const result = await runCnoWithInput(
                [...args, '--cached-only', '--no-lock'], [...input, '.q', ''].join('\n'), root, env, 35000,
            );
            strictEqual(result.code, 0, outputOf(result));
            return jsonLine(result, 'REPL:');
        };
        Deno.writeTextFileSync(join(root, '.env'), 'CNO_BUN_REPL_ENV=loaded\n');
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), [
            'preload = ["./setup.ts"]',
            'jsxImportSource = "widget"',
            '[define]',
            'BUILD_ID = "12"',
        ].join('\n'));
        Deno.writeTextFileSync(join(root, 'setup.ts'), [
            'globalThis.events = [Bun.env.CNO_BUN_REPL_ENV, BUILD_ID];',
            'globalThis.create = (...args) => args;',
        ].join('\n'));
        Deno.writeTextFileSync(join(root, 'extra.ts'), 'globalThis.events.push("cli");');
        const widget = join(root, 'node_modules', 'widget');
        Deno.mkdirSync(widget, { recursive: true });
        Deno.writeTextFileSync(join(widget, 'package.json'), JSON.stringify({
            name: 'widget', version: '1.0.0', exports: { './jsx-dev-runtime': './dev.js' },
        }));
        Deno.writeTextFileSync(join(widget, 'dev.js'), [
            'export const Fragment = "group";',
            'export const jsxDEV = (tag, props) => [tag, props];',
        ].join('\n'));

        const automatic = await evaluate(['bun', 'repl', '--no-oxc', '-d', 'BUILD_ID:42', '-r', './extra.ts'], [
            'const id: number = await Promise.resolve(BUILD_ID)',
            'const render = () => <span title="_jsxFileName" data={id} />',
            'const view = <>{render()}</>',
            'const literal = \';import {jsxDEV as _jsxDEV} from "widget/jsx-dev-runtime";\'',
            'const helpers = [typeof _jsxDEV, typeof _jsxFileName, typeof _Fragment]',
            'console.log("REPL:" + JSON.stringify({ events, view, helpers, literal }))',
        ]);
        deepStrictEqual(automatic, {
            events: ['loaded', 42, 'cli'],
            view: ['group', { children: ['span', { title: '_jsxFileName', data: 42 }] }],
            helpers: ['undefined', 'undefined', 'undefined'],
            literal: ';import {jsxDEV as _jsxDEV} from "widget/jsx-dev-runtime";',
        });
        const classic = await evaluate(['repl', '--bun', '--jsx-runtime=classic', '--jsx-factory=create'], [
            'const view = <input value={BUILD_ID} />',
            'console.log("REPL:" + JSON.stringify({ events, view }))',
        ]);
        deepStrictEqual(classic, { events: ['loaded', 12], view: ['input', { value: 12 }] });
        const plain = await evaluate(['repl'], [
            'console.log("REPL:" + JSON.stringify({ define: typeof BUILD_ID, preload: typeof events }))',
        ]);
        deepStrictEqual(plain, { define: 'undefined', preload: 'undefined' });
    });
});
