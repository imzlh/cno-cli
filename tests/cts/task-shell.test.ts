import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp';
import { withTaskLock } from '../_helpers/task';
import { createWinBinShim, parseShellCommand, resolveUnixBinEntry, resolveWinBinEntry, scanShellCommand } from '../../src/tasks/shell.ts';
import { applyShellBuiltin, type ShellSession as LifecycleSession } from '../../src/tasks/shell-session.ts';
import {
    planLifecycleScript,
    resolveLifecycleCommandArgv,
    runLifecyclePlan,
    type LifecycleCommand,
} from '../../src/loader/lifecycle-plan.ts';
import { BinResolver, loadTasks, runTaskChild, taskShellArgv } from '../../src/tasks/index.ts';
import { expandArgv, expandRedirectTarget, parseTaskScript } from '../../src/tasks/task-shell.ts';
import { joinPaths, normalizePath } from '../../cts/src/utils/path.ts';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { runCno as runCnoTask } from '../_helpers/cli-stage-run';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture';

Deno.test('cts task shell parser: preserves ordered words, operators, and expansion', () => {
    const pipelines = parseTaskScript('echo "$VALUE" $MORE > "$OUTPUT" | cat && echo done');
    ok(pipelines);
    strictEqual(pipelines.length, 2);
    strictEqual(pipelines[0]?.commands.length, 2);
    const first = pipelines[0]?.commands[0];
    ok(first);
    deepStrictEqual(expandArgv(first, { VALUE: 'two words', MORE: 'a b' }), [
        'echo', 'two words', 'a', 'b',
    ]);
    ok(first.redirect);
    strictEqual(expandRedirectTarget(first.redirect, { OUTPUT: 'out file.txt' }), 'out file.txt');
    strictEqual(pipelines[0]?.op, '&&');
    deepStrictEqual(expandArgv(pipelines[1]?.commands[0]!, {}), ['echo', 'done']);
    const combined = parseTaskScript('echo x$MORE-y "$EMPTY" $EMPTY$MORE"$VALUE"');
    ok(combined);
    deepStrictEqual(expandArgv(combined[0]!.commands[0]!, { MORE: ' a b ', EMPTY: '', VALUE: 'two words' }),
        ['echo', 'x', 'a', 'b', '-y', '', '', 'a', 'b', 'two words']);
    const wide = parseTaskScript('echo $FIELDS');
    ok(wide);
    const expanded = expandArgv(wide[0]!.commands[0]!, { FIELDS: 'value '.repeat(65_536) });
    strictEqual(expanded.length, 65_537);
    strictEqual(expanded[0], 'echo');
    ok(expanded.slice(1).every(argument => argument === 'value'));

    for (const script of [
        'echo first\necho second',
        '\r\n# heading && echo BAD\r\necho first # ignored && echo BAD\r\n\r\necho second;\r\n',
        'echo first # ignored\\\necho second # ignored\r',
        'echo first;\n\necho second;\n',
    ]) {
        const parsed = parseTaskScript(script);
        ok(parsed, script);
        deepStrictEqual(parsed.map(pipeline => ({
            argv: pipeline.commands.map(command => expandArgv(command, {})),
            op: pipeline.op,
        })), [
            { argv: [['echo', 'first']], op: ';' },
            { argv: [['echo', 'second']], op: undefined },
        ], script);
    }
    for (const operator of ['&&', '||', '|']) {
        deepStrictEqual(
            parseTaskScript(`echo first ${operator}\r\n# ignored && echo BAD\n\necho second\n`),
            parseTaskScript(`echo first ${operator} echo second`),
            operator,
        );
    }
    for (const [script, expected] of [
        [String.raw`echo word#tail '#single' "#double" \#escaped`, ['echo', 'word#tail', '#single', '#double', '#escaped']],
        ['echo first\\\nsecond \\\r\nthird', ['echo', 'firstsecond', 'third']],
        ['echo "first\\\nsecond" "third\\\r\nfourth"', ['echo', 'firstsecond', 'thirdfourth']],
        ['echo "first\nsecond" \'third\r\nfourth\'', ['echo', 'first\nsecond', 'third\r\nfourth']],
        ['echo "first\rsecond" \'third\rfourth\'', ['echo', 'first\rsecond', 'third\rfourth']],
        ['echo $VA\\\nR $\\\nVAR "$VA\\\nR"', ['echo', 'shortR', '$VAR', 'shortR']],
        ['echo \\\n# ignored\necho after', ['echo']],
    ] as const) {
        const parsed = parseTaskScript(script);
        ok(parsed, script);
        deepStrictEqual(expandArgv(parsed[0]!.commands[0]!, { VA: 'short', VAR: 'long' }), expected, script);
    }
});

Deno.test('cts task shell parser: rejects unsupported and malformed operator sequences', () => {
    for (const script of [
        '', '&& echo x', 'echo x &&', 'echo x && && echo y',
        'echo x |', 'echo x >', 'echo x > a > b', 'echo $(pwd)',
        '\n&& echo x', 'echo x &&\n# pending', 'echo x |\n# pending',
        'echo x ;\n&& echo y', 'echo x\n; echo y', 'echo x |\n|| echo y',
        'echo x >\nout', 'echo x > # ignored\nout', 'echo x\recho y',
        'echo x; ; echo y', 'echo x &&\n; echo y',
    ]) {
        strictEqual(parseTaskScript(script), null, script);
    }
});

Deno.test('cts shell: parser preserves quoted operators and segment operators', () => {
    const segments = parseShellCommand(`echo "a && b" && deno run --allow-net main.ts "x y" || echo done; node script.js`);
    deepStrictEqual(segments, [
        { bin: 'echo', args: ['a && b'], op: '&&' },
        { bin: 'deno', args: ['run', '--allow-net', 'main.ts', 'x y'], op: '||' },
        { bin: 'echo', args: ['done'], op: ';' },
        { bin: 'node', args: ['script.js'] },
    ]);
    for (const [script, needsShell] of [
        ['if true; then echo yes; fi', true], ['! false', true],
        ["true && 'if'", false], ['"if"', false], [String.raw`\if`, false],
        ['i\\\nf', true], ['\\\nif', true],
        ['"i"\\\nf', false], ['\\\n# comment', true], ['\\\n~home', true],
        ['echo if', false], ['echo x &&', true], ['&& echo x', true],
        ['echo x && && echo y', true], ["echo 'unterminated", true],
        ['echo x |', true], ['echo x\\', true],
    ] as const) {
        strictEqual(scanShellCommand(script).needsShell, needsShell, script);
    }
});

Deno.test('cts shell: parser handles escapes, pipes and background separators', () => {
    const segments = parseShellCommand(String.raw`cmd a\ b 'c d' | tee out & cleanup`);
    deepStrictEqual(segments, [
        { bin: 'cmd', args: ['a b', 'c d'], op: '|' },
        { bin: 'tee', args: ['out'], op: '&' },
        { bin: 'cleanup', args: [] },
    ]);
});

Deno.test('cts shell: parser preserves empty args and POSIX quote escapes', () => {
    const segments = parseShellCommand(String.raw`deno run args.ts '' "" 'a\b' "c\d" escaped\ space trailing\ `);
    deepStrictEqual(segments, [{
        bin: 'deno',
        args: ['run', 'args.ts', '', '', String.raw`a\b`, String.raw`c\d`, 'escaped space', 'trailing '],
    }]);
    for (const [script, args] of [
        ['node probe.mjs first\\\nsecond', ['probe.mjs', 'firstsecond']],
        ['node probe.mjs \\\n second', ['probe.mjs', 'second']],
        ['node probe.mjs \\\n', ['probe.mjs']],
        ['node probe.mjs "first\\\nsecond"', ['probe.mjs', 'firstsecond']],
    ] as const) {
        deepStrictEqual(scanShellCommand(script), {
            segments: [{ bin: 'node', args: [...args] }], needsShell: false,
        }, script);
    }
});

Deno.test('cts lifecycle: plans node fallback scripts without shelling the whole command', () => {
    const plan = planLifecycleScript('node scripts/prebuild.js || node-gyp rebuild', {
        exePath: '/bin/cno',
        shell: 'sh',
        shellArg: '-c',
    });

    deepStrictEqual(plan, [
        { argv: ['/bin/cno', 'run', 'scripts/prebuild.js'], op: '||' },
        { argv: ['node-gyp', 'rebuild'] },
    ]);
});

Deno.test('cts lifecycle: preserves Node runtime flags and script arguments', () => {
    const script = 'node --require ./init.cjs --conditions=install scripts/install.js --require=script-arg';
    for (const suffix of ['', ' && node -p "42"']) {
        const plan = planLifecycleScript(script + suffix, {
            exePath: '/bin/cno', shell: 'sh', shellArg: '-c',
        });
        deepStrictEqual(plan[0]?.argv, [
            '/bin/cno', '--require', './init.cjs', '--conditions=install',
            'scripts/install.js', '--require=script-arg',
        ]);
        if (suffix) {
            strictEqual(plan[0]?.op, '&&');
            deepStrictEqual(plan[1]?.argv, ['/bin/cno', '-p', '42']);
        }
    }
});

Deno.test('cts lifecycle: preserves separators and eval source beginning with a dash', () => {
    for (const [script, args] of [
        ['node -- -dash.js --inspect', ['--', '-dash.js', '--inspect']],
        ["node -e '-1' --inspect", ['-e', '-1', '--inspect']],
        ["node --eval='-1' --inspect", ['--eval=-1', '--inspect']],
        ["node -p '-1'", ['-p', '-1']],
    ] as const) {
        const plan = planLifecycleScript(script, {
            exePath: '/bin/cno', shell: 'sh', shellArg: '-c',
        });
        deepStrictEqual(plan[0]?.argv, ['/bin/cno', ...args]);
    }
});

