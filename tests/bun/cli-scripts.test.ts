import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { parseArgv } from '../../src/cli.ts';
import { TaskRunner } from '../../src/tasks/index.ts';
import { jsonLine, normalizedPath, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTaskLock } from '../_helpers/task.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun run: package-only discovery, lifecycle, cwd, argv and script/file precedence', timeout: 60000 }, async () => {
    await withTempDir('bun-run-scripts', async root => {
        const cache = join(root, 'cache');
        const nested = join(root, 'sub');
        prepareCache(cache);
        await Deno.mkdir(nested);
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({
            name: 'test-project', version: '2.0.0', scripts: {
                test: 'bun ./record.ts',
                'prebuild:dev': 'bun ./record.ts',
                'build:dev': 'bun run ./record.ts',
                'postbuild:dev': 'bun ./record.ts',
                'entry.ts': 'echo from-script',
                entry: 'echo from-script',
                'entry.js': 'echo from-script',
                'entry.json': 'echo from-script',
                '.hidden-tool': 'echo from-script',
                '..hidden-tool': 'echo from-script',
                '.hidden-script': 'echo wrong-hidden-script',
                'tool@custom': 'echo from-script',
                'tool:custom': 'echo from-script',
                '--help': 'echo from-script',
                './entry': 'echo wrong-relative-target',
                './entry.ts': 'echo wrong-relative-target',
                fail: 'exit 17',
                postfail: 'echo should-not-run',
            },
        }));
        await Deno.writeTextFile(join(root, 'deno.json'), JSON.stringify({
            tasks: { 'build:dev': 'echo from-deno', denoOnly: 'echo deno-only' },
        }));
        await Deno.writeTextFile(join(root, 'record.ts'), `
            const env = Deno.env.toObject();
            console.log('RECORD:' + JSON.stringify({
                cwd: Deno.cwd(), args: Deno.args, event: env.npm_lifecycle_event,
                name: env.npm_package_name, version: env.npm_package_version, prefix: env.npm_config_local_prefix,
            }));
        `);
        await Deno.writeTextFile(join(root, 'entry.ts'), 'console.log("from-file");');
        await Deno.writeTextFile(join(root, 'entry.json'), '{}');
        for (const name of ['.hidden-tool', '..hidden-tool', 'tool@custom', ...(Deno.build.os === 'windows' ? [] : ['tool:custom'])]) {
            await Deno.writeTextFile(join(root, name + '.js'), 'console.log("from-file");');
        }
        const args = ['hello world', '', '--cwd', 'child', '--', 'literal $HOME', 'x"y'];
        for (const name of ['run', 'test', 'exec', 'eval', 'x', 'cache', 'pack', 'install', 'repl']) {
            const parsed = parseArgv(['bun', '--cwd=sub', 'run', name, ...args]);
            strictEqual(parsed.bunCommand, 'run');
            strictEqual(parsed.rawArgs.entry, name);
            deepStrictEqual(parsed.scriptArgs, args);
        }
        const invoked = await runCno(['bun', '--cwd=sub', 'run', 'test', ...args], root, cache);
        strictEqual(invoked.code, 0, outputOf(invoked));
        const script = jsonLine(invoked, 'RECORD:');
        strictEqual(script.event, 'test');
        strictEqual(normalizedPath(script.cwd), normalizedPath(root));
        deepStrictEqual(script.args, args);
        const result = await runCno(['bun', 'run', '--cwd', 'sub', 'build:dev', ...args], root, cache);
        strictEqual(result.code, 0, outputOf(result));
        ok(result.stderr.includes('$ bun run ./record.ts'), outputOf(result));
        const records = result.stdout.split(/\r?\n/).filter(line => line.startsWith('RECORD:'))
            .map(line => JSON.parse(line.slice('RECORD:'.length)));
        deepStrictEqual(records.map(record => record.event), ['prebuild:dev', 'build:dev', 'postbuild:dev']);
        deepStrictEqual(records.map(record => record.args), [[], args, []]);
        for (const record of records) {
            strictEqual(normalizedPath(record.cwd), normalizedPath(root));
            strictEqual(normalizedPath(record.prefix), normalizedPath(nested));
            strictEqual(record.name, 'test-project');
            strictEqual(record.version, '2.0.0');
        }
        for (const [target, expected] of [
            [['bun', 'run', 'entry.ts'], 'from-script'],
            [['bun', '--', 'run', '--help'], 'from-script'],
            [['bun', 'run', 'entry'], 'from-script'],
            [['bun', 'entry'], 'from-script'],
            [['bun', 'entry.js'], 'from-script'],
            [['bun', 'entry.json'], 'from-script'],
            [['bun', 'entry.ts'], 'from-file'],
            [['bun', './entry'], 'from-file'],
            [['bun', 'run', './entry'], 'from-file'],
            [['bun', 'run', './entry.ts'], 'from-file'],
            [['bun', 'run', '.hidden-tool'], 'from-file'],
            [['bun', '.hidden-tool'], 'from-file'],
            [['bun', 'run', '..hidden-tool'], 'from-file'],
            [['bun', '..hidden-tool'], 'from-file'],
            [['bun', 'run', 'tool@custom'], 'from-script'],
            [['bun', 'run', 'tool:custom'], 'from-script'],
            [['bun', 'build:dev'], 'RECORD:'],
            [['task', 'build:dev'], 'from-deno'],
        ] as const) {
            const output = await runCno([...target], root, cache);
            strictEqual(output.code, 0, outputOf(output));
            ok(output.stdout.includes(expected), outputOf(output));
        }
        const listed = await runCno(['bun', 'run'], root, cache);
        strictEqual(listed.code, 0, outputOf(listed));
        ok(listed.stdout.includes('bun run build:dev') && !listed.stdout.includes('denoOnly'), outputOf(listed));
        const invalidPort = await runCno(['bun', 'run', '--port=65536', 'entry'], root, cache);
        ok(invalidPort.code !== 0 && invalidPort.stderr.includes('--port'), outputOf(invalidPort));
        strictEqual(invalidPort.stdout, '');
        for (const name of ['denoOnly', './missing.ts', 'build:*', '.hidden-script']) {
            const missing = await runCno(['bun', 'run', '--if-present', name], root, cache);
            strictEqual(missing.code, 0, outputOf(missing));
            strictEqual(missing.stdout, '', outputOf(missing));
        }
        for (const command of [['bun', 'run', '.hidden-script'], ['bun', '.hidden-script']]) {
            const missing = await runCno(command, root, cache);
            strictEqual(missing.code, 1, outputOf(missing));
            strictEqual(missing.stdout, '', outputOf(missing));
        }
        const failed = await runCno(['bun', 'run', '--if-present', '--silent', 'fail'], root, cache);
        strictEqual(failed.code, 17, outputOf(failed));
        ok(!outputOf(failed).includes('should-not-run') && !failed.stderr.includes('$ exit'), outputOf(failed));
        await Deno.writeTextFile(join(nested, 'package.json'), '{}');
        const miss = await runCno(['bun', 'run', 'build:dev'], nested, cache);
        strictEqual(miss.code, 1, outputOf(miss));
        ok(miss.stderr.includes('build:dev'), outputOf(miss));
    });
});

