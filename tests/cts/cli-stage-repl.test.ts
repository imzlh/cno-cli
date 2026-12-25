import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { writeCachedNpmMeta, writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno, runCnoWithInput } from '../_helpers/cli-stage-run.ts';

/**
 * Env that redirects the REPL's history DB into a temp dir.
 *
 * `HOME` alone is not enough: src/commands/repl/index.ts:24 picks
 * `USERPROFILE` on Windows, so a HOME-only env let these tests write to the
 * developer's real ~/.cno_history.sqlite and then fail reading the temp path
 * with "unable to open database file".
 */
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

/** Read lines from the REPL SQLite history DB (oldest → newest). */
function readReplHistoryDb(home: string): string[] {
    const sqlite3 = import.meta.use('sqlite3');
    const path = join(home, '.cno_history.sqlite');
    const db = sqlite3.open(path, sqlite3.O_READONLY);
    try {
        const rows = db.prepare('SELECT line FROM history ORDER BY id ASC').all();
        return rows
            .map((r: { line?: unknown }) => r.line)
            .filter((l: unknown): l is string => typeof l === 'string' && l.length > 0);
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
        // Primary store is SQLite, not the legacy text file.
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
    // FAILS UNTIL REBUILD: the guard is in src/commands/repl/runner.ts
    // (`#update()` returns early when stdin is not a TTY) and src/** is baked
    // into build/stage/cno.exe. Verified failing on the 2026-08-02 21:53
    // binary with 593 escapes; expected to pass once cno.exe is rebuilt.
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

        // The line editor used to run its full repaint for every printable
        // character even on a pipe: this input produced 3764 bytes and 506
        // escape sequences, where `node --interactive` produces 78 bytes and
        // zero escapes. Assert the escape storm specifically, since it is what
        // corrupts programmatic readers of REPL stdout.
        const escapes = stdout.split('\x1b').length - 1;
        ok(escapes === 0, `non-TTY stdout must carry no ANSI escapes, saw ${escapes}: ${JSON.stringify(stdout.slice(0, 400))}`);
        // Each character must not be echoed back: one occurrence per submitted
        // line at most, never one per keystroke.
        const echoes = stdout.split(line).length - 1;
        ok(echoes <= 1, `input echoed ${echoes} times: ${JSON.stringify(stdout.slice(0, 400))}`);
        // The session must still work — the value has to come back.
        ok(stdout.includes('2222222211'), stdout);
    });
});

Deno.test({
    name: 'cli stage: repl survives a throw from a timer and keeps evaluating',
    timeout: 20000,
}, async () => {
    await withTempDir('cli-repl-timer-throw', async (root) => {
        // The REPL's runtime-evbus listener must use the per-event safe value.
        // `false` is fatal for EV_JOB_EXCEPTION (circu.js/src/utils.c:180 calls
        // TJS_Stop), so a timer throw must not tear down the session.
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
        // The expression AFTER the async throw must still evaluate.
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
        // REPL and diagnostics are independent runtime-evbus subscriptions;
        // the REPL fallback must not prevent diagnostics from seeing rejection.
        const combined = output.stdout + output.stderr;
        ok(combined.includes('REJECTED_MARKER'), `rejection was silent: ${combined}`);
        ok(combined.includes('2'), combined);
    });
});

Deno.test({
    // FAILS UNTIL REBUILD: `.exit`/`.save` are added in
    // src/commands/repl/runner.ts and src/** is baked into build/stage/cno.exe.
    // On the 2026-08-02 21:53 binary all three print "Unknown directive".
    name: 'cli stage: repl supports .exit and .save like node',
    timeout: 20000,
}, async () => {
    await withTempDir('cli-repl-directives', async (root) => {
        const savePath = join(root, 'session.js');
        const output = await runCnoWithInput(
            ['repl'],
            `const saved = 5\n.save ${savePath.replace(/\\/g, '/')}\n.exit\n`,
            root,
            replHistoryEnv(root),
            15_000,
        );
        strictEqual(output.code, 0, output.stderr);
        const stdout = output.stdout;
        ok(!stdout.includes('Unknown directive'), stdout);

        // `.save` writes the session's code, not the directives themselves.
        const saved = await Deno.readTextFile(savePath);
        ok(saved.includes('const saved = 5'), saved);
        ok(!saved.includes('.save'), saved);
        ok(!saved.includes('.exit'), saved);
    });
});

Deno.test({
    name: 'cli stage: repl treats a detached POSIX terminal as EOF' + (python3SkipReason ? ' (' + python3SkipReason + ')' : ''),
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
            '    while b"\\x1b[?2004h" not in ready:',
            '        remaining = deadline - time.monotonic()',
            '        if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:',
            '            raise TimeoutError("REPL did not enable terminal input")',
            '        chunk = os.read(child.stdout.fileno(), 4096)',
            '        if not chunk:',
            '            raise RuntimeError("REPL exited before terminal setup")',
            '        ready.extend(chunk)',
            '    os.close(master)',
            '    master = None',
            '    stdout, stderr = child.communicate(timeout=4)',
            'finally:',
            '    if master is not None: os.close(master)',
            '    if child.poll() is None:',
            '        child.kill()',
            '        child.wait()',
            'print(json.dumps({"code": child.returncode, "stdout": stdout.decode(errors="replace"), "stderr": stderr.decode(errors="replace")}))',
        ].join('\n');

        const output = await new Deno.Command('python3', {
            args: ['-c', harness, execPath, root],
            stdout: 'piped',
            stderr: 'piped',
        }).output();

        strictEqual(output.code, 0, decodeUtf8(output.stderr));
        const result = JSON.parse(decodeUtf8(output.stdout)) as { code: number; stderr: string };
        strictEqual(result.code, 0, result.stderr);
        ok(!result.stderr.includes('Uncaught'), result.stderr);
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