// es5-ext style: `node -e … || exit 0` must not bare-spawn `exit` (ENOENT→127).
Deno.test('cts lifecycle: plans node -e || exit 0 with emulatable exit builtin', () => {
    const plan = planLifecycleScript(
        `node -e "try{require('./_postinstall')}catch(e){}" || exit 0`,
        { exePath: '/bin/cno', shell: 'sh', shellArg: '-c' },
    );
    deepStrictEqual(plan, [
        { argv: ['/bin/cno', '-e', "try{require('./_postinstall')}catch(e){}"], op: '||' },
        { argv: ['exit', '0'] },
    ]);
    const session: LifecycleSession = { cwd: '.', env: {} };
    strictEqual(applyShellBuiltin(['exit', '0'], session), 0);
    strictEqual(applyShellBuiltin(['true'], session), 0);
    strictEqual(applyShellBuiltin(['false'], session), 1);
    strictEqual(applyShellBuiltin(['node-gyp'], session), null);
});

// cd/export/unset stay in multi-seg plans (no whole-script shell fallback).
Deno.test('cts lifecycle: plans cd and export without shell fallback', () => {
    const opts = { exePath: '/bin/cno', shell: 'sh', shellArg: '-c' as const };
    const cdPlan = planLifecycleScript('cd sub && node install.js', opts);
    deepStrictEqual(cdPlan, [
        { argv: ['cd', 'sub'], op: '&&' },
        { argv: ['/bin/cno', 'run', 'install.js'] },
    ]);

    const expPlan = planLifecycleScript('export FOO=bar && node -e "console.log(1)"', opts);
    deepStrictEqual(expPlan, [
        { argv: ['export', 'FOO=bar'], op: '&&' },
        { argv: ['/bin/cno', '-e', 'console.log(1)'] },
    ]);

    const unsetPlan = planLifecycleScript('export FOO=1 && unset FOO && node x.js', opts);
    deepStrictEqual(unsetPlan.map((c) => c.argv[0]), ['export', 'unset', '/bin/cno']);
});

// Interpretive apply: token walk, not regex on the raw script.
Deno.test('cts lifecycle: applyShellBuiltin mutates session cwd and env', () => {
    return withPosixTempDir('lc-builtin-apply', (root) => {
        const sub = joinPaths(root, 'sub');
        mkdirSync(join(sub), { recursive: true });
        const session: LifecycleSession = { cwd: root, env: { FOO: 'old', KEEP: '1' } };

        strictEqual(applyShellBuiltin(['cd', 'sub'], session), 0);
        strictEqual(session.cwd, normalizePath(sub));

        strictEqual(applyShellBuiltin(['export', 'FOO=bar', 'BAZ=qux'], session), 0);
        strictEqual(session.env.FOO, 'bar');
        strictEqual(session.env.BAZ, 'qux');
        strictEqual(session.env.KEEP, '1');

        strictEqual(applyShellBuiltin(['unset', 'FOO'], session), 0);
        strictEqual(session.env.FOO, undefined);
        strictEqual(session.env.KEEP, '1');

        // failed cd does not change cwd
        const before = session.cwd;
        strictEqual(applyShellBuiltin(['cd', 'no-such-dir-xyz'], session), 1);
        strictEqual(session.cwd, before);

        // invalid export name fails closed
        strictEqual(applyShellBuiltin(['export', '1bad=x'], session), 1);
    });
});

Deno.test('cts lifecycle: keeps single non-node and shell-only syntax on shell fallback', () => {
    for (const script of [
        'prebuild-install --runtime napi',
        'node build.js > out.txt',
        'node build.js | tee out.txt',
    ]) {
        deepStrictEqual(planLifecycleScript(script, {
            exePath: '/bin/cno', shell: 'sh', shellArg: '-c',
        }), [{ argv: ['sh', '-c', script] }], script);
    }

    for (const shell of ['cmd.exe', 'C:/Windows/System32/cmd.exe']) {
        const opts = { exePath: 'C:/cno.exe', shell, shellArg: '/c' as const };
        const plain = 'prebuild-install --runtime napi';
        deepStrictEqual(planLifecycleScript(plain, opts), [{
            argv: [shell, '/d', '/s', '/c', plain],
        }]);
        for (const script of [
            'cd nested && set "SESSION_VALUE=install" && set "PARENT_ONLY=" && node ../capture.js',
            '"C:/Program Files/tool.exe" --path "C:/with space"',
            'node build.js > "build output.txt"',
        ]) {
            deepStrictEqual(planLifecycleScript(script, opts), [{
                argv: [shell, '/d', '/s', '/c', '"' + script + '"'],
                windowsVerbatimArguments: true,
            }], script);
        }
        deepStrictEqual(planLifecycleScript(shell + ' /c "echo direct" && node install.js', opts), [
            { argv: [shell, '/c', 'echo direct'], op: '&&' },
            { argv: ['C:/cno.exe', 'run', 'install.js'] },
        ]);
    }
});

Deno.test('cts lifecycle: resolves fallback bins without touching shell or path commands', () => {
    const resolveBin = (name: string) => name === 'node-gyp' ? '/cache/npm/node-gyp@11/bin/node-gyp.js' : null;

    deepStrictEqual(
        resolveLifecycleCommandArgv(['node-gyp', 'rebuild'], resolveBin),
        ['/cache/npm/node-gyp@11/bin/node-gyp.js', 'rebuild'],
    );
    deepStrictEqual(
        resolveLifecycleCommandArgv(['sh', '-c', 'node build.js > out.txt'], resolveBin),
        ['sh', '-c', 'node build.js > out.txt'],
    );
    deepStrictEqual(
        resolveLifecycleCommandArgv(['./node-gyp', 'rebuild'], resolveBin),
        ['./node-gyp', 'rebuild'],
    );
});

Deno.test('cts lifecycle: executes && || ; with shell-compatible short-circuiting', async () => {
    const calls: string[] = [];
    const run = (codes: Record<string, number>) => {
        calls.length = 0;
        return (command: LifecycleCommand): Promise<number> => {
            const name = command.argv[0] ?? '';
            calls.push(name);
            return Promise.resolve(codes[name] ?? 0);
        };
    };

    strictEqual(await runLifecyclePlan([
        { argv: ['prebuild'], op: '||' },
        { argv: ['node-gyp'] },
    ], run({ prebuild: 1, 'node-gyp': 0 })), 0);
    deepStrictEqual(calls, ['prebuild', 'node-gyp']);

    strictEqual(await runLifecyclePlan([
        { argv: ['prebuild'], op: '||' },
        { argv: ['node-gyp'] },
    ], run({ prebuild: 0, 'node-gyp': 1 })), 0);
    deepStrictEqual(calls, ['prebuild']);

    strictEqual(await runLifecyclePlan([
        { argv: ['prepare'], op: '&&' },
        { argv: ['build'] },
    ], run({ prepare: 1, build: 0 })), 1);
    deepStrictEqual(calls, ['prepare']);

    strictEqual(await runLifecyclePlan([
        { argv: ['cleanup'], op: ';' },
        { argv: ['build'] },
    ], run({ cleanup: 1, build: 0 })), 0);
    deepStrictEqual(calls, ['cleanup', 'build']);

    // Failed node + || exit 0 → overall 0 without spawning exit.
    calls.length = 0;
    strictEqual(await runLifecyclePlan([
        { argv: ['prebuild'], op: '||' },
        { argv: ['exit', '0'] },
    ], run({ prebuild: 1 })), 0);
    deepStrictEqual(calls, ['prebuild']);

    strictEqual(await runLifecyclePlan([
        { argv: ['false'], op: '&&' },
        { argv: ['skipped'], op: '||' },
        { argv: ['fallback'] },
    ], run({ skipped: 0, fallback: 0 })), 0);
    deepStrictEqual(calls, ['fallback']);

    strictEqual(await runLifecyclePlan([
        { argv: ['true'], op: '||' },
        { argv: ['skipped'], op: '&&' },
        { argv: ['required'] },
    ], run({ skipped: 1, required: 0 })), 0);
    deepStrictEqual(calls, ['required']);

    strictEqual(await runLifecyclePlan([
        { argv: ['exit', '1'], op: '||' },
        { argv: ['must-not-run'] },
    ], run({ 'must-not-run': 0 })), 1);
    deepStrictEqual(calls, []);
});

// Session state: cd/export apply before spawn; failed cd blocks && next.
Deno.test('cts lifecycle: runLifecyclePlan carries cwd/env and short-circuits failed cd', async () => {
    return withPosixTempDir('lc-session-carry', async (root) => {
        const sub = joinPaths(root, 'pkg');
        mkdirSync(join(sub), { recursive: true });
        const session: LifecycleSession = { cwd: root, env: { FOO: '0' } };
        const seen: Array<{ argv0: string; cwd: string; foo?: string }> = [];

        const spawn = async (command: LifecycleCommand, sess: LifecycleSession): Promise<number> => {
            seen.push({ argv0: command.argv[0] ?? '', cwd: sess.cwd, foo: sess.env.FOO });
            return 0;
        };

        const plan = planLifecycleScript('cd pkg && export FOO=bar && node install.js', {
            exePath: '/bin/cno',
            shell: 'sh',
            shellArg: '-c',
        });
        strictEqual(await runLifecyclePlan(plan, spawn, session), 0);
        deepStrictEqual(seen, [
            { argv0: '/bin/cno', cwd: normalizePath(sub), foo: 'bar' },
        ]);
        strictEqual(session.cwd, normalizePath(sub));
        strictEqual(session.env.FOO, 'bar');

        // failed cd → && does not run next
        seen.length = 0;
        const bad = planLifecycleScript('cd missing-dir-xyz && node install.js', {
            exePath: '/bin/cno',
            shell: 'sh',
            shellArg: '-c',
        });
        const sess2: LifecycleSession = { cwd: root, env: {} };
        strictEqual(await runLifecyclePlan(bad, spawn, sess2), 1);
        deepStrictEqual(seen, []);
        strictEqual(sess2.cwd, root);

        // || export after failure still runs export
        const sess3: LifecycleSession = { cwd: root, env: {} };
        strictEqual(await runLifecyclePlan([
            { argv: ['false'], op: '||' },
            { argv: ['export', 'Z=1'] },
        ], spawn, sess3), 0);
        strictEqual(sess3.env.Z, '1');
    });
});