Deno.test({ name: 'bun run: bin interpreters select project configuration without forwarding parent preloads', timeout: 60000 }, async () => {
    await withTempDir('bun-bin-shebang', async root => {
        const cache = join(root, 'cache');
        const bins = join(root, 'node_modules', '.bin');
        prepareCache(cache);
        await Deno.mkdir(bins, { recursive: true });
        await Deno.writeTextFile(join(root, 'bunfig.toml'), 'preload = ["./project.ts"]');
        await Deno.writeTextFile(join(root, 'project.ts'), 'globalThis.projectPreload = true;');
        await Deno.writeTextFile(join(root, 'parent.ts'), 'throw new Error("parent preload leaked into the bin");');
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({ scripts: {
            runBun: 'local-bun', runNode: 'local-node', runShell: 'shell-direct.js',
            withBunEnv: 'BUN_CLI_BIN=assigned local-bun "$npm_lifecycle_event"',
            withNodeEnv: 'BUN_CLI_BIN=assigned local-node "$npm_lifecycle_event"',
        } }));
        await Deno.writeTextFile(join(root, 'deno.json'), JSON.stringify({ tasks: { local: 'local-bun', shell: 'shell-direct.js' } }));
        const probe = `console.log('BIN_CONFIG:' + JSON.stringify({
            configured: !!globalThis.projectPreload, args: Deno.args, cwd: Deno.cwd(),
            assigned: Deno.env.get('BUN_CLI_BIN'), path: Deno.env.get('PATH'),
        }));`;
        await Deno.writeTextFile(join(bins, 'local-bun'), '#!/usr/bin/env bun\n' + probe);
        await Deno.writeTextFile(join(bins, 'local-node'), '#!/usr/bin/env node\n' + probe);
        if (Deno.build.os !== 'windows') {
            await Deno.chmod(join(bins, 'local-bun'), 0o755);
            await Deno.chmod(join(bins, 'local-node'), 0o755);
        }
        await writeCachedNpmPackage(cache, '@fixture/bun-tool', '1.0.0', { bin: './cli.js' }, {
            'cli.js': '#!/usr/local/bin/bun\n' + probe,
        });
        const args = ['--bun', '--cwd', 'child', '', 'two words'];
        const cases: [string[], boolean][] = [
            [['bun', 'run', '-r', './parent.ts', 'local-bun'], true],
            [['bun', 'x', '--no-install', 'local-bun'], true],
            [['bunx', '--no-install', '@fixture/bun-tool@1.0.0'], true],
            [['bun', 'run', 'local-node'], false],
            [['run', '--bun', 'local-node'], false],
            [['bun', 'run', '--bun', 'local-node'], true],
            [['bunx', '--no-install', '-b', 'local-node'], true],
            [['task', '--config=deno.json', 'local'], true],
        ];
        for (const options of [[], ['--shell=bun'], ['--shell=system']]) {
            cases.push(
                [['bun', 'run', ...options, '-r', './parent.ts', 'runBun'], true],
                [['bun', 'run', ...options, 'runNode'], false],
                [['bun', 'run', ...options, '--bun', 'runNode'], true],
            );
        }
        const literalNames = ['.hidden-tool', 'tool@custom', ...(Deno.build.os === 'windows' ? [] : ['tool:custom'])];
        for (const name of literalNames) {
            const file = join(bins, name);
            await Deno.writeTextFile(file, '#!/usr/bin/env bun\n' + probe);
            if (Deno.build.os !== 'windows') await Deno.chmod(file, 0o755);
            cases.push([['bun', 'run', name], true], [['bun', name], true]);
        }
        for (const [command, expected] of cases) {
            const result = await runCno([...command, ...args], root, cache);
            const diagnostic = command.join(' ') + ': ' + outputOf(result);
            strictEqual(result.code, 0, diagnostic);
            const record = jsonLine(result, 'BIN_CONFIG:');
            strictEqual(record.configured, expected, diagnostic);
            strictEqual(normalizedPath(record.cwd), normalizedPath(root));
            deepStrictEqual(record.args, args, diagnostic);
        }
        for (const name of literalNames) {
            const rejected = await runCno(['bun', 'x', '--no-install', name], root, cache);
            strictEqual(rejected.code, 1, outputOf(rejected));
            ok(!rejected.stdout.includes('BIN_CONFIG:'), outputOf(rejected));
        }
        for (const command of [['bun', '--bun', 'node'], ['bun', 'run', 'node'], ['bunx', '--no-install', '-b', 'node']]) {
            const result = await runCno([...command, '-p', 'globalThis.projectPreload'], root, cache, { PATH: bins });
            strictEqual(result.code, 0, command.join(' ') + ': ' + outputOf(result));
            strictEqual(result.stdout.trim(), 'true', outputOf(result));
        }
        if (Deno.build.os !== 'windows') {
            const shellBody = '\nprintf "BIN_SHELL:<%s><%s><%s>\\n" "$1" "$2" "$3"\nexit 17\n';
            await Deno.writeTextFile(join(bins, 'shell-direct.js'), '#!/bin/sh' + shellBody);
            await Deno.writeTextFile(join(root, 'node_modules', 'shell-target.js'), '#!/usr/bin/env sh' + shellBody);
            await Deno.chmod(join(bins, 'shell-direct.js'), 0o755);
            await Deno.chmod(join(root, 'node_modules', 'shell-target.js'), 0o755);
            await Deno.symlink('../shell-target.js', join(bins, 'shell-linked'));
            await Deno.writeTextFile(join(bins, 'shell-wrapped'), '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/../shell-target.js" "$@"\n');
            await Deno.chmod(join(bins, 'shell-wrapped'), 0o755);
            await writeCachedNpmPackage(cache, '@fixture/shell-tool', '1.0.0', { bin: './cli.js' }, {
                'cli.js': '#!/bin/sh' + shellBody,
            });
            const shellCommands = [
                ['task', '--config=deno.json', 'shell'],
                ['bunx', '--no-install', '@fixture/shell-tool@1.0.0'],
                ['bunx', '--no-install', '--bun', '@fixture/shell-tool@1.0.0'],
                ...['shell-direct.js', 'shell-linked', 'shell-wrapped'].flatMap(name => [
                    ['bun', 'run', name], ['bun', 'run', '--bun', name],
                ]),
                ...['bun', 'system'].map(shell => ['bun', 'run', '--shell=' + shell, '--bun', 'runShell']),
            ];
            for (const command of shellCommands) {
                const result = await runCno([...command, '', 'two words', 'literal $HOME'], root, cache);
                const diagnostic = command.join(' ') + ': ' + outputOf(result);
                strictEqual(result.code, 17, diagnostic);
                strictEqual(result.stdout, 'BIN_SHELL:<><two words><literal $HOME>\n', diagnostic);
            }
            const explicit = await runCno(['bun', 'run', './node_modules/.bin/shell-direct.js'], root, cache);
            strictEqual(explicit.code, 1, outputOf(explicit));
            ok(!explicit.stdout.includes('BIN_SHELL:'), outputOf(explicit));
            for (const [script, flags] of [['withBunEnv', []], ['withNodeEnv', ['--shell=system', '--bun']]] as const) {
                const result = await runCno(['bun', 'run', ...flags, script, 'end arg'], root, cache, { PATH: '/usr/bin:/bin' });
                strictEqual(result.code, 0, outputOf(result));
                const record = jsonLine(result, 'BIN_CONFIG:');
                strictEqual(record.configured, true, outputOf(result));
                strictEqual(record.assigned, 'assigned');
                deepStrictEqual(record.args, [script, 'end arg']);
                const shim = String(record.path).split(':')[0];
                if (shim.includes('cno-bun-run-')) {
                    let removed = false;
                    try { Deno.statSync(shim); } catch (error) { removed = error instanceof Deno.errors.NotFound; }
                    ok(removed, shim);
                }
            }
            const path = join(root, 'bin path');
            await Deno.mkdir(path);
            const env = { PATH: path };
            for (const [name, runtime, literal] of [
                ['system-bun', 'bun', false], ['system-node', 'node', false],
                ['.hidden-system-tool', 'bun', true], ['system-tool@custom', 'bun', true],
                ['system-tool:custom', 'bun', true],
            ] as const) {
                const file = join(path, name);
                await Deno.writeTextFile(file, '#!/usr/bin/env ' + runtime + '\n' + probe);
                await Deno.chmod(file, 0o755);
                const flags = runtime === 'bun' ? [] : ['--bun'];
                const result = await runCno(['bun', 'run', ...flags, name, ...args], root, cache, env);
                strictEqual(result.code, 0, outputOf(result));
                const record = jsonLine(result, 'BIN_CONFIG:');
                strictEqual(record.configured, true, outputOf(result));
                deepStrictEqual(record.args, args);
                if (literal) for (const command of [['bun', name], ['bun', 'x', '--no-install', name]]) {
                    const rejected = await runCno(command, root, cache, env);
                    strictEqual(rejected.code, 1, outputOf(rejected));
                    ok(!rejected.stdout.includes('BIN_CONFIG:'), outputOf(rejected));
                }
            }
        }
    });
});

