import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno, runCnoWithInput } from '../_helpers/cli-stage-run.ts';

function replHistoryEnv(root: string): Record<string, string> {
    return { CTS_SILENT: 'true', HOME: root, USERPROFILE: root };
}

function python3UnavailableReason(): string | undefined {
    try {
        const output = new Deno.Command('python3', {
            args: ['--version'],
            stdout: 'null',
            stderr: 'piped',
        }).outputSync();
        if (!output.success) {
            throw new Error('python3 --version failed (exit ' + output.code + '): ' + decodeUtf8(output.stderr));
        }
        return undefined;
    } catch (error) {
        if (error !== null && typeof error === 'object' && Reflect.get(error, 'code') === 'ENOENT') {
            return 'python3 is unavailable (ENOENT)';
        }
        throw error;
    }
}

const python3SkipReason = Deno.build.os === 'windows' ? undefined : python3UnavailableReason();

function readReplHistoryDb(home: string): string[] {
    const sqlite3 = import.meta.use('sqlite3');
    const path = join(home, '.cno_history.sqlite');
    const db = sqlite3.open(path, sqlite3.O_READONLY);
    try {
        const rows = db.prepare('SELECT line FROM history ORDER BY id ASC').all();
        return rows
            .map((row: { line?: unknown }) => row.line)
            .filter((line: unknown): line is string => typeof line === 'string');
    } finally {
        try { db.close(); } catch { /* */ }
    }
}

Deno.test({ name: 'cli stage: repl .q persists SQLite history across sessions', timeout: 15000 }, async () => {
    await withTempDir('cli-repl-history', async (root) => {
        const env = replHistoryEnv(root);
        const expected: string[] = [];
        for (const line of ['const seed = 42', 'const next = 7']) {
            const output = await runCnoWithInput(['repl'], `${line}\n.q\n`, root, env, 6_000);
            strictEqual(output.code, 0, output.stderr);
            expected.push(line);
            deepStrictEqual(readReplHistoryDb(root), expected);
        }
        let textExists = false;
        try {
            await Deno.stat(join(root, '.cno_history'));
            textExists = true;
        } catch { /* expected missing */ }
        ok(!textExists, 'legacy .cno_history text should not be the primary store');
    });
});

Deno.test({ name: 'cli stage: repl persists history immediately after each line', timeout: 10000 }, async () => {
    await withTempDir('cli-repl-history-flush', async (root) => {
        const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
        const child = new Deno.Command(execPath, {
            args: ['repl'],
            cwd: root,
            stdin: 'piped',
            stdout: 'piped',
            stderr: 'piped',
            env: replHistoryEnv(root),
        }).spawn();

        const writer = child.stdin.getWriter();
        const reader = child.stdout.getReader();
        const marker = 'CNO_REPL_HISTORY_READY';
        const line = 'console.log("CNO_REPL_HISTORY_" + "READY")';
        let timer: ReturnType<typeof setTimeout> | undefined;
        let stdout = '';
        try {
            await writer.write(new TextEncoder().encode(`${line}\n`));
            await Promise.race([
                (async () => {
                    const decoder = new TextDecoder();
                    while (!stdout.includes(marker)) {
                        const { done, value } = await reader.read();
                        if (done) throw new Error(`REPL exited before evaluating the line: ${stdout}`);
                        stdout += decoder.decode(value, { stream: true });
                    }
                })(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`REPL did not evaluate the line: ${stdout}`)), 5000);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            try { child.kill('SIGKILL'); } catch { /* already exited */ }
            await reader.cancel().catch(() => {});
            reader.releaseLock();
            await writer.close().catch(() => {});
            writer.releaseLock();
            await child.status;
            await child.stderr.cancel().catch(() => {});
        }

        const history = readReplHistoryDb(root);
        ok(history.includes(line), history.join('\n'));
    });
});

