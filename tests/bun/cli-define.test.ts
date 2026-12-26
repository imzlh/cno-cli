import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun define: scoped constants, nested properties and CLI overrides are local to the loader', timeout: 45000 }, async () => {
    await withTempDir('bun-define', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        await Deno.writeTextFile(join(root, 'bunfig.toml'), [
            '[define]',
            'FEATURE = "true"',
            'BUILD_ID = "12"',
            'TOML_ONLY = "true"',
            'ABSENT = "undefined"',
            '"process.env.MODE" = "\'configured\'"',
            '"import.meta.env.MODE" = "\'meta\'"',
            '"SETTINGS.value" = "88"',
        ].join('\n'));
        await Deno.writeTextFile(join(root, 'dep.ts'), 'export const FEATURE = false; export const id = BUILD_ID;');
        await Deno.writeTextFile(join(root, 'scoped.js'), 'import { FEATURE } from "./dep.ts"; export default FEATURE;');
        await Deno.writeTextFile(join(root, 'main.ts'), [
            'import { id } from "./dep.ts";',
            'import scoped from "./scoped.js";',
            'declare const BUILD_ID: number;',
            'const local = (process: { env: { MODE: number } }) => process.env.MODE;',
            'const nested = ({ FEATURE }) => FEATURE;',
            'process.env.MODE = "real";',
            'console.log("DEFINED:" + JSON.stringify({',
            '    FEATURE, id, scoped, local: local({ env: { MODE: 7 } }), nested: nested({ FEATURE: 4 }),',
            '    modes: [process.env.MODE, process["env"]["MODE"], import.meta.env.MODE, Bun.env.MODE],',
            '    literals: ["FEATURE", /FEATURE/.source, { FEATURE: 3 }.FEATURE, `FEATURE: ${FEATURE}`],',
            '    missing: ABSENT === undefined, global: Object.hasOwn(globalThis, "BUILD_ID"), tomlOnly: typeof TOML_ONLY,',
            '    data: [SETTINGS.value, SETTINGS.list, SETTINGS.__proto__.safe], args: Deno.args,',
            '}));',
        ].join('\n'));
        for (const backend of [[], ['--no-oxc']]) {
            const result = await runCno([
                'bun', '-d', 'BUILD_ID:22', 'run', ...backend, '--define=BUILD_ID:23',
                '-d', 'FEATURE:true', '-d', 'ABSENT:undefined', '-d', 'import.meta.env.MODE:"meta"', '-d', 'SETTINGS.value:88',
                '--define', 'process.env.MODE:"from:cli"', '-d', 'SETTINGS:{"value":11,"list":[2,3],"__proto__":{"safe":1}}',
                './main.ts', '--define=BUILD_ID:77',
            ], root, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'DEFINED:'), {
                FEATURE: true, id: 23, scoped: false, local: 7, nested: 4,
                modes: ['from:cli', 'from:cli', 'meta', 'real'],
                literals: ['FEATURE', 'FEATURE', 3, 'FEATURE: true'], missing: true, global: false,
                data: [88, [2, 3], 1], args: ['--define=BUILD_ID:77'], tomlOnly: 'undefined',
            });
        }
        const printed = await runCno(['bun', '-p', 'BUILD_ID + ":" + process.env.MODE'], root, cache);
        strictEqual(printed.code, 0, outputOf(printed));
        strictEqual(printed.stdout.trim(), '12:configured');
    });
});

Deno.test({ name: 'bun define: invalid keys and expressions fail before executing code; source locations survive substitution', timeout: 30000 }, async () => {
    await withTempDir('bun-define-errors', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        for (const invalid of ['NOT-VALID:1', 'NAME:42;console.log("injected")', 'BROKEN:{']) {
            const rejected = await runCno(['bun', '--define', invalid, '-e', 'console.log("entered")'], root, cache);
            ok(rejected.code !== 0 && /define/i.test(rejected.stderr), outputOf(rejected));
            strictEqual(rejected.stdout, '', outputOf(rejected));
        }
        await Deno.writeTextFile(join(root, 'diagnostic.ts'), [
            'type Removed = string;',
            'const value: Removed = FEATURE;',
            'if (FEATURE) throw new Error(value);',
        ].join('\n'));
        const result = await runCno(['bun', 'run', '--no-oxc', '-d', 'FEATURE:"mapped define error"', './diagnostic.ts'], root, cache);
        ok(result.code !== 0, outputOf(result));
        ok(result.stderr.includes('mapped define error') && /diagnostic\.ts:3[:)]/.test(result.stderr), outputOf(result));
    });
});
