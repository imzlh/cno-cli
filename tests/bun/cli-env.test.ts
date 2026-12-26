import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { commandEnv, jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun cli: dotenv layers use the effective cwd, host values and per-file expansion', timeout: 60000 }, async () => {
    await withTempDir('bun-cli-env', async root => {
        const cacheDir = join(root, 'cache');
        prepareCache(cacheDir);
        const project = join(root, 'project');
        await Deno.mkdir(project);
        await Deno.writeTextFile(join(root, '.env'), 'CNO_BE_DIRECTORY=wrong');
        await Deno.writeTextFile(join(project, '.env'), [
            'CNO_BE_DIRECTORY=project',
            'CNO_BE_VALUE=base',
            'CNO_BE_PARENT=file',
            'CNO_BE_EMPTY=file',
            'CNO_BE_REF=$CNO_BE_PARENT:${CNO_BE_VALUE}:$CNO_BE_MODE:$CNO_BE_LOCAL:${CNO_BE_EMPTY:-fallback}',
            'CNO_BE_FORWARD=$CNO_BE_NEXT',
            'CNO_BE_NEXT=<$CNO_BE_VALUE>',
            'export CNO_BE_QUOTED="line 1\\nline 2 # \\$CNO_BE_VALUE $CNO_BE_NEXT"',
            "CNO_BE_SINGLE='$CNO_BE_LOCAL'",
            'CNO_BE_TICK=`$CNO_BE_MODE`',
            'CNO_BE_BAD="unterminated',
            'CNO_BE_LAST=${CNO_BE_MISSING:-${CNO_BE_PARENT}-ok} # trailing',
        ].join('\r\n'));
        await Deno.writeTextFile(join(project, '.env.production'), 'CNO_BE_MODE=production\nCNO_BE_VALUE=production');
        await Deno.writeTextFile(join(project, '.env.local'), 'CNO_BE_LOCAL=local\nCNO_BE_VALUE=local');
        await Deno.writeTextFile(join(project, '.env.production.local'), 'CNO_BE_VALUE=top\nCNO_BE_EARLY=<$CNO_BE_DIRECTORY>');
        const code = `
            const values = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => name.startsWith('CNO_BE_')));
            console.log('BUN_ENV:' + JSON.stringify(values));
        `;
        await Deno.writeTextFile(join(project, 'entry.ts'), code);
        const env = { NODE_ENV: 'test', BUN_ENV: 'production', CNO_BE_PARENT: 'host', CNO_BE_EMPTY: '' };
        const result = await runCno(['bun', 'run', '--cwd', project, 'entry.ts'], root, cacheDir, env);
        strictEqual(result.code, 0, outputOf(result));
        deepStrictEqual(jsonLine(result, 'BUN_ENV:'), {
            CNO_BE_PARENT: 'host', CNO_BE_EMPTY: '', CNO_BE_DIRECTORY: 'project', CNO_BE_VALUE: 'top',
            CNO_BE_MODE: 'production', CNO_BE_LOCAL: 'local', CNO_BE_EARLY: '<>', CNO_BE_REF: 'host:top:production:local:',
            CNO_BE_FORWARD: '<$CNO_BE_VALUE>', CNO_BE_NEXT: '<top>', CNO_BE_QUOTED: 'line 1\nline 2 # $CNO_BE_VALUE <top>',
            CNO_BE_SINGLE: 'local', CNO_BE_TICK: 'production', CNO_BE_BAD: '"unterminated', CNO_BE_LAST: 'host-ok',
        });
        for (const args of [['bun', '--no-env-file', 'eval'], ['eval']]) {
            const disabled = await runCno([...args, code], project, cacheDir, env);
            strictEqual(disabled.code, 0, outputOf(disabled));
            deepStrictEqual(jsonLine(disabled, 'BUN_ENV:'), { CNO_BE_PARENT: 'host', CNO_BE_EMPTY: '' });
        }
        await Deno.writeTextFile(join(project, 'bunfig.toml'), 'env = false');
        const configured = await runCno(['bun', 'eval', code], project, cacheDir, env);
        strictEqual(configured.code, 0, outputOf(configured));
        deepStrictEqual(jsonLine(configured, 'BUN_ENV:'), { CNO_BE_PARENT: 'host', CNO_BE_EMPTY: '' });
        await Deno.writeTextFile(join(project, 'first.env'), 'CNO_BE_SHARED=first\nCNO_BE_COPY=$CNO_BE_SHARED');
        const last = join(project, 'last.env');
        await Deno.writeTextFile(last, 'CNO_BE_SHARED=second\nCNO_BE_SHARED=last\nCNO_BE_PARENT=ignored');
        const explicit = await runCno([
            'bun', '--no-env-file', '--env-file=first.env', 'eval', '--env-file', last, code,
        ], project, cacheDir, env);
        strictEqual(explicit.code, 0, outputOf(explicit));
        deepStrictEqual(jsonLine(explicit, 'BUN_ENV:'), {
            CNO_BE_PARENT: 'host', CNO_BE_EMPTY: '', CNO_BE_SHARED: 'last', CNO_BE_COPY: 'last',
        });
    });
});