Deno.test('cts shell: bin resolvers distinguish direct scripts, native binaries and npm wrappers', () => {
    return withPosixTempDir('bin-entry-resolution', (root) => {
        const script = joinPaths(root, 'cli.js');
        writeFileSync(script, '#!/usr/bin/env node\nconsole.log("ok");\n');
        strictEqual(resolveUnixBinEntry(script), script);

        const elf = joinPaths(root, 'opencode.exe');
        // Minimal ELF magic + padding (not a real executable).
        const buf = new Uint8Array(4096);
        buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
        writeFileSync(elf, buf);
        const t0 = Date.now();
        strictEqual(resolveUnixBinEntry(elf), null);
        ok(Date.now() - t0 < 500, 'must not fully read native binary');

        const unixShim = joinPaths(root, 'node_modules', '.bin', 'tool');
        const winShim = joinPaths(root, 'node_modules', '.bin', 'tool.cmd');
        const entry = joinPaths(root, 'node_modules', 'tool', 'bin', 'tool.js');
        mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
        mkdirSync(join(root, 'node_modules', 'tool', 'bin'), { recursive: true });
        writeFileSync(entry, 'console.log("tool");\n');
        writeFileSync(unixShim, [
            '#!/bin/sh',
            'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
            'exec "$basedir/../tool/bin/tool.js" "$@"',
            '',
        ].join('\n'));
        writeFileSync(winShim, '@ECHO off\r\n"%dp0%\\..\\tool\\bin\\tool.js" %*\r\n');
        strictEqual(resolveUnixBinEntry(unixShim), normalizePath(entry));
        strictEqual(resolveWinBinEntry(winShim), normalizePath(entry));

        const resolver = new BinResolver();
        const interpreter = joinPaths(root, 'node_modules', '.bin', 'node');
        writeFileSync(interpreter, '#!/usr/bin/env bun\n');
        writeFileSync(unixShim, '#!/bin/sh\nexec "$basedir/node" "$basedir/../tool/bin/tool.js" "$@"\n');
        const nodeTool = resolver.resolveEntry(unixShim);
        strictEqual(nodeTool.entry, entry);
        strictEqual(nodeTool.bun, undefined);

        const relative = '../tool/bin/entry 100%.tsx';
        const tsx = joinPaths(root, 'node_modules', 'tool', 'bin', 'entry 100%.tsx');
        writeFileSync(tsx, '#!/usr/bin/env -S bun\nexport {};\n');
        for (const target of [`"$basedir/${relative}"`, `"$basedir_abs"/'${relative}'`]) {
            writeFileSync(unixShim, `#!/bin/sh\nexec "$basedir/node" ${target} "$@"\n`);
            const resolved = resolver.resolveEntry(unixShim);
            strictEqual(resolved.entry, tsx);
            strictEqual(resolved.bun, true);
        }
        const generated = createWinBinShim(tsx, relative);
        ok(generated.includes(' bun run "%~dp0..\\tool\\bin\\entry 100%%.tsx" %*'));
        for (const shim of [
            generated,
            '"%_prog%" "%dp0%\\..\\tool\\bin\\entry 100%%.tsx" %*',
            'node "%_basedir%\\..\\tool\\bin\\entry 100%%.tsx" %*',
            '@"%~dp0node" "%~dp0"..\\tool\\bin\\"entry 100%%.tsx" %*',
        ]) {
            writeFileSync(winShim, shim);
            const resolved = resolver.resolveEntry(winShim);
            strictEqual(resolved.entry, tsx);
            strictEqual(resolved.bun, true);
            strictEqual(resolved.fallback, false);
        }
        writeFileSync(winShim, 'node "%~dp0..\\tool\\bin\\tool.js.map" %*');
        strictEqual(resolveWinBinEntry(winShim), null);
        const extensionless = joinPaths(root, 'node_modules', 'tool', 'bin', 'node');
        writeFileSync(extensionless, '#!/usr/bin/env node\n');
        writeFileSync(unixShim, `#!/bin/sh\nexec "$basedir/node" "$basedir_win"/'../tool/bin/node' "$@"\n`);
        strictEqual(resolveUnixBinEntry(unixShim), extensionless);
        const nodeShim = createWinBinShim(extensionless, '../tool/bin/node');
        ok(nodeShim.includes(' --ext=js run "%~dp0..\\tool\\bin\\node" %*'));
        writeFileSync(winShim, nodeShim);
        strictEqual(resolveWinBinEntry(winShim), extensionless);

        writeFileSync(winShim, createWinBinShim(elf, '../../opencode.exe'));
        strictEqual(resolver.resolveEntry(winShim).fallback, true);
        const native = joinPaths(root, 'node_modules', 'tool', 'bin', 'native tool.exe');
        writeFileSync(native, 'MZ"$basedir/../tool/bin/tool.js"');
        const nativeShim = createWinBinShim(native, '../tool/bin/native tool.exe');
        ok(nativeShim.endsWith('\r\n"%~dp0..\\tool\\bin\\native tool.exe" %*\r\n'));
        writeFileSync(winShim, nativeShim);
        writeFileSync(unixShim, '#!/bin/sh\nexec "$basedir/node" "$basedir/../tool/bin/native tool.exe" "$@"\n');
        strictEqual(resolveUnixBinEntry(unixShim), null);
        strictEqual(resolver.resolveEntry(winShim).fallback, true);
        strictEqual(resolver.resolveEntry(native).fallback, true);
    });
});

for (const fixture of [
    {
        name: 'appends extra args without expansion', task: 'echo', command: 'echo 1 > args.txt',
        args: ['$(echo 5)', 'two words'], code: 0, file: 'args.txt', text: '1 $(echo 5) two words\n',
    },
    {
        name: 'supports platform shell pipelines', task: 'pipe', command: 'printf shell-ok | cat > shell-out.txt',
        args: [], code: 0, file: 'shell-out.txt', text: 'shell-ok',
    },
    {
        name: 'propagates exit codes and unknown tasks fail', task: 'fail5', command: 'printf "10\\n" && exit 5',
        args: [], code: 5, checkMissing: true,
    },
]) {
    Deno.test({
        name: `cts task: shell fallback ${fixture.name}`,
        ignore: Deno.build.os === 'windows',
        async fn() {
            await withTaskLock('task-shell-fallback', async (root, lock) => {
                writeFileSync(join(root, 'deno.json'), JSON.stringify({ tasks: { [fixture.task]: fixture.command } }));
                const loaded = loadTasks(root, lock);
                ok(loaded);
                strictEqual(await loaded.runner.run(fixture.task, fixture.args), fixture.code);
                if (fixture.file) strictEqual(readFileSync(join(root, fixture.file), 'utf8'), fixture.text);
                if (fixture.checkMissing) strictEqual(await loaded.runner.run('missing'), 1);
            });
        },
    });
}

/**
 * Pre/post lifecycle ordering is a task-runner semantic, not a shell one: npm
 * package scripts run pre<name>/post<name>, deno.json tasks do not. Oracle
 * (2026-08-03): real Deno 2.9.3 on Windows runs only `test` for a deno.json
 * task that also defines pretest/posttest, confirming the second half.
 *
 * Only the fixture needed POSIX: `echo x >> f` depends on sh redirection and
 * LF line endings. Using `node -e` (rewritten by the task command parser) keeps
 * the fixture portable, so this now runs on Windows too.
 */
const appendLine = (word: string) =>
    `node -e "require('node:fs').appendFileSync('order.txt','${word}\\n')"`;

Deno.test({
    name: 'cts task: package scripts run pre/post but deno tasks do not',
    async fn() {
        const cases: [string, string, string, string][] = [
            ['task-package-prepost', 'package.json', 'scripts', 'pre\ntest\npost\n'],
            ['task-deno-no-prepost', 'deno.json', 'tasks', 'test\n'],
        ];
        for (const [prefix, file, field, expected] of cases) {
            await withTaskLock(prefix, async (root, lock) => {
                writeFileSync(join(root, file), JSON.stringify({
                    [field]: {
                        pretest: appendLine('pre'),
                        test: appendLine('test'),
                        posttest: appendLine('post'),
                    },
                }));

                const loaded = loadTasks(root, lock);
                ok(loaded);
                strictEqual(await loaded.runner.run('test'), 0);
                strictEqual(readFileSync(join(root, 'order.txt'), 'utf8'), expected);
            });
        }
    },
});

Deno.test({
    name: 'cts task: package scripts expose npm env and run node through cno',
    ignore: Deno.build.os === 'windows',
    async fn() {
        await withTaskLock('task-package-npm-env', async (root, lock) => {
            writeFileSync(join(root, 'probe.cjs'), `
                const { appendFileSync } = require('node:fs');
                const env = process.env;
                appendFileSync('events.jsonl', JSON.stringify({
                    argv: process.argv.slice(2),
                    execPath: process.execPath,
                    event: env.npm_lifecycle_event,
                    script: env.npm_lifecycle_script,
                    packageJson: env.npm_package_json,
                    packageName: env.npm_package_name,
                    packageVersion: env.npm_package_version,
                    configEnabled: env.npm_package_config_enabled,
                    configNested: env.npm_package_config_nested_value,
                    command: env.npm_command,
                    exec: env.npm_execpath,
                    nodeExec: env.npm_node_execpath,
                    userAgent: env.npm_config_user_agent,
                }) + '\\n');
            `);
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                name: 'task-env-probe',
                version: '1.2.3',
                config: { enabled: false, nested: { value: 2 } },
                scripts: {
                    preprobe: 'node probe.cjs pre',
                    probe: 'node probe.cjs main',
                    postprobe: 'node probe.cjs post',
                },
            }));

            const loaded = loadTasks(root, lock);
            ok(loaded);
            strictEqual(await loaded.runner.run('probe', ['extra arg']), 0);
            const events = readFileSync(join(root, 'events.jsonl'), 'utf8')
                .trim().split('\n').map((line) => JSON.parse(line));
            deepStrictEqual(events.map((event) => event.event), ['preprobe', 'probe', 'postprobe']);
            deepStrictEqual(events.map((event) => event.argv), [['pre'], ['main', 'extra arg'], ['post']]);
            const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
            for (const event of events) {
                strictEqual(event.execPath.replace(/ \(deleted\)$/, ''), execPath);
                strictEqual(event.packageJson, joinPaths(root, 'package.json'));
                strictEqual(event.packageName, 'task-env-probe');
                strictEqual(event.packageVersion, '1.2.3');
                strictEqual(event.configEnabled, 'false');
                strictEqual(event.configNested, '2');
                strictEqual(event.command, 'run-script');
                strictEqual(event.exec.replace(/ \(deleted\)$/, ''), execPath);
                strictEqual(event.nodeExec.replace(/ \(deleted\)$/, ''), execPath);
                ok(String(event.userAgent).startsWith('cno/'), String(event.userAgent));
            }
            deepStrictEqual(events.map((event) => event.script), [
                'node probe.cjs pre',
                'node probe.cjs main',
                'node probe.cjs post',
            ]);
        });
    },
});

