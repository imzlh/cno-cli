import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runCno } from '../_helpers/npm-cli';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'npm test helper: runCno retains output and kills a timed-out child', timeout: 15000 }, async () => {
    const marker = 'RUN_CNO_TIMEOUT_DIAGNOSTIC';
    await withTempDir('run-cno-timeout', async dir => {
        const survivor = join(dir, 'child-survived');
        let failure: unknown;
        try {
            await runCno(['eval', `console.log(${JSON.stringify(marker)}); setTimeout(() => Deno.writeTextFileSync(${JSON.stringify(survivor)}, 'alive'), 2000); setInterval(() => {}, 1000);`], { timeoutMs: 1000 });
        } catch (error) {
            failure = error;
        }
        ok(failure instanceof Error, 'the child must be terminated at the helper timeout');
        ok(failure.message.includes('timed out'), failure.message);
        ok(failure.message.includes(marker), failure.message);
        await new Promise(resolve => setTimeout(resolve, 2500));
        strictEqual(existsSync(survivor), false, 'timed-out child must not keep running after runCno returns');
    });
});

Deno.test({ name: 'prettier: formats source through parser plugins', timeout: 60000 }, async () => {
    const prettier = await import('npm:prettier');
    const formatted = await prettier.format('const x={a:1}\n', {
        parser: 'babel',
        singleQuote: true,
    });
    strictEqual(formatted, 'const x = { a: 1 };\n');
});

// `cno exec <bin> --flag` hands every token after the bin name straight to it,
// which is what npm exec / npx / deno run npm: do. A literal `--` is itself
// forwarded (not stripped), so `exec prettier -- --version` would hand prettier
// a file pattern of "--version" exactly like `npx prettier -- --version` does.
Deno.test({ name: 'prettier bin: cno exec runs CJS CLI dynamic import path', timeout: 60000 }, async () => {
    await import('npm:prettier');

    const result = await runCno(['exec', 'prettier', '--version']);
    strictEqual(result.code, 0, result.stderr);
    ok(/^3\.\d+\.\d+/.test(result.stdout.trim()), result.stdout);
});

Deno.test({ name: 'eslint: lints text through config and parser stack', timeout: 60000 }, async () => {
    const eslintMod = await import('npm:eslint');
    const eslint = new eslintMod.ESLint({
        overrideConfigFile: true,
        overrideConfig: {
            languageOptions: { ecmaVersion: 2022 },
            rules: { semi: ['error', 'always'] },
        },
    });

    const [result] = await eslint.lintText('const x = 1\n', { filePath: 'input.js' });
    strictEqual(result.messages.length, 1);
    strictEqual(result.messages[0].ruleId, 'semi');
});

Deno.test({ name: 'eslint bin: cno exec runs package binary with forwarded args', timeout: 60000 }, async () => {
    await import('npm:eslint');

    const result = await runCno(['exec', 'eslint', '--version']);
    strictEqual(result.code, 0, result.stderr);
    ok(/\bv\d+\.\d+\.\d+\b/.test(result.stdout), result.stdout);
});

Deno.test({ name: 'tsx bin: executes TypeScript through IPC preflight and exits', timeout: 60000 }, async () => {
    await import('npm:tsx');
    await withTempDir('tsx', async (dir) => {
        const script = join(dir, 'app.ts');
        await Deno.writeTextFile(script, 'console.log("tsx-run-ok", 21 * 2)\n');

        const result = await runCno(['exec', 'tsx', '--', script], { timeoutMs: 15000 });
        strictEqual(result.code, 0, result.stderr || result.stdout);
        ok(result.stdout.includes('tsx-run-ok 42'), result.stdout);
    });
});

Deno.test({ name: 'node preload flag: --require runs before the entry script', timeout: 60000 }, async () => {
    await withTempDir('preload', async (dir) => {
        const preload = join(dir, 'preload.cjs');
        const main = join(dir, 'main.js');
        await Deno.writeTextFile(preload, 'globalThis.__cnoPreloaded = "ready";\n');
        await Deno.writeTextFile(main, [
            'console.log(JSON.stringify({',
            '  preloaded: globalThis.__cnoPreloaded,',
            '  argv: process.argv,',
            '  execArgv: process.execArgv',
            '}));',
        ].join('\n'));

        const result = await runCno(['--require', preload, main, 'arg1']);
        strictEqual(result.code, 0, result.stderr);
        const payload = JSON.parse(result.stdout.trim());
        strictEqual(payload.preloaded, 'ready');
        deepStrictEqual(payload.argv.slice(1), [main, 'arg1']);
        deepStrictEqual(payload.execArgv, ['--require', preload]);
    });
});

Deno.test({ name: 'commander and yargs: parse argv arrays with typed options', timeout: 30000 }, async () => {
    const { Command } = await import('npm:commander');
    const yargsMod = await import('npm:yargs/yargs');
    const yargs = yargsMod.default ?? yargsMod;

    const program = new Command();
    program
        .exitOverride()
        .option('-n, --name <name>')
        .option('-c, --count <count>', 'count value', (value: string) => Number(value), 0)
        .parse(['node', 'probe', '--name', 'cno', '--count', '3']);

    strictEqual(program.opts().name, 'cno');
    strictEqual(program.opts().count, 3);

    const argv = yargs(['--port', '8080', '--flag'])
        .option('port', { type: 'number' })
        .boolean('flag')
        .parseSync();

    strictEqual(argv.port, 8080);
    strictEqual(argv.flag, true);
});
