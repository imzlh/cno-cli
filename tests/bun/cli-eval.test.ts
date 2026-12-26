import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { jsonLine, normalizedPath, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';

Deno.test({ name: 'bun cli: eval loads the builtin after environment setup and supports print', timeout: 110000 }, async () => {
    await withTempDir('bun-cli-eval', async (root) => {
        const cacheDir = join(root, 'cache-eval');
        prepareCache(cacheDir);
        const code = `
            import Bun, { env, sleep } from 'bun';
            const started = Date.now();
            await sleep(3);
            console.log('BUN_EVAL:' + JSON.stringify({
                global: Bun === globalThis.Bun,
                env: env.CNO_BUN_EVAL_ENV,
                main: Bun.main,
                delayed: Date.now() - started >= 1,
            }));
        `;
        const flags = ['--cached-only', '--no-http', '--no-jsr', '--no-lock', '--no-node', '--no-oxc'];
        const evaluated = await runCno([
            'eval',
            `--cache-dir=${cacheDir}`,
            ...flags,
            code,
        ], root, cacheDir, { CNO_BUN_EVAL_ENV: 'from-parent-env' });
        strictEqual(evaluated.code, 0, outputOf(evaluated));
        const probe = jsonLine(evaluated, 'BUN_EVAL:');
        strictEqual(probe.global, true);
        strictEqual(probe.env, 'from-parent-env');
        ok(normalizedPath(probe.main).includes('<eval>'), String(probe.main));
        strictEqual(probe.delayed, true);

        const printCache = join(root, 'cache-print');
        prepareCache(printCache);
        const printed = await runCno([
            'eval',
            `--cache-dir=${printCache}`,
            ...flags,
            '-p',
            '!Object.hasOwn(await import("bun"), "default")',
        ], root, printCache);
        strictEqual(printed.code, 0, outputOf(printed));
        strictEqual(printed.stdout.trim(), 'true');
    });
});

Deno.test({ name: 'bun cli: print captures the completion of a single module evaluation', timeout: 90000 }, async () => {
    await withTempDir('bun-cli-print', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const flags = ['--cached-only', '--no-http', '--no-jsr', '--no-lock', '--no-oxc'];
        const print = async (code: string, expected: string, options: string[] = []) => {
            const result = await runCno(['bun', ...flags, ...options, '-p', code], root, cache);
            strictEqual(result.code, 0, outputOf(result));
            strictEqual(result.stdout.trim().replaceAll('\r\n', '\n'), expected, code);
        };
        await print('let value: number = 42; value; // trailing comment', '42');
        await print('const value = 42; let { field = value } = {}; function nested() { 99; }', 'undefined');
        await print(
            'const value = 42; value; function nested(arg = value + value) { while (true) { arg; break; } } const unused = nested();',
            '42',
        );
        await print('const value = 20; if (value) { value * 2 + 2; } else 0;', '42');
        await print('42; if (false) 7;', 'undefined');
        await print('42; while (false) 7;', 'undefined');
        await print('42; for (const item of []) item;', 'undefined');
        await print('let count = 0; again: while (count < 2) { ++count; count * 21; continue again; }', '42');
        await print('const key = 1; switch (key) { case key: for (const value of [40, 42]) value; break; }', '42');
        await print('42; try {} finally { 99; }', 'undefined');
        await print('42; try { 7; throw 1; } catch {} finally { 99; }', 'undefined');
        await print('const base = 21; try { throw {}; } catch ({ value = base + base }) { value; } finally { 99; }', '42');
        await print('while (true) { try { 42; break; } finally { 7; } }', '42');
        await print('outer: while (true) { try { 7; } finally { try { 42; break outer; } finally { 0; } } }', '42');
        await print('for (let count = 0; count < 2; count++) { try { 3; } finally { count + 41; continue; } }', '42');
        await print('export default 42;', '42');
        await print('42; export default (7 as number);', '42');
        await print('7; export default await Promise.resolve(42);', '42');
        await print('const obj = { value: 21 }; export = obj.value + obj.value;', '42');
        await print('let count = 0; export = ++count; count + 41;', '42');
        await print('const value = 21; enum Values { Sum = value + value } Values.Sum;', '42');
        await print('const __bunEvalResult = 40; Promise.resolve(__bunEvalResult + 2);;', '42');
        await print('const create = (tag, props) => tag + props.id; <item id={42 as number} />;', 'item42',
            ['--jsx-runtime=classic', '--jsx-factory=create']);

        Deno.writeTextFileSync(join(root, 'pre.ts'), `
            console.log('preload');
            globalThis.preloadMain = Bun.main;
        `);
        Deno.writeTextFileSync(join(root, 'dep.ts'), 'console.log("import"); export const value = 40;');
        await print(`
            import { value } from './dep.ts';
            import { sleep } from 'bun';
            await sleep(1);
            console.log('entry');
            const main = import.meta.main && Bun.main === globalThis.preloadMain && Bun.main.endsWith('[eval]');
            main ? value + 2 : 0;
        `, 'preload\nimport\nentry\n42', ['-r', './pre.ts']);
    });
});