Deno.test({
    name: 'cts task: command parsing resolves node and deno to cno',
    async fn() {
        await withTaskLock('task-runtime-resolution', async (root, lock) => {
            writeFileSync(join(root, 'probe.cjs'), `
                const { appendFileSync } = require('node:fs');
                appendFileSync('runtime.jsonl', JSON.stringify({
                    tag: process.argv[2],
                    execPath: process.execPath,
                    foo: process.env.FOO,
                    special: [process.env.__proto__ ?? null, process.env.constructor ?? null, process.env.toString ?? null],
                }) + '\\n');
            `);
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    probe: 'unset __proto__ constructor toString && export __proto__=task-proto constructor=task-constructor toString=task-string && ' +
                        'node probe.cjs assigned-node && deno run probe.cjs assigned-deno && ' +
                        'unset __proto__ constructor toString && node probe.cjs unset',
                    serveHelp: 'deno serve --help',
                },
            }));

            const loaded = loadTasks(root, lock);
            ok(loaded);
            strictEqual(await loaded.runner.run('probe'), 0);
            const events = readFileSync(join(root, 'runtime.jsonl'), 'utf8')
                .trim().split('\n').map((line) => JSON.parse(line));
            deepStrictEqual(events.map((event) => event.tag), ['assigned-node', 'assigned-deno', 'unset']);
            const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
            for (const event of events) strictEqual(event.execPath.replace(/ \(deleted\)$/, ''), execPath);
            strictEqual(events[0].foo, undefined);
            strictEqual(events[1].foo, undefined);
            deepStrictEqual(events.map(event => event.special), [
                ['task-proto', 'task-constructor', 'task-string'],
                ['task-proto', 'task-constructor', 'task-string'],
                [null, null, null],
            ]);
            strictEqual(await loaded.runner.run('serveHelp'), 0);

            const cacheDir = joinPaths(root, 'tool-cache');
            const nested = joinPaths(root, 'nested');
            const toolName = `cno-task-cache-tool-${Deno.pid}`;
            mkdirSync(nested);
            writeFileSync(join(root, 'task-alias.ts'), 'export const taskAliasMarker = \"project-config\";\n');
            mkdirSync(join(cacheDir, 'node', 'path'), { recursive: true });
            writeFileSync(join(cacheDir, 'node', 'path', 'index.ts'), 'export const taskCacheMarker = "selected-cache";\n');
            await writeCachedNpmPackage(cacheDir, toolName, '1.0.0', {
                bin: { [toolName]: './cli.js' },
            }, {
                'cli.js': 'import { taskCacheMarker } from "node:path"; import { taskAliasMarker } from "task-config-alias"; console.log(JSON.stringify({ taskCacheMarker, taskAliasMarker }));\n',
            });
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                devDependencies: { 'aliased-task-tool': `npm:${toolName}@^1.0.0` },
            }));
            writeFileSync(join(nested, 'cache-probe.mjs'), `
                import { taskCacheMarker } from 'node:path';
                console.log(JSON.stringify({
                    marker: taskCacheMarker, tag: Deno.args[0],
                    cwd: Deno.cwd(), execPath: Deno.execPath(),
                }));
            `);
            writeFileSync(join(root, 'deno.json'), JSON.stringify({ tasks: {
                cacheTool: toolName,
                cacheSession: `cd nested && ${toolName} && node cache-probe.mjs node && deno run cache-probe.mjs deno`,
            }, imports: { 'task-config-alias': './task-alias.ts' } }));
            const taskName = Deno.build.os === 'windows' ? 'cacheTool' : 'cacheSession';
            for (const args of [
                ['--no-lock', '--cached-only', '--cache-dir=../tool-cache', 'task', taskName],
                ['--no-lock', '--cached-only', '--cache-dir=../wrong-cache', 'run', '--cache-dir=../tool-cache', taskName],
            ]) {
                const result = await runCnoTask(args, nested, {
                    CTS_CACHE_DIR: joinPaths(root, 'env-cache'),
                    NODE_OPTIONS: '',
                });
                strictEqual(result.code, 0, result.stderr);
                const [binLine, ...sessionLines] = result.stdout.trim().split(/\r?\n/);
                deepStrictEqual(JSON.parse(binLine!), { taskCacheMarker: 'selected-cache', taskAliasMarker: 'project-config' });
                const sessionEvents = sessionLines.map(line => JSON.parse(line));
                deepStrictEqual(sessionEvents.map(event => event.tag), Deno.build.os === 'windows' ? [] : ['node', 'deno']);
                for (const event of sessionEvents) {
                    strictEqual(event.marker, 'selected-cache');
                    strictEqual(normalizePath(event.cwd), nested);
                    strictEqual(event.execPath.replace(/ \(deleted\)$/, ''), execPath);
                }
            }
        });
    },
});

/**
 * Diamond dedup and cycle rejection are graph semantics in the task runner,
 * independent of the shell. The gate existed only because the fixture used
 * `echo x >> order.txt`. `appendLine` (node -e, rewritten by the task parser) is
 * portable, so this runs on Windows too.
 */
Deno.test({
    name: 'cts task: dependencies dedupe diamond graphs and reject cycles',
    async fn() {
        await withTaskLock('task-diamond-deps', async (root, lock) => {
            writeFileSync(join(root, 'deno.jsonc'), `{
                // a depends on b and c; both depend on d, which should run once.
                "tasks": {
                    "a": { "command": ${JSON.stringify(appendLine('a'))}, "dependencies": ["b", "c"] },
                    "b": { "command": ${JSON.stringify(appendLine('b'))}, "dependencies": ["d"] },
                    "c": { "command": ${JSON.stringify(appendLine('c'))}, "dependencies": ["d"] },
                    "d": ${JSON.stringify(appendLine('d'))}
                }
            }`);

            const loaded = loadTasks(root, lock);
            ok(loaded);
            strictEqual(await loaded.runner.run('a'), 0);
            strictEqual(readFileSync(join(root, 'order.txt'), 'utf8'), 'd\nb\nc\na\n');
        });

        await withTaskLock('task-cycle-deps', async (root, lock) => {
            writeFileSync(join(root, 'deno.jsonc'), `{
                "tasks": {
                    "a": { "command": ${JSON.stringify(appendLine('a'))}, "dependencies": ["a"] }
                }
            }`);

            const loaded = loadTasks(root, lock);
            ok(loaded);
            strictEqual(await loaded.runner.run('a'), 1);
        });
    },
});

Deno.test({
    name: 'cts task: shell quoting globs boolean lists and session state match Deno',
    ignore: Deno.build.os === 'windows',
    fn() {
        return withPosixTempDir('task-shell-semantics', async (root) => {
            writeFileSync(join(root, 'a.txt'), '');
            writeFileSync(join(root, 'b.txt'), '');
            mkdirSync(join(root, 'nested'));
            const backslashDir = join(root, String.raw`data\set`);
            mkdirSync(backslashDir);
            mkdirSync(join(root, 'data', 'set'), { recursive: true });
            const sessionProbe = `
                console.log(JSON.stringify({
                    tag: Deno.args[0], cwd: Deno.cwd(), execPath: Deno.execPath(),
                    value: Deno.env.get('CNO_TASK_EXPORTED') ?? null,
                    inherited: Deno.env.get('CNO_TASK_INHERITED') ?? null,
                }));
            `;
            writeFileSync(join(root, 'session-probe.cjs'), sessionProbe);
            writeFileSync(join(root, 'nested', 'session-probe.cjs'), sessionProbe);
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    quotes: 'printf "<%s>\\n" "$FOO" \'$FOO\'',
                    glob: 'printf "<%s>\\n" *.txt',
                    fallback: 'false && echo BAD || echo GOOD',
                    sequence: 'false && echo BAD ; echo GOOD',
                    cwd: 'cd nested && node session-probe.cjs cwd',
                    failedCd: 'cd missing && node session-probe.cjs unexpected',
                    state: 'export CNO_TASK_EXPORTED=updated && node session-probe.cjs exported && unset CNO_TASK_INHERITED && node session-probe.cjs unset',
                    literal: "export CNO_TASK_EXPORTED='$VALUE`literal' && node session-probe.cjs literal",
                    exit: 'exit 7 ; node session-probe.cjs unexpected',
                    bareExit: 'false && true ; exit ; node session-probe.cjs unexpected',
                    unsupported: 'set -e ; false ; node session-probe.cjs unexpected',
                    extraArgs: 'cd',
                    quotedReserved: "true && 'if'",
                    backslashCwd: String.raw`cd 'data\set' && /bin/pwd`,
                },
            }));

            const quotes = await runCnoTask(['task', '-q', 'quotes'], root, { FOO: 'VALUE' });
            strictEqual(quotes.code, 0, quotes.stderr);
            strictEqual(quotes.stdout, '<VALUE>\n<$FOO>\n');

            const glob = await runCnoTask(['task', '-q', 'glob'], root);
            strictEqual(glob.code, 0, glob.stderr);
            deepStrictEqual(glob.stdout.trim().split('\n').sort(), ['<a.txt>', '<b.txt>']);

            const fallback = await runCnoTask(['task', '-q', 'fallback'], root);
            strictEqual(fallback.code, 0, fallback.stderr);
            strictEqual(fallback.stdout, 'GOOD\n');

            const sequence = await runCnoTask(['task', '-q', 'sequence'], root);
            strictEqual(sequence.code, 0, sequence.stderr);
            strictEqual(sequence.stdout, 'GOOD\n');

            const changedCwd = await runCnoTask(['--no-lock', 'task', '-q', 'cwd'], root);
            strictEqual(changedCwd.code, 0, changedCwd.stderr);
            const cwdEvent = JSON.parse(changedCwd.stdout);
            strictEqual(cwdEvent.tag, 'cwd');
            strictEqual(normalizePath(cwdEvent.cwd), joinPaths(root, 'nested'));
            strictEqual(cwdEvent.execPath.replace(/ \(deleted\)$/, ''), Deno.execPath().replace(/ \(deleted\)$/, ''));

            const backslashCwd = await runCnoTask(['--no-lock', 'task', '-q', 'backslashCwd'], root, { CDPATH: '' });
            strictEqual(backslashCwd.code, 0, backslashCwd.stderr);
            strictEqual(backslashCwd.stdout.trim(), backslashDir);

            const failedCd = await runCnoTask(['--no-lock', 'task', '-q', 'failedCd'], root);
            ok(failedCd.code !== 0, failedCd.stderr);
            strictEqual(failedCd.stdout, '');

            const state = await runCnoTask(['--no-lock', 'task', '-q', 'state'], root, {
                CNO_TASK_EXPORTED: 'original', CNO_TASK_INHERITED: 'parent',
            });
            strictEqual(state.code, 0, state.stderr);
            deepStrictEqual(state.stdout.trim().split(/\r?\n/).map(line => {
                const event = JSON.parse(line);
                return { tag: event.tag, value: event.value, inherited: event.inherited };
            }), [
                { tag: 'exported', value: 'updated', inherited: 'parent' },
                { tag: 'unset', value: 'updated', inherited: null },
            ]);

            const literal = await runCnoTask(['--no-lock', 'task', '-q', 'literal'], root, { VALUE: 'expanded' });
            strictEqual(literal.code, 0, literal.stderr);
            strictEqual(JSON.parse(literal.stdout).value, '$VALUE`literal');

            for (const [name, code] of [['exit', 7], ['bareExit', 1], ['unsupported', 1]] as const) {
                const exited = await runCnoTask(['--no-lock', 'task', '-q', name], root);
                strictEqual(exited.code, code, exited.stderr);
                strictEqual(exited.stdout, '');
            }
            const extraArgs = await runCnoTask(['--no-lock', 'task', '-q', 'extraArgs', '-P'], root, {
                HOME: root, CDPATH: '',
            });
            strictEqual(extraArgs.code, 0, extraArgs.stderr);

            const quotedReserved = await runCnoTask(['--no-lock', 'task', '-q', 'quotedReserved'], root);
            strictEqual(quotedReserved.code, 127, quotedReserved.stderr);
            strictEqual(quotedReserved.stdout, '');
        });
    },
});