Deno.test({
    name: 'cli stage: repl does not echo or repaint when stdin is not a TTY',
    timeout: 20000,
}, async () => {
    await withTempDir('cli-repl-nontty-echo', async (root) => {
        const line = 'const someVariableName = 1234567890 + 987654321;';
        const output = await runCnoWithInput(
            ['repl'],
            `${line}\nsomeVariableName\n.q\n`,
            root,
            replHistoryEnv(root),
            15_000,
        );
        strictEqual(output.code, 0, output.stderr);
        const stdout = output.stdout;

        const escapes = stdout.split('\x1b').length - 1;
        ok(escapes === 0, `non-TTY stdout must carry no ANSI escapes, saw ${escapes}: ${JSON.stringify(stdout.slice(0, 400))}`);
        const echoes = stdout.split(line).length - 1;
        ok(echoes <= 1, `input echoed ${echoes} times: ${JSON.stringify(stdout.slice(0, 400))}`);
        ok(stdout.includes('2222222211'), stdout);
    });
});

Deno.test({
    name: 'cli stage: repl consumes complete EOF tails once and preserves incomplete input',
    timeout: 30000,
}, async () => {
    for (const scenario of [
        {
            name: 'await-tail',
            lines: ['const eofValue: number = 41', 'await Promise.resolve("EOF-" + String((eofValue as number) + 1))'],
            newline: false,
            marker: 'EOF-42',
            count: 1,
        },
        {
            name: 'multiline-tail',
            lines: ['if (true) {', 'console.log("EOF-MULTILINE")', '}'],
            newline: false,
            marker: 'EOF-MULTILINE',
            count: 1,
        },
        {
            name: 'newline',
            lines: ['console.log("EOF-NEWLINE")'],
            newline: true,
            marker: 'EOF-NEWLINE',
            count: 1,
        },
        {
            name: 'incomplete-tail',
            lines: ['if (true) {', 'console.log("EOF-INCOMPLETE")'],
            newline: false,
            marker: 'EOF-INCOMPLETE',
            count: 0,
        },
    ]) {
        await withTempDir(`cli-repl-eof-${scenario.name}`, async (root) => {
            const input = scenario.lines.join('\n') + (scenario.newline ? '\n' : '');
            const output = await runCnoWithInput(['repl'], input, root, replHistoryEnv(root), 6_000);
            const diagnostic = `${scenario.name}: ${output.stdout}${output.stderr}`;
            strictEqual(output.code, 0, diagnostic);
            strictEqual(output.stdout.split(scenario.marker).length - 1, scenario.count, diagnostic);
            ok(!diagnostic.includes('SyntaxError'), diagnostic);
            deepStrictEqual(readReplHistoryDb(root), scenario.lines, diagnostic);
        });
    }
});

Deno.test({
    name: 'cli stage: repl survives a throw from a timer and keeps evaluating',
    timeout: 20000,
}, async () => {
    await withTempDir('cli-repl-timer-throw', async (root) => {
        const output = await runCnoWithInput(
            ['repl'],
            'setTimeout(() => { throw new Error("BOOM"); }, 5)\n'
            + 'await new Promise((r) => setTimeout(r, 200))\n'
            + '6 * 7\n'
            + '.q\n',
            root,
            replHistoryEnv(root),
            15_000,
        );
        strictEqual(output.code, 0, output.stderr);
        const stdout = output.stdout;
        ok(stdout.includes('42'), `REPL died on the timer throw: ${stdout}`);
    });
});

Deno.test({
    name: 'cli stage: repl reports unhandled rejections instead of swallowing them',
    timeout: 20000,
}, async () => {
    await withTempDir('cli-repl-rejection', async (root) => {
        const output = await runCnoWithInput(
            ['repl'],
            'Promise.reject(new Error("REJECTED_MARKER"))\n'
            + 'await new Promise((r) => setTimeout(r, 200))\n'
            + '1 + 1\n'
            + '.q\n',
            root,
            replHistoryEnv(root),
            15_000,
        );
        strictEqual(output.code, 0, output.stderr);
        const combined = output.stdout + output.stderr;
        ok(combined.includes('REJECTED_MARKER'), `rejection was silent: ${combined}`);
        ok(combined.includes('2'), combined);
    });
});