Deno.test({ name: 'bun run and exec: nested runtimes, inline shell, run config and exit handling', timeout: 45000 }, async () => {
    await withTempDir('bun-shell', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        await Deno.writeTextFile(join(root, 'bunfig.toml'), '[run]\nshell = "bun"\nsilent = true\nbun = true');
        await Deno.writeTextFile(join(root, 'pipeline.ts'), `
            const mode = Deno.args[0];
            const deadline = setTimeout(() => Deno.exit(91), 5000);
            try {
                if (mode === 'produce') {
                    while (true) {
                        try { await Deno.stat('consumer-ready'); break; } catch (error) {
                            if (!(error instanceof Deno.errors.NotFound)) throw error;
                        }
                        await new Promise(resolve => setTimeout(resolve, 5));
                    }
                    const block = Uint8Array.from({ length: 65536 }, (_, index) => index % 251);
                    for (let count = 0; count < 48; count++) {
                        let offset = 0;
                        while (offset < block.length) offset += await Deno.stdout.write(block.subarray(offset));
                    }
                } else if (mode === 'consume' || mode === 'relay') {
                    if (mode === 'consume') await Deno.writeTextFile('consumer-ready', 'ready');
                    let size = 0;
                    const buffer = new Uint8Array(32768);
                    for (;;) {
                        const length = await Deno.stdin.read(buffer);
                        if (length === null) break;
                        for (let index = 0; index < length; index++) {
                            if (buffer[index] !== (size + index) % 65536 % 251) throw new Error('pipeline order changed');
                        }
                        size += length;
                        if (mode === 'relay') {
                            let offset = 0;
                            while (offset < length) offset += await Deno.stdout.write(buffer.subarray(offset, length));
                        }
                    }
                    if (mode === 'consume') console.log('BYTES:' + size);
                } else if (mode === 'early') {
                    try {
                        const block = new Uint8Array(65536);
                        for (;;) await Deno.stdout.write(block);
                    } catch {
                        await Deno.writeTextFile('producer-closed', 'closed');
                    }
                } else if (mode === 'empty') {
                    console.log('EMPTY:' + await Deno.stdin.read(new Uint8Array(1)));
                } else if (mode === 'state') {
                    console.log('PIPE_STATE:' + JSON.stringify({ cwd: Deno.cwd(), keep: Deno.env.get('PIPE_KEEP') ?? null }));
                } else if (mode === 'assignment') {
                    console.log('ASSIGNMENT:' + JSON.stringify({
                        value: Deno.env.get('ASSIGN_VALUE'), copy: Deno.env.get('ASSIGN_COPY'),
                        extra: Object.fromEntries(['two words', '  PADDED', 'x-y', '9NAME', '-n'].map(name => [name, Deno.env.get(name) ?? null])),
                    }));
                }
            } finally {
                clearTimeout(deadline);
            }
        `);
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({ scripts: {
            parent: 'bun run leaf && bun ./main.ts', leaf: 'echo nested',
            vars: 'FROM_PARENT=ok bun ./main.ts "$npm_lifecycle_event"',
            child: 'cd sub && bun ./env.ts "$CNO_BUN_SCRIPT_DOT"',
        } }));
        await Deno.mkdir(join(root, 'sub'));
        await Deno.writeTextFile(join(root, '.env'), 'CNO_BUN_SCRIPT_DOT=root');
        await Deno.writeTextFile(join(root, 'explicit.env'), 'CNO_BUN_SCRIPT_DOT=explicit');
        await Deno.writeTextFile(join(root, 'sub', '.env'), 'CNO_BUN_SCRIPT_DOT=child');
        await Deno.writeTextFile(join(root, 'sub', 'env.ts'), `
            console.log('ENV:' + JSON.stringify({
                shell: Deno.args[0], child: Bun.env.CNO_BUN_SCRIPT_DOT, init: Bun.env.INIT_CWD ?? null,
            }));
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            console.log('INNER:' + JSON.stringify({env: Deno.env.get('FROM_PARENT'), args: Deno.args}));
        `);
        const nested = await runCno(['bun', 'parent'], root, cache);
        strictEqual(nested.code, 0, outputOf(nested));
        ok(nested.stdout.includes('nested') && nested.stdout.includes('INNER:'), outputOf(nested));
        ok(!nested.stderr.includes('$ '), outputOf(nested));
        for (const shell of ['bun', 'system']) {
            const result = await runCno(['bun', 'run', '--shell', shell, 'vars', 'two words', '--shell=ignored'], root, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'INNER:'), { env: 'ok', args: ['vars', 'two words', '--shell=ignored'] });
            const child = await runCno(['bun', 'run', '--shell', shell, 'child'], root, cache);
            strictEqual(child.code, 0, outputOf(child));
            deepStrictEqual(jsonLine(child, 'ENV:'), { shell: '', child: 'child', init: Deno.env.get('INIT_CWD') ?? null });
        }
        const stream = 'bun ./pipeline.ts produce | bun ./pipeline.ts relay | bun ./pipeline.ts consume';
        for (const shell of ['bun', 'system']) {
            const streamed = await runCno(['bun', 'exec', '--shell', shell, stream], root, cache);
            strictEqual(streamed.code, 0, outputOf(streamed));
            strictEqual(streamed.stdout, 'BYTES:3145728\n', outputOf(streamed));
            await Deno.remove(join(root, 'consumer-ready'));
        }
        const early = await runCno(['bun', 'exec', '--shell=bun', 'bun ./pipeline.ts early | exit 0'], root, cache);
        strictEqual(early.code, 0, outputOf(early));
        strictEqual(await Deno.readTextFile(join(root, 'producer-closed')), 'closed');
        const failedTarget = await runCno(['bun', 'exec', '--shell=bun', 'bun ./pipeline.ts early | missing-cno-pipeline-command-12345 ; echo AFTER'], root, cache);
        strictEqual(failedTarget.code, 0, outputOf(failedTarget));
        strictEqual(failedTarget.stdout, 'AFTER\n', outputOf(failedTarget));
        const redirected = await runCno(['bun', 'exec', '--shell=bun', 'echo hidden > hidden.txt | bun ./pipeline.ts empty'], root, cache);
        strictEqual(redirected.code, 0, outputOf(redirected));
        strictEqual(redirected.stdout, 'EMPTY:null\n', outputOf(redirected));
        strictEqual(await Deno.readTextFile(join(root, 'hidden.txt')), 'hidden\n');
        for (const shell of ['bun', 'system']) {
            const descriptorOutput = await runCno(['bun', 'exec', '--shell', shell,
                `echo visible 2> errors.txt && bun -e "console.error('first')" 2>> errors.txt && bun -e "console.error('second')" 2>> errors.txt`], root, cache);
            strictEqual(descriptorOutput.code, 0, outputOf(descriptorOutput));
            strictEqual(descriptorOutput.stdout.trimEnd(), 'visible', outputOf(descriptorOutput));
            strictEqual(descriptorOutput.stderr, '', outputOf(descriptorOutput));
            strictEqual((await Deno.readTextFile(join(root, 'errors.txt'))).replaceAll('\r\n', '\n'), 'first\nsecond\n');
            const literalCases = [
                ['2 ', '2'], ['word2', 'word2'], ["'2'", '2'], ['"2"', '2'],
                ["2''", '2'], [String.raw`\2`, '2'], [String.raw`2\0`, '20'],
            ];
            if (shell !== 'system' || Deno.build.os !== 'windows') {
                const script = literalCases.map(([word], index) => 'echo ' + word + '> literal-' + index + '.txt').join(' && ');
                const literalOutput = await runCno(['bun', 'exec', '--shell', shell, script], root, cache);
                strictEqual(literalOutput.code, 0, outputOf(literalOutput));
                strictEqual(literalOutput.stdout, '', outputOf(literalOutput));
                for (const [index, [, expected]] of literalCases.entries()) {
                    strictEqual((await Deno.readTextFile(join(root, 'literal-' + index + '.txt'))).trim(), expected);
                }
            }
            if (Deno.build.os !== 'windows') {
                const grammar = await runCno(['bun', 'exec', '--shell', shell, [
                    'if false; then echo BAD; elif true; then echo ELIF; else echo BAD; fi',
                    'true && if true; then if false; then echo BAD; else echo NESTED; fi; fi',
                    '(echo SUBSHELL; echo PIPELINE) | cat',
                    'export GRAMMAR_SCOPE=outer; (export GRAMMAR_SCOPE=inner; echo "$GRAMMAR_SCOPE"); echo "$GRAMMAR_SCOPE"',
                    'echo value > if; cat if',
                ].join('\n')], root, cache);
                strictEqual(grammar.code, 0, outputOf(grammar));
                strictEqual(grammar.stdout, 'ELIF\nNESTED\nSUBSHELL\nPIPELINE\ninner\nouter\nvalue\n', outputOf(grammar));
                strictEqual(grammar.stderr, '', outputOf(grammar));
            }
        }
        const isolated = await runCno(['bun', 'exec', '--shell=bun', 'cd sub | bun ./pipeline.ts state ; export PIPE_KEEP=changed | echo value ; bun ./pipeline.ts state'], root, cache, { PIPE_KEEP: 'original' });
        strictEqual(isolated.code, 0, outputOf(isolated));
        const states = isolated.stdout.split(/\r?\n/).filter(line => line.startsWith('PIPE_STATE:'))
            .map(line => JSON.parse(line.slice('PIPE_STATE:'.length)));
        deepStrictEqual(states.map(state => ({ cwd: normalizedPath(state.cwd), keep: state.keep })), [
            { cwd: normalizedPath(root), keep: 'original' },
            { cwd: normalizedPath(root), keep: 'original' },
        ]);
        const lastStatus = await runCno(['bun', 'exec', '--shell=bun', 'false | true ; true | exit 7'], root, cache);
        strictEqual(lastStatus.code, 7, outputOf(lastStatus));
        const echoCases = [
            ['echo -n -n A; echo B', 'AB\n'],
            [String.raw`echo -ne 'A\nB'; echo C`, 'A\nBC\n'],
            [String.raw`echo -eE 'A\nB'`, 'A\\nB\n'],
            [String.raw`echo -Ee 'A\nB'`, 'A\nB\n'],
            [String.raw`echo -nex 'A\nB'`, '-nex A\\nB\n'],
            ['echo "-n\n" tail', '-n\n tail\n'],
            ['echo -n "A\n\n\n"', 'A\n'],
            ['echo -n "\n\n\n"', '\n\n'],
            ['echo -e "A\n\n"', 'A\n\n\n'],
            ['echo -E A "\n\n\n"', 'A \n\n'],
            ["echo '' -n", ' -n\n'],
            [String.raw`echo -e 'head\ctail' ignored; echo END`, 'headEND\n'],
            [String.raw`echo -e '𝕏\n😀|\u0041|\q|\101|\xZ'`, '𝕏\n😀|\\u0041|\\q|\\101|\\xZ\n'],
            [String.raw`echo -e '\a\b\e\E\f\n\r\t\v\\'`, '\x07\b\x1b\x1b\f\n\r\t\v\\\n'],
        ];
        const echoed = await runCno(['bun', 'exec', '--shell=bun', [
            ...echoCases.map(([script]) => script),
            String.raw`echo -ne '\x80\0377\0400\0777\0\x4A\0101' > echo-bytes.bin`,
        ].join('; ')], root, cache);
        strictEqual(echoed.code, 0, outputOf(echoed));
        strictEqual(echoed.stdout, echoCases.map(([, output]) => output).join(''), outputOf(echoed));
        strictEqual(echoed.stderr, '', outputOf(echoed));
        deepStrictEqual(await Deno.readFile(join(root, 'echo-bytes.bin')), new Uint8Array([128, 255, 0, 255, 0, 74, 65]));
        const directoryState = await runCno(['bun', 'exec', '--shell=bun', [
            'export OLDPWD=wrong; cd -; echo "INITIAL:$PWD|$OLDPWD"',
            'cd sub; cd ""; cd -; pwd',
            'cd ..; cd sub; export OLDPWD=wrong; cd - | echo PIPE; pwd; cd -; pwd',
            'cd sub > absent/cd.txt || echo BLOCKED; pwd; cd -; pwd',
            'cd missing || echo MISSING; cd -; pwd',
            'cd sub extra || echo ARITY; pwd ignored || echo PWD_ARGS',
            'cd sub; export HOME=; cd || echo NO_HOME; pwd',
        ].join('; ')], root, cache);
        strictEqual(directoryState.code, 0, outputOf(directoryState));
        strictEqual(normalizedPath(directoryState.stdout), [
            'INITIAL:' + normalizedPath(root) + '|' + normalizedPath(root), normalizedPath(join(root, 'sub')),
            'PIPE', normalizedPath(join(root, 'sub')), normalizedPath(root),
            'BLOCKED', normalizedPath(root), normalizedPath(join(root, 'sub')),
            'MISSING', normalizedPath(root), 'ARITY', 'PWD_ARGS', 'NO_HOME', normalizedPath(join(root, 'sub')), '',
        ].join('\n'), outputOf(directoryState));
        for (const error of ['absent/cd.txt', 'cd: not a directory: missing', 'cd: too many arguments', 'pwd: too many arguments', 'cd: HOME not set']) {
            ok(directoryState.stderr.includes(error), outputOf(directoryState));
        }
        const exitStatus = await runCno(['bun', 'exec', '--shell=bun', [
            'exit 7 && echo BAD || echo RECOVERED; exit 7; echo AFTER',
            'exit 256 && echo WRAPPED; exit -0 && echo ZERO',
            'exit 7__8 || echo SEPARATORS; exit 18446744073709551615 || echo WIDE',
            'exit invalid || echo INVALID; exit invalid extra || echo ARITY',
            'exit -1 || echo NEGATIVE; exit 18446744073709551616 || echo OVERFLOW',
            'exit "7\n" || echo NEWLINE; true | exit 7 || echo PIPE',
            'false; exit || echo BAD; echo DEFAULT',
        ].join('; ')], root, cache);
        strictEqual(exitStatus.code, 0, outputOf(exitStatus));
        strictEqual(exitStatus.stdout, 'RECOVERED\nAFTER\nWRAPPED\nZERO\nSEPARATORS\nWIDE\nINVALID\nARITY\nNEGATIVE\nOVERFLOW\nNEWLINE\nPIPE\nDEFAULT\n', outputOf(exitStatus));
        strictEqual(exitStatus.stderr, [
            'exit: numeric argument required', 'exit: too many arguments', 'exit: numeric argument required',
            'exit: numeric argument required', 'exit: numeric argument required', '',
        ].join('\n'), outputOf(exitStatus));
        const inheritedExports = {
            'two words': 'inherited spaces', '  PADDED': 'inherited padding',
            'x-y': 'inherited hyphen', '9NAME': 'inherited numeric', '-n': 'inherited option',
        };
        const assignmentEnv = { ...inheritedExports, ASSIGN_VALUE: 'original', ASSIGN_COPY: 'old', ASSIGN_SPACES: '  two words \t tail  ' };
        const assignments = await runCno(['bun', 'exec', '--shell=bun', [
            'ASSIGN_VALUE=$ASSIGN_SPACES; echo "<$ASSIGN_VALUE>"',
            'ASSIGN_VALUE="first\nsecond"; echo "<$ASSIGN_VALUE>"',
            'ASSIGN_VALUE=first ASSIGN_COPY=$ASSIGN_VALUE; echo "<$ASSIGN_VALUE><$ASSIGN_COPY>"',
            'export ASSIGN_VALUE=original; ASSIGN_VALUE=$ASSIGN_SPACES ASSIGN_COPY=$ASSIGN_VALUE bun ./pipeline.ts assignment',
            'echo "<$ASSIGN_VALUE>"',
            'export ASSIGN_VALUE=$ASSIGN_SPACES ASSIGN_COPY=$ASSIGN_VALUE; echo "<$ASSIGN_VALUE><$ASSIGN_COPY>"',
            'ASSIGN_VALUE=changed ASSIGN_COPY=$ASSIGN_VALUE > absent/assignment.txt || echo "<$ASSIGN_VALUE><$ASSIGN_COPY>"',
            'ASSIGN_VALUE=leaked $ASSIGN_EMPTY; echo "<$ASSIGN_VALUE>"',
            '__proto__=$ASSIGN_SPACES; echo "<$__proto__>"',
            'ASSIGN_VALUE= ASSIGN_COPY=$ASSIGN_VALUE; echo "<$ASSIGN_VALUE><$ASSIGN_COPY>"',
            '__proto__=first constructor=$__proto__ __proto__=$constructor ASSIGN_COPY=$__proto__; echo "<$__proto__><$constructor><$ASSIGN_COPY>"',
        ].join('; ')], root, cache, { ...assignmentEnv, ASSIGN_EMPTY: '' });
        strictEqual(assignments.code, 0, outputOf(assignments));
        strictEqual(assignments.stdout, [
            '<' + assignmentEnv.ASSIGN_SPACES + '>', '<first\nsecond>', '<first><first>',
            'ASSIGNMENT:' + JSON.stringify({ value: assignmentEnv.ASSIGN_SPACES, copy: 'original',
                extra: inheritedExports }),
            '<original>', '<' + assignmentEnv.ASSIGN_SPACES + '><original>',
            '<' + assignmentEnv.ASSIGN_SPACES + '><original>', '<' + assignmentEnv.ASSIGN_SPACES + '>',
            '<' + assignmentEnv.ASSIGN_SPACES + '>', '<><>', '<first><first><first>', '',
        ].join('\n'), outputOf(assignments));
        ok(assignments.stderr.includes('absent/assignment.txt'), outputOf(assignments));
        const ordinary = await runCno(['bun', 'exec', '--shell=bun', [
            '"ASSIGN_VALUE=quoted"', 'ASSIGN_"VALUE"=quoted-name', '$ASSIGN_TEXT',
            '$ASSIGN_EMPTY ASSIGN_VALUE=expanded', 'echo "<$ASSIGN_VALUE>"',
        ].join('; ')], root, cache, { ...assignmentEnv, ASSIGN_TEXT: 'ASSIGN_VALUE=from-variable', ASSIGN_EMPTY: '' });
        strictEqual(ordinary.code, 0, outputOf(ordinary));
        strictEqual(ordinary.stdout, '<original>\n', outputOf(ordinary));
        for (const value of ['quoted', 'quoted-name', 'from-variable', 'expanded']) {
            ok(ordinary.stderr.includes('ASSIGN_VALUE=' + value), outputOf(ordinary));
        }
        const exported = await runCno(['bun', 'exec', '--shell=bun', [
            'export $ASSIGN_EMPTY "$ASSIGN_EMPTY" =ignored $ASSIGN_BARE $ASSIGN_PADDED "x-y=value" 9NAME=numeric -n ASSIGN_COPY=ok',
            'export ASSIGN_VALUE; bun ./pipeline.ts assignment',
        ].join('; ')], root, cache, {
            ...assignmentEnv, ASSIGN_EMPTY: '', ASSIGN_BARE: 'two words', ASSIGN_PADDED: '  PADDED=first  ',
        });
        strictEqual(exported.code, 0, outputOf(exported));
        deepStrictEqual(jsonLine(exported, 'ASSIGNMENT:'), {
            value: '', copy: 'ok',
            extra: { 'two words': '', '  PADDED': 'first  ', 'x-y': 'value', '9NAME': 'numeric', '-n': '' },
        });
        strictEqual(exported.stderr, '', outputOf(exported));
        await withTaskLock('bun-pipeline-source', async (directory, lock) => {
            const runner = new TaskRunner({}, directory, lock, { bun: { shell: 'bun', silent: true }, cacheDir: cache });
            strictEqual(await runner.runEval(stream + ' > direct-pipeline.txt', [], root), 0);
            strictEqual(await Deno.readTextFile(join(root, 'direct-pipeline.txt')), 'BYTES:3145728\n');
        });
        const explicit = await runCno(['bun', '--env-file=explicit.env', 'child'], root, cache, { INIT_CWD: 'outside' });
        strictEqual(explicit.code, 0, outputOf(explicit));
        deepStrictEqual(jsonLine(explicit, 'ENV:'), { shell: 'explicit', child: 'explicit', init: 'outside' });
        const direct = await runCno(['bun', 'exec', 'echo "$CNO_BUN_SCRIPT_DOT"'], root, cache);
        strictEqual(direct.code, 0, outputOf(direct));
        strictEqual(direct.stdout.trim(), 'root');
        const inline = await runCno(['bun', 'exec', 'export FROM_PARENT=inline && bun ./main.ts "one two"; exit 23'], root, cache);
        strictEqual(inline.code, 23, outputOf(inline));
        deepStrictEqual(jsonLine(inline, 'INNER:'), { env: 'inline', args: ['one two'] });
        for (const command of ['run', 'exec']) {
            const result = await runCno(['bun', command, '--shell=invalid', 'echo blocked'], root, cache);
            strictEqual(result.code, 1, outputOf(result));
            ok(result.stderr.includes('--shell'), outputOf(result));
            ok(!result.stdout.includes('blocked'), outputOf(result));
        }
    });
});