Deno.test({
    name: 'cts task: Windows internal shell preserves quotes, state, pipelines and redirects',
    ignore: Deno.build.os !== 'windows',
    fn() {
        return withPosixTempDir('task-windows-internal-shell', async (root) => {
            mkdirSync(join(root, 'nested'));
            writeFileSync(join(root, 'stdin.cjs'),
                "process.stdin.setEncoding('utf8');let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>console.log('got:'+s.trim()));");
            writeFileSync(join(root, 'env.cjs'),
                "console.log([process.env.ONCE ?? '', process.env.KEEP ?? ''].join(':'));");
            writeFileSync(join(root, 'session-probe.cjs'),
                "console.log(JSON.stringify({ cwd: Deno.cwd(), tag: Deno.args[0] }));");
            writeFileSync(join(root, 'special-env.cjs'),
                'console.log(JSON.stringify([process.env.__proto__ ?? null, process.env.constructor ?? null, process.env.toString ?? null]));');
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    quotes: `echo "quoted $FOO" '$FOO'`,
                    logic: 'false && echo BAD || echo GOOD',
                    redirect: 'echo one > out.txt ; echo two >> out.txt',
                    redirectFailure: 'echo lost > absent/output.txt || echo RECOVERED ; echo AFTER',
                    redirectedPipe: 'echo hidden > redirected.txt | node stdin.cjs',
                    failedRedirectedPipe: 'echo hidden > absent/output.txt | node stdin.cjs',
                    assignmentRedirect: 'KEEP=assigned > assigned.txt ; node env.cjs',
                    emptyRedirect: '> empty.txt',
                    failedAssignmentRedirect: 'KEEP=lost > absent/output.txt || node env.cjs',
                    pipe: 'echo value | node stdin.cjs',
                    pipeExit: 'echo value | exit 7 ; echo AFTER',
                    pipeExitStatus: 'false ; true | exit || echo RECOVERED',
                    pipeState: 'cd nested | node session-probe.cjs pipe-cwd',
                    pipeEnv: 'export KEEP=changed | echo value ; node env.cjs',
                    exit: 'exit 7 ; echo BAD',
                    scopedEnv: 'ONCE=one node env.cjs ; node env.cjs',
                    specialEnv: 'unset __proto__ constructor toString ; __proto__=temporary node special-env.cjs ; ' +
                        'node special-env.cjs ; __proto__=persisted ; node special-env.cjs ; ' +
                        'unset __proto__ ; echo "$__proto__" "$constructor" "$toString"',
                    state: 'cd nested ; export KEEP=yes ; node ../env.cjs ; pwd',
                    multiline: [
                        '# heading && echo BAD',
                        'echo first # ignored && echo BAD',
                        '',
                        'echo con\\',
                        'tinued && # continue && echo BAD',
                        '# ignored || echo BAD',
                        'echo value | # pipe && echo BAD',
                        'node stdin.cjs',
                        'false || # fallback',
                        'echo "quo\\',
                        'ted" word#tail \\#escaped;',
                        '',
                    ].join('\r\n'),
                },
            }));

            const quotes = await runCnoTask(['task', '-q', 'quotes'], root, { FOO: 'VALUE' });
            strictEqual(quotes.code, 0, quotes.stderr);
            strictEqual(quotes.stdout, 'quoted VALUE $FOO\n');

            const logic = await runCnoTask(['task', '-q', 'logic'], root);
            strictEqual(logic.code, 0, logic.stderr);
            strictEqual(logic.stdout, 'GOOD\n');

            const redirect = await runCnoTask(['task', '-q', 'redirect'], root);
            strictEqual(redirect.code, 0, redirect.stderr);
            strictEqual(readFileSync(join(root, 'out.txt'), 'utf8'), 'one\ntwo\n');

            const redirectFailure = await runCnoTask(['task', '-q', 'redirectFailure'], root);
            strictEqual(redirectFailure.code, 0, redirectFailure.stderr);
            strictEqual(redirectFailure.stdout, 'RECOVERED\nAFTER\n');
            ok(redirectFailure.stderr.includes('Command failed'), redirectFailure.stderr);

            const redirectedPipe = await runCnoTask(['task', '-q', 'redirectedPipe'], root);
            strictEqual(redirectedPipe.code, 0, redirectedPipe.stderr);
            strictEqual(redirectedPipe.stdout, 'got:\n');
            strictEqual(readFileSync(join(root, 'redirected.txt'), 'utf8'), 'hidden\n');

            const failedRedirectedPipe = await runCnoTask(['task', '-q', 'failedRedirectedPipe'], root);
            strictEqual(failedRedirectedPipe.code, 0, failedRedirectedPipe.stderr);
            strictEqual(failedRedirectedPipe.stdout, 'got:\n');

            const assignmentRedirect = await runCnoTask(['task', '-q', 'assignmentRedirect'], root);
            strictEqual(assignmentRedirect.code, 0, assignmentRedirect.stderr);
            strictEqual(assignmentRedirect.stdout, ':assigned\n');
            strictEqual(readFileSync(join(root, 'assigned.txt'), 'utf8'), '');

            const emptyRedirect = await runCnoTask(['task', '-q', 'emptyRedirect'], root);
            strictEqual(emptyRedirect.code, 0, emptyRedirect.stderr);
            strictEqual(emptyRedirect.stdout, '');
            strictEqual(readFileSync(join(root, 'empty.txt'), 'utf8'), '');

            const failedAssignmentRedirect = await runCnoTask(['task', '-q', 'failedAssignmentRedirect'], root);
            strictEqual(failedAssignmentRedirect.code, 0, failedAssignmentRedirect.stderr);
            strictEqual(failedAssignmentRedirect.stdout, ':\n');

            const pipe = await runCnoTask(['task', '-q', 'pipe'], root);
            strictEqual(pipe.code, 0, pipe.stderr);
            strictEqual(pipe.stdout, 'got:value\n');

            const pipeExit = await runCnoTask(['task', '-q', 'pipeExit'], root);
            strictEqual(pipeExit.code, 0, pipeExit.stderr);
            strictEqual(pipeExit.stdout, 'AFTER\n');

            const pipeExitStatus = await runCnoTask(['task', '-q', 'pipeExitStatus'], root);
            strictEqual(pipeExitStatus.code, 0, pipeExitStatus.stderr);
            strictEqual(pipeExitStatus.stdout, 'RECOVERED\n');

            const pipeState = await runCnoTask(['task', '-q', 'pipeState'], root);
            strictEqual(pipeState.code, 0, pipeState.stderr);
            const pipeStateEvent = JSON.parse(pipeState.stdout);
            strictEqual(pipeStateEvent.tag, 'pipe-cwd');
            strictEqual(normalizePath(pipeStateEvent.cwd), normalizePath(root));

            const pipeEnv = await runCnoTask(['task', '-q', 'pipeEnv'], root);
            strictEqual(pipeEnv.code, 0, pipeEnv.stderr);
            strictEqual(pipeEnv.stdout, 'value\n:\n');

            const exit = await runCnoTask(['task', '-q', 'exit'], root);
            strictEqual(exit.code, 7, exit.stderr);
            strictEqual(exit.stdout, '');

            const scopedEnv = await runCnoTask(['task', '-q', 'scopedEnv'], root);
            strictEqual(scopedEnv.code, 0, scopedEnv.stderr);
            strictEqual(scopedEnv.stdout, 'one:\n:\n');

            const specialEnv = await runCnoTask(['task', '-q', 'specialEnv'], root);
            strictEqual(specialEnv.code, 0, specialEnv.stderr);
            strictEqual(specialEnv.stdout,
                '["temporary",null,null]\n[null,null,null]\n["persisted",null,null]\n  \n');

            const state = await runCnoTask(['task', '-q', 'state'], root);
            strictEqual(state.code, 0, state.stderr);
            strictEqual(state.stdout, `:yes\n${normalizePath(joinPaths(root, 'nested'))}\n`);

            const multiline = await runCnoTask(['task', '-q', 'multiline'], root);
            strictEqual(multiline.code, 0, multiline.stderr);
            strictEqual(multiline.stdout, 'first\ncontinued\ngot:value\nquoted word#tail #escaped\n');
        });
    },
});