Deno.test({
    name: 'cli stage: repl saves on EOF and stops at .exit before remaining input',
    timeout: 20000,
}, async () => {
    await withTempDir('cli-repl-directives', async (root) => {
        const savePath = join(root, 'session.js');
        const output = await runCnoWithInput(
            ['repl'],
            `const saved = 5\n.save ${savePath.replace(/\\/g, '/')}`,
            root,
            replHistoryEnv(root),
            6_000,
        );
        strictEqual(output.code, 0, output.stderr);
        const stdout = output.stdout;
        ok(!stdout.includes('Unknown directive'), stdout);

        strictEqual(await Deno.readTextFile(savePath), 'const saved = 5\n');

        const history = readReplHistoryDb(root);
        const exiting = await runCnoWithInput(
            ['repl'],
            'const kept = 7\n.exit\nconsole.log("REPL-AFTER-EXIT")',
            root,
            replHistoryEnv(root),
            6_000,
        );
        strictEqual(exiting.code, 0, exiting.stderr);
        ok(!exiting.stdout.includes('REPL-AFTER-EXIT'), exiting.stdout);
        deepStrictEqual(readReplHistoryDb(root), [...history, 'const kept = 7']);
    });
});

Deno.test({
    name: 'cli stage: repl treats a detached POSIX terminal as EOF without submitting unentered input' + (python3SkipReason ? ' (' + python3SkipReason + ')' : ''),
    ignore: Deno.build.os === 'windows' || python3SkipReason !== undefined,
    timeout: 10000,
}, async () => {
    await withTempDir('cli-repl-pty', async (root) => {
        const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
        const harness = [
            'import json, os, pty, select, subprocess, sys, time',
            'master, slave = pty.openpty()',
            'child = subprocess.Popen([sys.argv[1], "repl"], stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={**os.environ, "CTS_SILENT": "true", "HOME": sys.argv[2]})',
            'os.close(slave)',
            'try:',
            '    deadline = time.monotonic() + 4',
            '    ready = bytearray()',
            `    for marker, payload in [(b"\\x1b[?2004h", b""), (b"//REPL-TAIL-READY", b'console.log("REPL-UNENTERED-" + "EXECUTED") //REPL-TAIL-READY')]:`,
            '        if payload: os.write(master, payload)',
            '        while marker not in ready:',
            '            remaining = deadline - time.monotonic()',
            '            if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:',
            '                raise TimeoutError("REPL did not process terminal input")',
            '            chunk = os.read(child.stdout.fileno(), 4096)',
            '            if not chunk:',
            '                raise RuntimeError("REPL exited before terminal input was processed")',
            '            ready.extend(chunk)',
            '    os.close(master)',
            '    master = None',
            '    stdout, stderr = child.communicate(timeout=4)',
            'finally:',
            '    if master is not None: os.close(master)',
            '    if child.poll() is None:',
            '        child.kill()',
            '        child.wait()',
            'print(json.dumps({"code": child.returncode, "stdout": (ready + stdout).decode(errors="replace"), "stderr": stderr.decode(errors="replace")}))',
        ].join('\n');

        const output = await new Deno.Command('python3', {
            args: ['-c', harness, execPath, root],
            stdout: 'piped',
            stderr: 'piped',
        }).output();

        strictEqual(output.code, 0, decodeUtf8(output.stderr));
        const result = JSON.parse(decodeUtf8(output.stdout)) as { code: number; stdout: string; stderr: string };
        strictEqual(result.code, 0, result.stderr);
        ok(!result.stdout.includes('REPL-UNENTERED-EXECUTED'), result.stdout);
        ok(!result.stderr.includes('Uncaught'), result.stderr);
        deepStrictEqual(readReplHistoryDb(root), []);
    });
});