Deno.test({ name: 'bun cli: startup options precede explicit flags without replacing the entry or leaking into cno', timeout: 60000 }, async () => {
    await withTempDir('bun-startup-options', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        prepareCache(cache);
        Deno.mkdirSync(project);
        Deno.writeTextFileSync(join(project, 'custom.toml'), 'preload = "./config.ts"');
        Deno.writeTextFileSync(join(project, '.env'), 'CNO_BUN_LAYER=automatic');
        Deno.writeTextFileSync(join(project, 'defaults.env'), 'CNO_BUN_LAYER=default');
        Deno.writeTextFileSync(join(project, 'explicit.env'), 'CNO_BUN_LAYER=explicit');
        for (const name of ['config', 'env setup', 'cli', 'node']) {
            Deno.writeTextFileSync(join(project, name + '.ts'), '(globalThis.order ??= []).push(' + JSON.stringify(name) + ')');
        }
        Deno.writeTextFileSync(join(project, 'entry.ts'), `
            console.log('STARTUP:' + JSON.stringify({
                order: globalThis.order, args: Deno.args, mode: Deno.env.get('CNO_BUN_LAYER'),
                feature: typeof FEATURE === 'undefined' ? null : FEATURE,
            }));
        `);
        const env = {
            BUN_OPTIONS: '--cwd=project --config=custom.toml --env-file=defaults.env -r "./env setup.ts" --define=FEATURE:1',
            NODE_OPTIONS: '--require=./node.ts',
        };
        const args = ['--env-file=ignored.env', '--preload=./invalid.ts', '--define=FEATURE:3'];
        const result = await runCno([
            'bun', 'run', '--env-file=explicit.env', '-r', './cli.ts', '--define=FEATURE:2', './entry.ts', '--', ...args,
        ], root, cache, env);
        strictEqual(result.code, 0, outputOf(result));
        deepStrictEqual(jsonLine(result, 'STARTUP:'), { order: ['config', 'env setup', 'cli'], args, mode: 'explicit', feature: 2 });
        const ordinary = await runCno(['run', './entry.ts'], project, cache, env);
        strictEqual(ordinary.code, 0, outputOf(ordinary));
        deepStrictEqual(jsonLine(ordinary, 'STARTUP:'), { order: ['node'], args: [], feature: null });
        const nested = await runCno(['bun', 'exec', 'bun ./entry.ts'], project, cache, {
            BUN_OPTIONS: '--no-env-file --preload=./cli.ts --define=FEATURE:"child"',
        });
        strictEqual(nested.code, 0, outputOf(nested));
        deepStrictEqual(jsonLine(nested, 'STARTUP:'), { order: ['cli'], args: [], feature: 'child' });

        Deno.writeTextFileSync(join(project, '.env'), 'BUN_OPTIONS=--preload=./missing.ts\nNODE_OPTIONS=--require=./missing.ts');
        Deno.writeTextFileSync(join(project, 'options.test.ts'), `
            test('dotenv is data, not startup arguments', () => {
                if (Deno.env.get('BUN_OPTIONS') !== '--preload=./missing.ts') throw new Error('dotenv was not loaded');
            });
        `);
        const clean = commandEnv(cache);
        delete clean.BUN_OPTIONS;
        delete clean.NODE_OPTIONS;
        const child = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
            cwd: project, args: ['bun', 'test', './options.test.ts'], clearEnv: true, env: clean,
        }).output();
        strictEqual(child.code, 0, decodeUtf8(child.stdout) + decodeUtf8(child.stderr));
    });
});

Deno.test({ name: 'bun cli: test reads only test layers even with explicit NODE_ENV', timeout: 30000 }, async () => {
    await withTempDir('bun-test-env', async root => {
        const cacheDir = join(root, 'cache');
        prepareCache(cacheDir);
        await Deno.writeTextFile(join(root, '.env'), 'CNO_BE_BASE=base');
        await Deno.writeTextFile(join(root, '.env.local'), 'CNO_BE_LOCAL=ignored');
        await Deno.writeTextFile(join(root, '.env.production'), 'CNO_BE_WRONG=ignored');
        await Deno.writeTextFile(join(root, '.env.test'), 'CNO_BE_MODE=test\nCNO_BE_VALUE=default');
        await Deno.writeTextFile(join(root, '.env.test.local'), 'CNO_BE_VALUE=local');
        await Deno.writeTextFile(join(root, 'probe.test.ts'), `
            Deno.test('test environment', () => {
                const { NODE_ENV, CNO_BE_BASE, CNO_BE_MODE, CNO_BE_VALUE, CNO_BE_LOCAL, CNO_BE_WRONG } = process.env;
                if (NODE_ENV !== 'production' || CNO_BE_BASE !== 'base' || CNO_BE_MODE !== 'test' ||
                    CNO_BE_VALUE !== 'local' || CNO_BE_LOCAL !== undefined || CNO_BE_WRONG !== undefined) {
                    throw new Error(JSON.stringify({ NODE_ENV, CNO_BE_BASE, CNO_BE_MODE, CNO_BE_VALUE, CNO_BE_LOCAL, CNO_BE_WRONG }));
                }
            });
        `);
        const result = await runCno(['bun', 'test', 'probe.test.ts'], root, cacheDir, {
            NODE_ENV: 'production', BUN_ENV: 'production',
        });
        strictEqual(result.code, 0, outputOf(result));
        ok(outputOf(result).includes('probe.test.ts'), outputOf(result));
    });
});