Deno.test({
    name: 'cts task: direct and shell forwarding preserve empty and escaped arguments',
    ignore: Deno.build.os === 'windows',
    fn() {
        return withPosixTempDir('task-deno-run-args', async (root) => {
            writeFileSync(join(root, 'args.ts'), 'console.log(JSON.stringify(Deno.args));\n');
            const executable = Deno.execPath().replace(/ \(deleted\)$/, '').replace(/'/g, "'\\''");
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    args: String.raw`deno run args.ts '' "" 'a\b'`,
                    whole: String.raw`deno run args.ts '' "" 'a\b' $FORWARDED`,
                    segment: String.raw`true && env TASK_FORWARD=ready '${executable}' run args.ts '' "" 'a\b'`,
                },
            }));

            const result = await runCnoTask(['task', '-q', 'args'], root);
            strictEqual(result.code, 0, result.stderr);
            deepStrictEqual(JSON.parse(result.stdout.trim()), ['', '', String.raw`a\b`]);
            const extra = ['', 'two words', "quote'and\"", '$VALUE', '%NAME%', '^&|<>', 'trailing\\'];
            for (const name of ['args', 'whole', 'segment']) {
                const forwarded = await runCnoTask(['task', '-q', name, ...extra], root, { FORWARDED: '' });
                strictEqual(forwarded.code, 0, forwarded.stderr);
                deepStrictEqual(JSON.parse(forwarded.stdout.trim()), ['', '', String.raw`a\b`, ...extra]);
            }
        });
    },
});

Deno.test({
    name: 'cts task: INIT_CWD defaults to invocation directory and preserves existing env',
    ignore: Deno.build.os === 'windows',
    async fn() {
        await withTaskLock('task-init-cwd', async (root, lock) => {
            const subdir = joinPaths(root, 'nested');
            mkdirSync(join(subdir), { recursive: true });
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    init: 'printf "$INIT_CWD" > init.txt',
                    pwd: 'pwd > pwd.txt',
                    override: {
                        command: 'printf "$INIT_CWD" > override.txt',
                        env: { INIT_CWD: 'TASK_ENV' },
                    },
                },
            }));

            const loaded = loadTasks(subdir, lock);
            ok(loaded);
            strictEqual(await loaded.runner.run('init'), 0);
            strictEqual(await loaded.runner.run('pwd'), 0);
            strictEqual(await loaded.runner.run('override'), 0);
            strictEqual(readFileSync(join(root, 'init.txt'), 'utf8'), subdir);
            strictEqual(normalizePath(readFileSync(join(root, 'pwd.txt'), 'utf8').trim()), root);
            strictEqual(readFileSync(join(root, 'override.txt'), 'utf8'), 'TASK_ENV');

            const previous = Deno.env.get('INIT_CWD');
            try {
                Deno.env.set('INIT_CWD', 'EXISTING_INIT');
                const inheritedTasks = loadTasks(subdir, lock);
                ok(inheritedTasks);
                strictEqual(await inheritedTasks.runner.run('init'), 0);
                strictEqual(readFileSync(join(root, 'init.txt'), 'utf8'), 'EXISTING_INIT');
            } finally {
                if (previous === undefined) Deno.env.delete('INIT_CWD');
                else Deno.env.set('INIT_CWD', previous);
            }
        });
    },
});

Deno.test({
    name: 'cts task cli: --config and --cwd split config lookup from execution cwd',
    ignore: Deno.build.os === 'windows',
    fn() {
        return withPosixTempDir('task-cli-cwd', async (root) => {
            const specDir = joinPaths(root, 'spec');
            mkdirSync(join(specDir), { recursive: true });
            writeFileSync(join(specDir, 'deno.json'), JSON.stringify({
                tasks: {
                    pwd: 'pwd',
                    init: 'printf "$INIT_CWD"',
                    fail5: 'printf "10\\n" && exit 5',
                },
            }));

            const configFile = join(specDir, 'deno.json');
            const config = JSON.parse(readFileSync(configFile, 'utf8'));
            config.imports = { 'run-config-alias': './run-config.ts' };
            writeFileSync(configFile, JSON.stringify(config));
            writeFileSync(join(specDir, 'run-config.ts'), 'export const value = "invocation-config";\n');
            writeFileSync(join(root, 'run-entry.ts'), 'import { value } from "run-config-alias"; console.log(value);\n');

            const pwd = await runCnoTask(['task', '-q', '--config', 'deno.json', '--cwd', '..', 'pwd'], specDir);
            strictEqual(pwd.code, 0, pwd.stderr);
            strictEqual(normalizePath(pwd.stdout.trim()), root);

            const runPwd = await runCnoTask(['run', '-q', '--config', 'deno.json', '--cwd', '..', 'pwd'], specDir);
            strictEqual(runPwd.code, 0, runPwd.stderr);
            strictEqual(normalizePath(runPwd.stdout.trim()), root);

            const runConfig = await runCnoTask(['run', '-q', '--config=deno.json', '--cwd=..', 'run-entry.ts'], specDir);
            strictEqual(runConfig.code, 0, runConfig.stderr);
            strictEqual(runConfig.stdout.trim(), 'invocation-config');

            const init = await runCnoTask(['task', '-q', '--config', 'deno.json', '--cwd', '..', 'init'], specDir);
            strictEqual(init.code, 0, init.stderr);
            strictEqual(normalizePath(init.stdout.trim()), specDir);

            const inherited = await runCnoTask(['task', '-q', '--config', 'deno.json', 'init'], specDir, { INIT_CWD: 'HELLO' });
            strictEqual(inherited.code, 0, inherited.stderr);
            strictEqual(inherited.stdout.trim(), 'HELLO');

            const fail = await runCnoTask(['task', '-q', '--config', 'deno.json', 'fail5'], specDir);
            strictEqual(fail.code, 5);
            ok(fail.stdout.includes('10'), fail.stdout);
        });
    },
});

Deno.test({
    name: 'cts task cli: terminal signals handled by the foreground task do not kill its parent',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-sigint-parent', async (root) => {
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: { hold: 'deno run -A child.ts' },
            }));
            writeFileSync(join(root, 'child.ts'), `
                let resolveInt = () => {};
                let resolveQuit = () => {};
                let resolveTstp = () => {};
                const interrupted = new Promise<void>((resolve) => { resolveInt = resolve; });
                const quit = new Promise<void>((resolve) => { resolveQuit = resolve; });
                const stopped = new Promise<void>((resolve) => { resolveTstp = resolve; });
                const onInt = () => { console.log('CHILD_INT'); resolveInt(); };
                const onQuit = () => { console.log('CHILD_QUIT'); resolveQuit(); };
                const onTstp = () => { console.log('CHILD_TSTP'); resolveTstp(); };
                Deno.addSignalListener('SIGINT', onInt);
                Deno.addSignalListener('SIGQUIT', onQuit);
                Deno.addSignalListener('SIGTSTP', onTstp);
                const keepAlive = setInterval(() => {}, 1_000);
                console.log('CHILD_READY');
                await interrupted;
                await quit;
                await stopped;
                clearInterval(keepAlive);
                Deno.removeSignalListener('SIGINT', onInt);
                Deno.removeSignalListener('SIGQUIT', onQuit);
                Deno.removeSignalListener('SIGTSTP', onTstp);
                await new Promise((resolve) => setTimeout(resolve, 50));
                console.log('CHILD_DONE');
            `);

            const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
            const command = [execPath, 'task', '-q', 'hold']
                .map((value) => `'${value.replaceAll("'", "'\\''")}'`)
                .join(' ');
            const child = new Deno.Command('script', {
                args: ['-qec', command, '/dev/null'],
                cwd: root,
                stdin: 'piped',
                stdout: 'piped',
                stderr: 'piped',
                env: { CTS_SILENT: 'true' },
            }).spawn();

            const writer = child.stdin.getWriter();
            const reader = child.stdout.getReader();
            const chunks: Uint8Array[] = [];
            let output = '';
            const decoder = new TextDecoder();
            const readyDeadline = Date.now() + 10_000;
            const readUntil = async (marker: string) => {
                while (!output.includes(marker)) {
                    const remaining = readyDeadline - Date.now();
                    ok(remaining > 0, `task child did not print ${marker}:\n${output}`);
                    const result = await Promise.race([
                        reader.read(),
                        new Promise<never>((_, reject) =>
                            setTimeout(() => reject(new Error(`task child ${marker} timeout`)), remaining)
                        ),
                    ]);
                    ok(!result.done, `task child exited before ${marker}:\n${output}`);
                    chunks.push(result.value);
                    output += decoder.decode(result.value, { stream: true });
                }
            };
            await readUntil('CHILD_READY');

            await writer.write(Uint8Array.of(3));
            await readUntil('CHILD_INT');
            await writer.write(Uint8Array.of(28));
            await readUntil('CHILD_QUIT');
            await writer.write(Uint8Array.of(26));
            await writer.close();
            while (true) {
                const result = await reader.read();
                if (result.done) break;
                chunks.push(result.value);
            }
            output = decodeUtf8(Uint8Array.from(chunks.flatMap((chunk) => [...chunk])));
            const stderr = await child.stderr.text();
            const status = await child.status;

            strictEqual(status.code, 0, stderr + output);
            ok(output.includes('CHILD_INT'), output);
            ok(output.includes('CHILD_QUIT'), output);
            ok(output.includes('CHILD_TSTP'), output);
            ok(output.includes('CHILD_DONE'), output);
        });
    },
});