// specs/run/_014_duplicate_import: same module instantiates once
Deno.test({ name: 'cli stage upstream run: duplicate static/dynamic imports instantiate once', timeout: 15000 }, async () => {
    await withTempDir('cli-run-dup-import', async (root) => {
        await Deno.writeTextFile(join(root, 'auto_print_hello.ts'), `
            console.log("hello-side-effect");
            export default {};
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import "./auto_print_hello.ts";
            import "./auto_print_hello.ts";
            await import("./auto_print_hello.ts");
            console.log("done");
        `);
        const result = await runCno(['run', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        const lines = result.stdout.trim().split(/\r?\n/);
        strictEqual(lines.filter((l) => l === 'hello-side-effect').length, 1, result.stdout);
        ok(lines.includes('done'), result.stdout);
    });
});

// specs/run/_020_json_modules + _021_mjs_modules
Deno.test({ name: 'cli stage upstream run: json default import and .mjs modules', timeout: 15000 }, async () => {
    await withTempDir('cli-run-json-mjs', async (root) => {
        await Deno.writeTextFile(join(root, 'config.json'), JSON.stringify({
            foo: { bar: true, baz: ['qat', 1] },
        }));
        await Deno.writeTextFile(join(root, 'mod5.mjs'), 'export const isMod5 = true;\n');
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import config from "./config.json" with { type: "json" };
            import { isMod5 } from "./mod5.mjs";
            console.log(JSON.stringify(config));
            console.log(isMod5);
        `);
        const result = await runCno(['run', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        const lines = result.stdout.trim().split(/\r?\n/);
        strictEqual(lines[0], '{"foo":{"bar":true,"baz":["qat",1]}}');
        strictEqual(lines[1], 'true');
    });
});

// specs/run/conditional_exports_from_require
Deno.test({ name: 'cli stage upstream run: --conditions selects package exports for require', timeout: 15000 }, async () => {
    await withTempDir('cli-run-cond-require', async (root) => {
        const pkg = join(root, 'node_modules', 'foo');
        await Deno.mkdir(pkg, { recursive: true });
        await Deno.writeTextFile(join(pkg, 'package.json'), JSON.stringify({
            name: 'foo',
            version: '1.0.0',
            exports: {
                '.': {
                    'some-condition': './good.js',
                    default: './bad.js',
                },
            },
        }));
        await Deno.writeTextFile(join(pkg, 'good.js'), 'console.log("good");\n');
        await Deno.writeTextFile(join(pkg, 'bad.js'), 'console.log("bad");\n');
        await Deno.writeTextFile(join(root, 'main.cjs'), 'require("foo");\n');

        const withCond = await runCno(['--conditions', 'some-condition', 'run', 'main.cjs'], root);
        strictEqual(withCond.code, 0, withCond.stderr);
        strictEqual(withCond.stdout.trim(), 'good');

        const noCond = await runCno(['run', 'main.cjs'], root);
        strictEqual(noCond.code, 0, noCond.stderr);
        strictEqual(noCond.stdout.trim(), 'bad');
    });
});

// specs/npm/dual_cjs_esm (local dual package cache substitute)
Deno.test({ name: 'cli stage upstream npm: dual package import and cjs subpath resolve from cache', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-dual-cjs-esm', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmMeta(cacheDir, '@denotest/dual-cjs-esm', {
            '1.0.0': { name: '@denotest/dual-cjs-esm', version: '1.0.0' },
        }, { latest: '1.0.0' });
        await writeCachedNpmPackage(cacheDir, '@denotest/dual-cjs-esm', '1.0.0', {
            type: 'module',
            exports: {
                '.': {
                    import: './esm/main.js',
                    require: './cjs/main.cjs',
                    default: './esm/main.js',
                },
                './cjs/main.cjs': './cjs/main.cjs',
            },
        }, {
            'esm/main.js': 'export function getKind() { return "esm"; }\n',
            'cjs/main.cjs': `
                exports.getKind = () => "cjs";
                exports.getSubPathKind = () => "cjs";
            `,
        });
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { getKind } from "npm:@denotest/dual-cjs-esm@latest";
            import * as cjs from "npm:@denotest/dual-cjs-esm@latest/cjs/main.cjs";
            console.log(getKind());
            console.log(cjs.getKind());
            console.log(cjs.getSubPathKind());
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'esm\ncjs\ncjs');
    });
});

Deno.test({ name: 'cli stage: JavaScript packages share one module pipeline regardless of package type', timeout: 20000 }, async () => {
    await withTempDir('cli-detect-esm-as-cjs', async (root) => {
        const untyped = join(root, 'node_modules', 'package');
        await Deno.mkdir(untyped, { recursive: true });
        await Deno.writeTextFile(join(untyped, 'package.json'), JSON.stringify({ name: 'package' }));
        await Deno.writeTextFile(join(untyped, 'index.js'), 'export function add(a, b) { return a + b; }\n');
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { add } from "package";
            console.log(add(1, 2));
        `);
        const untypedResult = await runCno(['run', 'main.ts'], root);
        strictEqual(untypedResult.code, 0, untypedResult.stderr);
        strictEqual(untypedResult.stdout.trim(), '3');

        const typed = join(root, 'pkg-commonjs');
        await Deno.mkdir(typed, { recursive: true });
        await Deno.writeTextFile(join(typed, 'package.json'), JSON.stringify({ type: 'commonjs' }));
        await Deno.writeTextFile(join(typed, 'add.js'), 'module.exports.add = (a, b) => a + b;\n');
        await Deno.writeTextFile(join(typed, 'main_esm.js'), `
            import { add } from "./add.js";
            console.log(add(1, 2));
        `);
        await Deno.writeTextFile(join(typed, 'main_cjs.js'), `
            const { add } = require("./add");
            console.log(add(1, 2));
        `);
        for (const entry of ['main_esm.js', 'main_cjs.js']) {
            const result = await runCno(['run', entry], typed);
            strictEqual(result.code, 0, result.stderr);
            strictEqual(result.stdout.trim(), '3');
        }
    });
});

// specs/test/ignore + only via real test CLI
Deno.test({ name: 'cli stage upstream test: ignore and only filter registered tests', timeout: 20000 }, async () => {
    await withTempDir('cli-test-ignore-only', async (root) => {
        await Deno.writeTextFile(join(root, 'ignore_main.ts'), `
            for (let i = 0; i < 3; i++) {
                Deno.test({ name: "ignored " + i, ignore: true, fn() { console.log("IGNORE_RAN_" + i); throw new Error("unreachable"); } });
            }
            Deno.test.ignore("ignored helper", () => { console.log("IGNORE_RAN_HELPER"); throw new Error("unreachable"); });
            Deno.test("runs", () => console.log("IGNORE_SELECTED_RAN"));
        `);
        const ignored = await runCno(['test', 'ignore_main.ts'], root);
        strictEqual(ignored.code, 0, ignored.stderr + ignored.stdout);
        const ignoredOutput = ignored.stdout + ignored.stderr;
        ok(ignored.stdout.includes('IGNORE_SELECTED_RAN'), ignoredOutput);
        for (let i = 0; i < 3; i++) {
            ok(ignored.stderr.includes(`skip ignored ${i}`), ignoredOutput);
            ok(!ignoredOutput.includes(`IGNORE_RAN_${i}`), ignoredOutput);
        }
        ok(ignored.stderr.includes('skip ignored helper'), ignoredOutput);
        ok(!ignoredOutput.includes('IGNORE_RAN_HELPER'), ignoredOutput);

        await Deno.writeTextFile(join(root, 'only_main.ts'), `
            Deno.test("before", () => { console.log("ONLY_EXCLUDED_BEFORE"); throw new Error("before should not run"); });
            Deno.test({ only: true, name: "only", fn() { console.log("ONLY_SELECTED_FLAG"); } });
            Deno.test.only("only2", () => console.log("ONLY_SELECTED_METHOD"));
            Deno.test("after", () => { console.log("ONLY_EXCLUDED_AFTER"); throw new Error("after should not run"); });
        `);
        const only = await runCno(['test', 'only_main.ts'], root);
        const onlyOutput = only.stdout + only.stderr;
        strictEqual(only.code, 1, onlyOutput);
        ok(only.stderr.includes('only option'), onlyOutput);
        strictEqual(only.stdout.split('ONLY_SELECTED_FLAG').length - 1, 1, only.stdout);
        strictEqual(only.stdout.split('ONLY_SELECTED_METHOD').length - 1, 1, only.stdout);
        ok(!onlyOutput.includes('ONLY_EXCLUDED_BEFORE'), onlyOutput);
        ok(!onlyOutput.includes('ONLY_EXCLUDED_AFTER'), onlyOutput);
    });
});

// specs/run/stdin_cjs
Deno.test({ name: 'cli stage upstream run: stdin --ext=cjs resolves relative requires from cwd', timeout: 15000 }, async () => {
    await withTempDir('cli-stdin-cjs', async (root) => {
        await Deno.writeTextFile(join(root, 'say_hello.js'), 'console.log("Hello!");\n');
        const result = await runCnoWithInput(
            ['run', '-q', '--ext=cjs', '-'],
            "require('./say_hello.js');\n",
            root,
            undefined,
            10_000,
        );
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'Hello!');
    });
});