Deno.test({ name: 'bun x: prefer local bins, select package aliases, preserve bin argv and keep --no-install offline', timeout: 45000 }, async () => {
    await withTempDir('bun-bins', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const binDir = join(root, 'node_modules', '.bin');
        await Deno.mkdir(binDir, { recursive: true });
        const name = 'cno-bun-tool';
        const probe = 'console.log("BIN:" + JSON.stringify({ source, args: process.argv.slice(2) }));';
        await Deno.writeTextFile(join(binDir, name), '#!/usr/bin/env bun\nconst source = "local"; ' + probe);
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({ scripts: {
            nested: 'BUN_CLI_SHELL=assigned bunx',
            direct: `bunx --no-install ${name}`,
            chained: `export VALUE=ok && bun x --no-install ${name}`,
        } }));
        const bin = { [name]: './cli.js' };
        for (const packageName of [name, '@fixture/tool']) {
            const installed = join(root, 'node_modules', packageName);
            await Deno.mkdir(installed, { recursive: true });
            await Deno.writeTextFile(join(installed, 'package.json'), JSON.stringify({ name: packageName, version: '1.0.0', bin }));
            await Deno.writeTextFile(join(installed, 'cli.js'), 'const source = "installed"; ' + probe);
            await writeCachedNpmPackage(cache, packageName, '2.1.0', { bin }, {
                'cli.js': 'const source = "cached"; ' + probe,
            });
        }
        await Deno.writeTextFile(join(binDir, name + '@2.1.0'), '#!/usr/bin/env bun\nthrow new Error("literal bin");');
        const args = ['--no-install', '--cwd', '--', '', 'two words'];
        for (const command of [
            ['bun', 'run', name], ['bun', name], ['bun', 'x', '--no-install', name],
            ['bunx', '--no-install', name], ['bun', 'direct'], ['bun', 'chained'],
        ]) {
            const result = await runCno([...command, ...args], root, cache);
            strictEqual(result.code, 0, outputOf(result));
            deepStrictEqual(jsonLine(result, 'BIN:'), { source: 'local', args });
        }
        for (const [source, ...target] of [
            ['installed', '@fixture/tool'], ['installed', '-p', name, name],
            ['cached', name + '@latest'], ['cached', name + '@2.1.0'], ['cached', '@fixture/tool@latest'],
            ['cached', '--package', '@fixture/tool@2.1.0', name], ['cached', '-p', '@fixture/tool@latest', name],
        ]) {
            const result = await runCno(['bun', 'x', '--no-install', ...target, ...args], root, cache);
            const diagnostic = target.join(' ') + ': ' + outputOf(result);
            strictEqual(result.code, 0, diagnostic);
            deepStrictEqual(jsonLine(result, 'BIN:'), { source, args }, diagnostic);
        }
        const env = { XDG_CONFIG_HOME: root, NPM_CONFIG_REGISTRY: 'http://127.0.0.1:1' };
        const missing = 'cno-bun-missing-xyz';
        const blocked = async (command: string[]) => {
            const result = await runCno(command, root, cache, env);
            const diagnostic = command.join(' ') + ': ' + outputOf(result);
            strictEqual(result.code, 1, diagnostic);
            ok(result.stderr.includes(missing) && result.stderr.includes('without installation'), diagnostic);
        };
        await blocked(['bun', 'x', '--no-install', missing]);
        for (const shell of ['bun', 'system']) {
            const parent = ['bun', 'run', '--shell', shell, '--no-install', 'nested'];
            const local = await runCno([...parent, name, ...args], root, cache, env);
            strictEqual(local.code, 0, outputOf(local));
            deepStrictEqual(jsonLine(local, 'BIN:'), { source: 'local', args });
            await blocked([...parent, missing]);
        }
        for (const setting of ['auto = false', 'offline = true']) {
            await Deno.writeTextFile(join(root, 'bunfig.toml'), '[install]\n' + setting);
            for (const shell of ['bun', 'system']) {
                await blocked(['bun', 'exec', '--shell', shell, 'BUN_CLI_SHELL=assigned bun x ' + missing]);
            }
        }
    });
});