Deno.test({
    name: 'cts task shell fallback: terminal signal status follows the leaf command',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-shell-signal', async (root) => {
            const caughtLeaf = join(root, 'caught.sh');
            const defaultLeaf = join(root, 'default.sh');
            const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
            writeFileSync(caughtLeaf, [
                "trap 'exit 0' HUP INT QUIT USR1 TERM TSTP TTIN TTOU IO",
                ': > "$1"',
                'while :; do sleep 1; done',
                '',
            ].join('\n'));
            writeFileSync(defaultLeaf, [
                ': > "$1"',
                'exec sleep 30',
                '',
            ].join('\n'));

            const runCase = async (
                name: string,
                signal: 'SIGHUP' | 'SIGINT' | 'SIGQUIT' | 'SIGUSR1' | 'SIGTERM' | 'SIGTSTP' | 'SIGTTIN' | 'SIGTTOU' | 'SIGIO',
                catches: boolean,
            ) => {
                const ready = join(root, `${name}.ready`);
                const leaf = catches ? caughtLeaf : defaultLeaf;
                const child = new Deno.Command('setsid', {
                    args: taskShellArgv(`sh ${quote(leaf)} ${quote(ready)}`),
                    cwd: root,
                    stdin: 'null',
                    stdout: 'null',
                    stderr: 'piped',
                }).spawn();
                const statusPromise = child.status;
                let settled = false;
                try {
                    const readyDeadline = Date.now() + 5_000;
                    while (!existsSync(ready)) {
                        ok(Date.now() < readyDeadline, `${name} leaf did not become ready`);
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    Deno.kill(-child.pid, signal);
                    const status = await Promise.race([
                        statusPromise,
                        new Promise<never>((_, reject) =>
                            setTimeout(() => reject(new Error(`${name} shell did not exit`)), 5_000)
                        ),
                    ]);
                    settled = true;
                    return { status, stderr: await child.stderr.text() };
                } finally {
                    if (!settled) {
                        try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                        await statusPromise.catch(() => {});
                    }
                }
            };

            for (const [name, signal, catches, expected] of [
                ['caught-int', 'SIGINT', true, 0],
                ['default-int', 'SIGINT', false, 130],
                ['caught-quit', 'SIGQUIT', true, 0],
                ['default-quit', 'SIGQUIT', false, 131],
                ['caught-tstp', 'SIGTSTP', true, 0],
                ['caught-ttin', 'SIGTTIN', true, 0],
                ['caught-ttou', 'SIGTTOU', true, 0],
            ] as const) {
                const { status, stderr } = await runCase(name, signal, catches);
                strictEqual(status.code, expected, `${name}: ${stderr}`);
                strictEqual(status.signal, null, `${name}: ${stderr}`);
            }
        });
    },
});

Deno.test({
    name: 'cts task child: preserves the runtime SIGPIPE disposition',
    ignore: Deno.build.os !== 'linux',
    async fn() {
        const sigpipeMask = 1n << 12n;
        const ignoredSignals = () => {
            const match = readFileSync('/proc/self/status', 'utf8').match(/^SigIgn:\s*([0-9a-f]+)$/m);
            ok(match?.[1], 'missing SigIgn in /proc/self/status');
            return BigInt(`0x${match[1]}`);
        };

        ok((ignoredSignals() & sigpipeMask) !== 0n, 'runtime must start with SIGPIPE ignored');
        await runTaskChild(['/bin/true'], Deno.env.toObject(), Deno.cwd());
        await new Promise((resolve) => setTimeout(resolve, 10));
        ok((ignoredSignals() & sigpipeMask) !== 0n, 'task child guard reset SIGPIPE to its default action');
    },
});

Deno.test('cts task child: cleanup failures do not replace a non-zero child status', async () => {
    const signals = import.meta.use('signals');
    const process = import.meta.use('process');
    const originalSignal = signals.signal;
    const originalSpawn = process.spawn;
    let closeCalls = 0;
    let closeIndex = 0;
    let closeErrors: unknown[] = [new Error('signal close failed')];
    try {
        Reflect.set(signals, 'signal', (signal: CModuleSignals.Signal) => ({
            signal,
            close() {
                closeCalls++;
                const error = closeErrors[Math.min(closeIndex++, closeErrors.length - 1)];
                throw error;
            },
            [Symbol.toStringTag]: 'Signal Handler',
        }));
        let exitCode = 7;
        Reflect.set(process, 'spawn', () => ({
            wait: async () => ({ exit_status: exitCode, term_signal: null }),
        }));

        strictEqual(await runTaskChild(['fake-child'], {}, '/tmp'), 7);
        ok(closeCalls > 0, 'the test must exercise signal guard cleanup');

        exitCode = 0;
        for (const firstError of [undefined, null]) {
            closeErrors = [firstError, new Error('later signal close failed')];
            closeIndex = 0;
            await rejects(runTaskChild(['fake-child'], {}, '/tmp'), (error) => {
                strictEqual(error, firstError,
                    'the first cleanup failure, including undefined/null, must be preserved');
                return true;
            });
        }
    } finally {
        Reflect.set(signals, 'signal', originalSignal);
        Reflect.set(process, 'spawn', originalSpawn);
    }
});

Deno.test({
    name: 'cts task child: caught process-group signals are decided by the leaf',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-child-signals', async (root) => {
            const leaf = join(root, 'leaf.sh');
            const runner = join(root, 'runner.ts');
            const taskModule = decodeURIComponent(new URL('../../src/tasks/index.ts', import.meta.url).pathname);
            writeFileSync(leaf, [
                "trap 'exit 0' INT QUIT TSTP TTIN TTOU",
                ': > "$1"',
                'while :; do sleep 1; done',
                '',
            ].join('\n'));
            writeFileSync(runner, `
            import { runTaskChild } from ${JSON.stringify(taskModule)};
            const os = import.meta.use('os');
            const code = await runTaskChild(
                ['sh', Deno.args[0], Deno.args[1]],
                os.environ(),
                Deno.cwd(),
            );
            Deno.exit(code);
        `);

            for (const signal of ['SIGINT', 'SIGQUIT', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU'] as const) {
                const ready = join(root, `${signal}.ready`);
                const child = new Deno.Command('setsid', {
                    args: [Deno.execPath(), 'run', runner, leaf, ready],
                    cwd: root,
                    stdin: 'null',
                    stdout: 'null',
                    stderr: 'piped',
                }).spawn();
                const statusPromise = child.status;
                let settled = false;
                try {
                    const readyDeadline = Date.now() + 5_000;
                    while (!existsSync(ready)) {
                        ok(Date.now() < readyDeadline, `${signal} leaf did not become ready`);
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    Deno.kill(-child.pid, signal);
                    const status = await Promise.race([
                        statusPromise,
                        new Promise<never>((_, reject) =>
                            setTimeout(() => reject(new Error(`${signal} task child did not exit`)), 5_000)
                        ),
                    ]);
                    settled = true;
                    strictEqual(status.code, 0, `${signal}: ${await child.stderr.text()}`);
                    strictEqual(status.signal, null, signal);
                } finally {
                    if (!settled) {
                        try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                        await statusPromise.catch(() => {});
                    }
                }
            }
        });
    },
});

Deno.test({
    name: 'cts task child: direct non-terminal signals are not swallowed by the parent guard',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-child-direct-signal', async (root) => {
            const leaf = join(root, 'leaf.sh');
            const runner = join(root, 'runner.ts');
            const taskModule = decodeURIComponent(new URL('../../src/tasks/index.ts', import.meta.url).pathname);
            writeFileSync(leaf, [
                ': > "$1"',
                'while :; do sleep 1; done',
                '',
            ].join('\n'));
            writeFileSync(runner, `
            import { runTaskChild } from ${JSON.stringify(taskModule)};
            const os = import.meta.use('os');
            const code = await runTaskChild(
                ['sh', Deno.args[0], Deno.args[1]],
                os.environ(),
                Deno.cwd(),
            );
            Deno.exit(code);
        `);

            for (const signal of ['SIGHUP', 'SIGUSR1', 'SIGTERM'] as const) {
                const pidFile = join(root, `${signal}.pid`);
                const child = new Deno.Command('setsid', {
                    args: [Deno.execPath(), 'run', runner, leaf, pidFile],
                    cwd: root,
                    stdin: 'null',
                    stdout: 'null',
                    stderr: 'inherit',
                }).spawn();
                const statusPromise = child.status;
                try {
                    const readyDeadline = Date.now() + 5_000;
                    while (!existsSync(pidFile)) {
                        ok(Date.now() < readyDeadline, `${signal} leaf did not become ready`);
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    Deno.kill(child.pid, signal);
                    const status = await Promise.race([
                        statusPromise,
                        new Promise<never>((_, reject) =>
                            setTimeout(() => reject(new Error(`${signal} task parent did not exit`)), 5_000)
                        ),
                    ]);
                    if (signal === 'SIGTERM') {
                        strictEqual(status.code, 143);
                        strictEqual(status.signal, null);
                    } else {
                        strictEqual(status.signal, signal);
                    }
                } finally {
                    try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                    await statusPromise.catch(() => {});
                }
            }
        });
    },
});

Deno.test({
    name: 'cts task cli: forwards direct SIGTERM and waits for graceful leaf exit',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-sigterm-forward', async (root) => {
            const leaf = join(root, 'leaf.ts');
            const ready = join(root, 'leaf.ready');
            const handled = join(root, 'leaf.handled');
            const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: { serve: `cno --no-lock --cached-only run leaf.ts ${quote(ready)} ${quote(handled)}` },
            }));
            writeFileSync(leaf, `
                const [ready, handled] = Deno.args;
                Deno.addSignalListener('SIGTERM', () => {
                    Deno.writeTextFileSync(handled, 'SIGTERM');
                    Deno.exit(0);
                });
                Deno.writeTextFileSync(ready, String(Deno.pid));
                setInterval(() => {}, 1000);
            `);

            const cno = Deno.execPath().replace(/ \(deleted\)$/, '');
            const parent = new Deno.Command('setsid', {
                args: [cno, '--no-lock', '--cached-only', 'task', 'serve'],
                cwd: root,
                stdin: 'null',
                stdout: 'null',
                stderr: 'piped',
            }).spawn();
            const parentStatus = parent.status;
            let settled = false;
            try {
                const readyDeadline = Date.now() + 5_000;
                while (!existsSync(ready)) {
                    ok(Date.now() < readyDeadline, 'task leaf did not become ready');
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                Deno.kill(parent.pid, 'SIGTERM');

                let timeout: number | undefined;
                let status: Awaited<typeof parentStatus>;
                try {
                    status = await Promise.race([
                        parentStatus,
                        new Promise<never>((_, reject) => {
                            timeout = setTimeout(() => reject(new Error('task parent did not wait for SIGTERM cleanup')), 5_000);
                        }),
                    ]);
                } finally {
                    if (timeout !== undefined) clearTimeout(timeout);
                }
                strictEqual(status.code, 0);
                strictEqual(status.signal, null);
                strictEqual(readFileSync(handled, 'utf8'), 'SIGTERM');
                settled = true;
            } finally {
                if (!settled) {
                    try { Deno.kill(-parent.pid, 'SIGKILL'); } catch {}
                }
                await parentStatus.catch(() => {});
            }
        });
    },
});

// specs/task/boolean_logic: && || & through platform shell
Deno.test({
    name: 'cts task upstream: boolean_logic shell operators run via shell fallback',
    ignore: Deno.build.os === 'windows',
    async fn() {
        await withTaskLock('task-boolean-logic', async (root, lock) => {
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    boolean_logic: 'sleep 0.05 && echo 3 >> out.txt && echo 4 >> out.txt & echo 1 >> out.txt && echo 2 >> out.txt || echo NOPE >> out.txt',
                },
            }));
            const loaded = loadTasks(root, lock);
            ok(loaded);
            strictEqual(await loaded.runner.run('boolean_logic'), 0);
            const deadline = Date.now() + 3000;
            let text = '';
            while (Date.now() < deadline) {
                text = readFileSync(join(root, 'out.txt'), 'utf8');
                if (text.includes('3') && text.includes('4')) break;
                await new Promise((r) => setTimeout(r, 10));
            }
            ok(text.includes('3') && text.includes('4'), `background shell writes did not finish: ${text}`);
            for (const n of ['1', '2', '3', '4']) ok(text.includes(n), text);
            ok(!text.includes('NOPE'), text);
        });
    },
});

// specs/task/wildcard: foo-* and dep-* globs
/**
 * Wildcard task-name matching and once-only dependency execution are runner
 * semantics; the gate existed only for the `echo x >> out.txt` fixture.
 * This one runs through the real `cno task` CLI (cmd /c on Windows), so the
 * fixture is a .cjs script taking the word as argv — no inner quoting, which
 * `cmd` and `sh` would treat differently.
 */
Deno.test({
    name: 'cts task upstream: wildcard task names match and run once with deps',
    fn() {
        return withPosixTempDir('task-wildcard', async (root) => {
            writeFileSync(
                join(root, 'append.cjs'),
                "require('node:fs').appendFileSync('out.txt', process.argv[2] + '\\n');",
            );
            const appendArgv = (word: string) => `node append.cjs ${word}`;
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    'foo-1': appendArgv('foo-1'),
                    'foo-2': appendArgv('foo-2'),
                    'foo-3': appendArgv('foo-3'),
                    'dep-1': {
                        command: appendArgv('dep-1'),
                        dependencies: ['dep-2', 'foo-1'],
                    },
                    'dep-2': {
                        command: appendArgv('dep-2'),
                        dependencies: ['foo-1'],
                    },
                },
            }));

            const foo = await runCnoTask(['task', '-q', 'foo-*'], root);
            strictEqual(foo.code, 0, foo.stderr);
            const fooOut = readFileSync(join(root, 'out.txt'), 'utf8');
            ok(fooOut.includes('foo-1'), fooOut);
            ok(fooOut.includes('foo-2'), fooOut);
            ok(fooOut.includes('foo-3'), fooOut);

            writeFileSync(join(root, 'out.txt'), '');
            const dep = await runCnoTask(['task', '-q', 'dep-*'], root);
            strictEqual(dep.code, 0, dep.stderr);
            const depOut = readFileSync(join(root, 'out.txt'), 'utf8');
            // foo-1 once, then dep-2, then dep-1 (diamond deps dedupe)
            strictEqual(depOut, 'foo-1\ndep-2\ndep-1\n', depOut);
        });
    },
});

// specs/task/both_prefers_deno + package_json_echo
Deno.test({
    name: 'cts task upstream: deno tasks override package scripts; package-only scripts run',
    ignore: Deno.build.os === 'windows',
    async fn() {
        for (const fixture of [
            {
                prefix: 'task-both-prefers', scripts: { output: 'echo should-never-run' },
                tasks: { output: 'echo from-deno' }, args: ['output', 'extra'], expected: 'from-deno',
            },
            {
                prefix: 'task-pkg-echo', scripts: { echo: 'echo package-echo' },
                args: ['echo'], expected: 'package-echo',
            },
        ]) {
            await withPosixTempDir(fixture.prefix, async (root) => {
                writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: fixture.scripts }));
                if (fixture.tasks) writeFileSync(join(root, 'deno.json'), JSON.stringify({ tasks: fixture.tasks }));
                const result = await runCnoTask(['task', '-q', ...fixture.args], root);
                strictEqual(result.code, 0, result.stderr);
                ok(result.stdout.includes(fixture.expected), result.stdout);
                if (fixture.tasks) ok(!result.stdout.includes('should-never-run'), result.stdout);
            });
        }
    },
});

// specs/task/description, emoji, non_existent
Deno.test({
    name: 'cts task cli: lists descriptions, runs emoji tasks, fails unknown names',
    ignore: Deno.build.os === 'windows',
    fn() {
        return withPosixTempDir('task-desc-emoji', async (root) => {
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: {
                    echo_emoji: {
                        description: 'This is some task',
                        command: 'echo 1',
                    },
                    multiline_description: {
                        description: 'This is a multiline\ndescription',
                        command: 'echo 2',
                    },
                    fire: 'echo 🔥',
                },
            }));

            const listed = await runCnoTask(['task', '--config', join(root, 'deno.json')], root);
            strictEqual(listed.code, 0, listed.stderr + listed.stdout);
            ok(listed.stdout.includes('Available tasks:'), listed.stdout);
            ok(listed.stdout.includes('- echo_emoji'), listed.stdout);
            ok(listed.stdout.includes('// This is some task'), listed.stdout);
            ok(listed.stdout.includes('// This is a multiline'), listed.stdout);
            ok(listed.stdout.includes('// description'), listed.stdout);
            ok(listed.stdout.includes('echo 1'), listed.stdout);

            const emoji = await runCnoTask(['task', '-q', '--config', join(root, 'deno.json'), 'fire'], root);
            strictEqual(emoji.code, 0, emoji.stderr);
            ok(emoji.stdout.includes('🔥'), emoji.stdout);

            const missing = await runCnoTask(['task', '--config', join(root, 'deno.json'), 'non_existent'], root);
            strictEqual(missing.code, 1, missing.stderr + missing.stdout);
            ok(/Unknown task|not found|non_existent/i.test(missing.stderr + missing.stdout), missing.stderr + missing.stdout);
        });
    },
});

// specs/task/eval
Deno.test({
    name: 'cts task upstream: --eval runs ad-hoc shell and errors without command',
    fn() {
        return withPosixTempDir('task-eval', async (root) => {
            writeFileSync(join(root, 'args.cjs'), 'console.log("EVAL_ARGS:" + JSON.stringify(Deno.args));\n');
            const args = ['one two', '', '$HOME', '--inspect', 'a"b'];
            for (const configured of [false, true]) {
                if (configured) writeFileSync(join(root, 'deno.json'), JSON.stringify({ tasks: {} }));
                const okEval = await runCnoTask(['task', '--eval', 'echo hello-eval'], root);
                strictEqual(okEval.code, 0, okEval.stderr + okEval.stdout);
                ok(okEval.stdout.trimEnd().endsWith('hello-eval'), okEval.stdout);

                const failed = await runCnoTask(['task', '--eval', 'exit 7'], root);
                strictEqual(failed.code, 7, failed.stderr + failed.stdout);

                const forwarded = await runCnoTask(['--no-lock', 'task', '--eval', 'node args.cjs', ...args], root);
                strictEqual(forwarded.code, 0, forwarded.stderr + forwarded.stdout);
                const payload = forwarded.stdout.split(/\r?\n/).find(line => line.startsWith('EVAL_ARGS:'));
                ok(payload, forwarded.stdout);
                deepStrictEqual(JSON.parse(payload.slice('EVAL_ARGS:'.length)), args);
            }

            const noArg = await runCnoTask(['task', '--eval'], root);
            strictEqual(noArg.code, 1, noArg.stderr + noArg.stdout);
            ok(/must be specified when using --eval/i.test(noArg.stderr + noArg.stdout), noArg.stderr + noArg.stdout);

            const pwd = await runCnoTask(['task', '--eval', Deno.build.os === 'windows' ? 'cd' : 'echo $(pwd)'], root);
            strictEqual(pwd.code, 0, pwd.stderr + pwd.stdout);
            ok(pwd.stdout.includes(root) || pwd.stdout.trim().length > 0, pwd.stdout);

            if (Deno.build.os !== 'windows') {
                const nested = join(root, 'nested');
                mkdirSync(nested);
                const nestedPwd = await runCnoTask(['task', '--eval', 'echo $(pwd)'], nested);
                strictEqual(nestedPwd.code, 0, nestedPwd.stderr + nestedPwd.stdout);
                strictEqual(nestedPwd.stdout.trimEnd().split(/\r?\n/).at(-1), nested);

                const explicitCwd = await runCnoTask(
                    ['task', '--cwd=..', '--eval', 'echo $(pwd)'], nested,
                );
                strictEqual(explicitCwd.code, 0, explicitCwd.stderr + explicitCwd.stdout);
                strictEqual(explicitCwd.stdout.trimEnd().split(/\r?\n/).at(-1), root);
            }
        });
    },
});
