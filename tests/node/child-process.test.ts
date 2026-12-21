import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { spawn, exec, execFile, execFileSync, execSync, fork, spawnSync } from 'node:child_process';
import type { ExecException, ForkOptions } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { getEventListeners } from 'node:events';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as fs from 'node:fs';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const nativeError = import.meta.use('error');

// Generic children only need "a process that exits/writes/signals", and booting
// /bin/sh is nearly free next to a full cno self-spawn. Windows has no /bin/sh,
// so it keeps the previous cno -e children (second payload).
function tinyChild(shCode: string, jsCode: string): { cmd: string; args: string[] } {
    if (Deno.build.os === 'windows') return { cmd: process.execPath, args: ['-e', jsCode] };
    return { cmd: '/bin/sh', args: ['-c', shCode] };
}

function readChildStdout(child: ReturnType<typeof spawn>): Promise<string> {
    return new Promise((resolve, reject) => {
        let output = '';
        child.stdout?.on('data', (chunk) => { output += decodeUtf8(chunk); });
        child.on('error', reject);
        child.on('close', () => resolve(output));
    });
}

function withForkScript(
    prefix: string,
    source: string,
    run: (child: ReturnType<typeof fork>) => Promise<void>,
    options: Pick<ForkOptions, 'serialization'> = {},
): Promise<void> {
    return withTempDir(prefix, (dir) => {
        const script = join(dir, 'child.js');
        fs.writeFileSync(script, source);
        const child = fork(script, [], {
            silent: true,
            env: { ...process.env, CTS_DISABLE_CACHE: 'true' },
            ...options,
        });
        return run(child);
    });
}

Deno.test({ name: 'child_process: spawn non-zero exit code surfaces in callback', timeout: 10000 }, async () => {
    const { cmd, args } = tinyChild('exit 42', 'process.exit(42);');
    const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(cmd, args);
        child.on('error', reject);
        child.on('exit', (c) => resolve(c));
    });
    strictEqual(code, 42);
});

Deno.test({ name: 'child_process: fork defaults to inherited stdio and accepts options as second argument', timeout: 10000 }, async () => {
    const child = fork('0', { silent: false, execArgv: ['eval'] });
    strictEqual(child.stdin, null);
    strictEqual(child.stdout, null);
    strictEqual(child.stderr, null);
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
});

Deno.test({ name: 'child_process: fork inherits process.execArgv when it is not supplied', timeout: 10000 }, async () => {
    await withTempDir('child-process-fork-exec-argv', async (dir) => {
        const script = join(dir, 'child.js');
        fs.writeFileSync(script, 'process.send(process.execArgv); process.disconnect();\n');
        const original = [...process.execArgv];
        process.execArgv.splice(0, process.execArgv.length, '--conditions=fork-inherited');
        try {
            const inherited = await new Promise<string[]>((resolve, reject) => {
                const child = fork(script, [], {
                    silent: true,
                    env: { ...process.env, CTS_DISABLE_CACHE: 'true' },
                });
                child.once('message', (message) => resolve(message as string[]));
                child.once('error', reject);
            });
            deepStrictEqual(inherited, ['--conditions=fork-inherited']);
        } finally {
            process.execArgv.splice(0, process.execArgv.length, ...original);
        }
    });
});

Deno.test({ name: 'child_process: exec returns stdout/stderr to callback', timeout: 10000 }, async () => {
    // exec() already routes through the shell, so no child binary is needed.
    const command = Deno.build.os === 'windows'
        ? `${process.execPath} -e "console.log('hello'); console.error('err');"`
        : `printf 'hello'; printf 'err' >&2`;
    const r = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        exec(command, (err, stdout, stderr) => {
            if (err) reject(err);
            else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        });
    });
    strictEqual(r.stdout, 'hello');
    strictEqual(r.stderr, 'err');
});

Deno.test('child_process: exec and execFile validate maxBuffer before spawning', () => {
    for (const invoke of [
        () => exec('echo should-not-start', { maxBuffer: -1 }),
        // Validation happens before any spawn, so the child spec is inert.
        () => execFile('/bin/sh', ['-c', 'exit 0'], { maxBuffer: Number.NaN }),
    ]) {
        throws(invoke, { code: 'ERR_OUT_OF_RANGE' });
    }
});

Deno.test('child_process: spawn rejects more than one IPC stdio pipe', () => {
    throws(
        // Validation happens before any spawn, so the child spec is inert.
        () => spawn('/bin/sh', ['-c', 'exit 0'], { stdio: ['ignore', 'ipc', 'ipc'] }),
        { code: 'ERR_IPC_ONE_PIPE', message: 'Child process can have only one IPC pipe' },
    );
});

Deno.test({ name: 'child_process: spawn rejects invalid AbortSignal before starting the child', timeout: 6000 }, async () => {
    throws(
        () => spawn('/bin/true', [], { signal: null as unknown as AbortSignal, stdio: ['invalid'] as never }),
        {
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'The "options.signal" property must be an instance of AbortSignal. Received null',
        },
    );

    await withTempDir('child-process-invalid-signal', async (dir) => {
        const cases: unknown[] = [
            null,
            {},
            { aborted: false },
            { aborted: false, addEventListener: true, removeEventListener() {} },
            { aborted: false, addEventListener() {}, removeEventListener: 0 },
        ];
        const results: Array<{ marker: string; error: unknown }> = [];
        for (let index = 0; index < cases.length; index++) {
            const marker = join(dir, `started-${index}`);
            const { cmd, args } = tinyChild(
                `printf started > '${marker}'`,
                `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`,
            );
            let child: ReturnType<typeof spawn> | undefined;
            let error: unknown;
            try {
                child = spawn(cmd, args, { signal: cases[index] as unknown as AbortSignal, stdio: 'ignore' });
            } catch (caught) {
                error = caught;
            }
            child?.on('error', () => {});
            results.push({ marker, error });
        }

        await new Promise((resolve) => setTimeout(resolve, 500));
        for (const { marker, error } of results) {
            strictEqual(fs.existsSync(marker), false, 'invalid signals must not start a child');
            ok(error instanceof TypeError);
            strictEqual((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
        }

        const marker = join(dir, 'started-after-subscribe-error');
        const { cmd, args } = tinyChild(
            `printf started > '${marker}'`,
            `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`,
        );
        let subscribeError: unknown;
        try {
            spawn(cmd, args, {
                signal: {
                    aborted: false,
                    addEventListener() { throw new Error('signal subscription failed'); },
                    removeEventListener() {},
                } as unknown as AbortSignal,
                stdio: 'ignore',
            });
        } catch (error) {
            subscribeError = error;
        }
        strictEqual((subscribeError as Error).message, 'signal subscription failed');
        await new Promise((resolve) => setTimeout(resolve, 500));
        strictEqual(fs.existsSync(marker), false, 'a failed abort subscription must not start a child');
    });
});

Deno.test({ name: 'child_process: abort at exit preserves output through close', timeout: 10000 }, async () => {
    const controller = new AbortController();
    const { cmd, args } = tinyChild('printf done', 'process.stdout.write("done");');
    const child = spawn(cmd, args, { signal: controller.signal });
    let listenersAtExit: number | undefined;
    child.once('exit', () => {
        listenersAtExit = getEventListeners(controller.signal, 'abort').length;
        controller.abort();
    });
    strictEqual(await readChildStdout(child), 'done');
    strictEqual(listenersAtExit, 0);
});

Deno.test({ name: 'child_process: spawn aborts a running child through its signal', timeout: 10000 }, async () => {
    const controller = new AbortController();
    const { cmd, args } = tinyChild('sleep 5', 'setTimeout(() => {}, 5000);');
    const child = spawn(cmd, args, { signal: controller.signal, stdio: 'ignore' });
    const abortError = new Promise<Error & { code?: string }>((resolve) => {
        child.once('error', (error) => {
            if ((error as Error & { code?: string }).code === 'ABORT_ERR') {
                resolve(error as Error & { code?: string });
            }
        });
    });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const reason = new Error('cancel child');
    controller.abort(reason);
    const error = await abortError;
    await closed;
    strictEqual(error.name, 'AbortError');
    strictEqual(error.cause, reason);
});

Deno.test({ name: 'child_process: execFile runs a file with args and respects cwd', timeout: 10000 }, async () => {
    await withTempDir('child-process-args', async (dir) => {
        // The file-with-args shape is the subject, so the child stays a real
        // script file; sh joins args with the first IFS char.
        let cmd = '/bin/sh';
        let script = join(dir, 'args.sh');
        let argList: string[];
        if (Deno.build.os === 'windows') {
            script = join(dir, 'args.js');
            fs.writeFileSync(script, 'process.stdout.write(process.argv.slice(2).join(",") + "|" + process.cwd());\n');
            cmd = process.execPath;
            argList = [script, 'a', 'b', 'c'];
        } else {
            fs.writeFileSync(script, 'IFS=,; printf %s "$*"; printf "|%s" "$(pwd)"\n');
            argList = [script, 'a', 'b', 'c'];
        }
        const r = await new Promise<string>((resolve, reject) => {
            execFile(cmd, argList, { cwd: dir }, (err, stdout) => {
                if (err) reject(err); else resolve(stdout);
            });
        });
        strictEqual(r, `a,b,c|${dir}`);
    });
});

Deno.test({ name: 'child_process: spawnSync returns status and stdout', timeout: 10000 }, () => {
    const { cmd, args } = tinyChild('printf sync-out; exit 3', 'process.stdout.write("sync-out"); process.exit(3);');
    const r = spawnSync(cmd, args);
    strictEqual(r.status, 3);
    strictEqual(decodeUtf8(r.stdout), 'sync-out');
    strictEqual(r.signal, null);
    strictEqual('stdin' in r, false);
});

Deno.test({ name: 'child_process: child.kill sends signal and resolves exit', timeout: 10000 }, async () => {
    const { cmd, args } = tinyChild('sleep 5', 'setInterval(()=>{}, 1000);');
    const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(cmd, args);
        child.on('error', reject);
        child.on('exit', (c) => resolve(c));
        setTimeout(() => child.kill('SIGTERM'), 100);
    });
    // SIGTERM default action is termination; code may be null with signal set.
    ok(code !== 0, 'killed child must exit non-zero or via signal');
});

Deno.test({ name: 'child_process: spawn passes string env overrides and coerces non-string values', timeout: 10000 }, async () => {
    const env = {
        ...process.env,
        TEST_CHILD_VALUE: 'ok',
        TEST_CHILD_NUMBER: 42,
        TEST_CHILD_BOOLEAN: false,
        TEST_CHILD_UNDEFINED: undefined,
    } as unknown as NodeJS.ProcessEnv;
    const out = await readChildStdout(spawn(
        process.execPath,
        ['-e', 'process.stdout.write(`${process.env.TEST_CHILD_VALUE}:${process.env.TEST_CHILD_NUMBER}:${process.env.TEST_CHILD_BOOLEAN}:${"TEST_CHILD_UNDEFINED" in process.env}`)'],
        { env, stdio: ['ignore', 'pipe', 'ignore'] },
    ));
    strictEqual(out, 'ok:42:false:false');
});

Deno.test({ name: 'child_process: explicit env does not inherit parent env', timeout: 10000 }, async () => {
    const key = 'CNO_CHILD_PROCESS_PARENT_ENV';
    const previous = process.env[key];
    process.env[key] = 'parent';
    try {
        const inherited = spawnSync(process.execPath, ['-e', `process.stdout.write(process.env.${key} || "")`], {
            encoding: 'utf8',
        });
        strictEqual(inherited.status, 0);
        strictEqual(inherited.stdout, 'parent');

        const cleared = spawnSync(process.execPath, ['-e', `process.stdout.write(String(process.env.${key}))`], {
            env: {},
            encoding: 'utf8',
        });
        strictEqual(cleared.status, 0);
        strictEqual(cleared.stdout, 'undefined');
    } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
    }
});

Deno.test({ name: 'child_process: spawnSync accepts options as second argument and shell true', timeout: 10000 }, () => {
    const result = spawnSync(`"${process.execPath}" -e "process.stdout.write('shell-ok')"`, {
        shell: true,
        encoding: 'utf8',
    });
    strictEqual(result.status, 0);
    strictEqual(result.stdout, 'shell-ok');
});

Deno.test({
    name: 'child_process: spawnSync resolves PATH and applies cwd/env to no-shebang files',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempDir('child-process-spawn-sync-path', (root) => {
        const bin = join(root, 'bin');
        fs.mkdirSync(bin);
        const script = join(bin, 'cno-spawn-sync-path');
        fs.writeFileSync(script, 'printf "%s:%s" "$PWD" "$CNO_SPAWN_SYNC_VALUE"\n');
        fs.chmodSync(script, 0o755);

        const result = spawnSync('cno-spawn-sync-path', [], {
            cwd: root,
            env: { PATH: bin, CNO_SPAWN_SYNC_VALUE: 'explicit' },
            encoding: 'utf8',
        });
        strictEqual(result.status, 0,
            'status=' + result.status + ' signal=' + (result.signal ?? 'none') +
            ' error=' + (result.error?.message ?? 'none'));
        strictEqual(result.stdout, root + ':explicit');
    });
});

Deno.test({
    name: 'child_process: spawnSync keeps a fatal PATH error after an earlier EACCES',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, () => withTempDir('child-process-spawn-sync-path-errors', (root) => {
    const denied = join(root, 'denied');
    const loop = join(root, 'loop');
    const command = 'cno-spawn-sync-path-error';
    fs.mkdirSync(denied);
    fs.mkdirSync(loop);
    const deniedCommand = join(denied, command);
    fs.writeFileSync(deniedCommand, 'exit 0\n');
    fs.chmodSync(deniedCommand, 0o644);
    fs.symlinkSync(command, join(loop, command));

    const result = spawnSync(command, [], {
        cwd: root,
        env: { PATH: `${denied}:${loop}` },
        encoding: 'utf8',
    });
    const error = result.error as NodeJS.ErrnoException | undefined;
    strictEqual(result.status, null, `status=${result.status} signal=${result.signal ?? 'none'} stdout=${result.stdout}`);
    strictEqual(error?.code, 'ELOOP', error?.message ?? 'spawnSync should report the fatal PATH error');
}));

Deno.test({
    name: 'child_process: spawnSync skips overlong PATH entries',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, () => withTempDir('child-process-spawn-sync-long-path', (root) => {
    const bin = join(root, 'bin');
    const command = 'cno-spawn-sync-after-long-path';
    fs.mkdirSync(bin);
    const script = join(bin, command);
    fs.writeFileSync(script, '#!/bin/sh\nprintf path-ok\n');
    fs.chmodSync(script, 0o755);

    const result = spawnSync(command, [], {
        cwd: root,
        env: { PATH: `${'x'.repeat(8192)}:${bin}` },
        encoding: 'utf8',
    });
    strictEqual(result.status, 0,
        `status=${result.status} error=${result.error?.code ?? 'none'}: ${result.error?.message ?? ''}`);
    strictEqual(result.stdout, 'path-ok');
}));

Deno.test({
    name: 'child_process: inherited async spawn stays coherent during Worker env churn',
    ignore: Deno.build.os === 'windows',
    timeout: 20000,
}, async () => {
    const suffix = `${process.pid}_${Date.now()}`;
    const stableKey = `CNO_ENV_SPAWN_STABLE_${suffix}`;
    const generationKey = `CNO_ENV_SPAWN_GENERATION_${suffix}`;
    const churnKeys = Array.from({ length: 16 }, (_, index) => `CNO_ENV_SPAWN_CHURN_${suffix}_${index}`);
    const keys = [stableKey, generationKey, ...churnKeys];
    const previous = keys.map((key) => ({
        key,
        present: Object.hasOwn(process.env, key),
        value: process.env[key],
    }));
    const childProcesses: Array<{ child: ReturnType<typeof spawn>; closed: Promise<void> }> = [];
    // [0] stop, [1] start, [2] completed generation, [3] mutating,
    // [4] successful environment writes and deletes observed by the worker.
    const envControl = new Int32Array(new SharedArrayBuffer(20));
    let worker: Worker | undefined;

    try {
        process.env[stableKey] = `stable-${suffix}`;
        process.env[generationKey] = 'generation-0';
        worker = new Worker(`
            const { parentPort } = require('node:worker_threads');
            const { workerData } = require('node:worker_threads');
            const env = process.env;
            const keys = ${JSON.stringify(churnKeys)};
            const generationKey = ${JSON.stringify(generationKey)};
            const control = new Int32Array(workerData);
            parentPort.postMessage('ready');
            parentPort.once('message', (message) => {
                if (message !== 'start') return;
                parentPort.postMessage('churning');
                while (Atomics.load(control, 0) === 0) {
                    if (Atomics.load(control, 1) === 0) {
                        Atomics.wait(control, 1, 0, 100);
                        continue;
                    }
                    const generation = Atomics.load(control, 2);
                    Atomics.store(control, 3, 1);
                    Atomics.notify(control, 3);
                    for (const key of keys) {
                        const value = String(generation);
                        env[key] = value;
                        if (env[key] !== value) throw new Error('process.env write did not take effect');
                        Atomics.add(control, 4, 1);
                        delete env[key];
                        if (env[key] !== undefined) throw new Error('process.env delete did not take effect');
                        Atomics.add(control, 4, 1);
                    }
                    const marker = 'generation-' + generation;
                    env[generationKey] = marker;
                    if (env[generationKey] !== marker) throw new Error('process.env generation marker write did not take effect');
                    Atomics.store(control, 2, generation + 1);
                    Atomics.store(control, 3, 0);
                    Atomics.notify(control, 2);
                }
                Atomics.store(control, 3, 0);
                parentPort.postMessage('done:' + Atomics.load(control, 2));
            });
        `, { eval: true, workerData: envControl.buffer });

        const waitForWorker = (accept: (message: unknown) => boolean): Promise<unknown> => new Promise((resolve, reject) => {
            const onMessage = (message: unknown) => {
                if (!accept(message)) return;
                cleanup();
                resolve(message);
            };
            const onError = (error: Error) => { cleanup(); reject(error); };
            const onExit = (code: number) => { cleanup(); reject(new Error(`environment worker exited early: ${code}`)); };
            const cleanup = () => {
                worker?.off('message', onMessage);
                worker?.off('error', onError);
                worker?.off('exit', onExit);
            };
            worker!.on('message', onMessage);
            worker!.once('error', onError);
            worker!.once('exit', onExit);
        });

        await withTimeout(waitForWorker((message) => message === 'ready'), 5000, 'environment worker did not start');
        const completed = waitForWorker((message) => typeof message === 'string' && message.startsWith('done:'));
        completed.catch(() => {});
        const churning = waitForWorker((message) => message === 'churning');
        worker.postMessage('start');
        await withTimeout(churning, 5000, 'environment worker did not enter its churn loop');
        Atomics.store(envControl, 1, 1);
        Atomics.notify(envControl, 1);

        const churnDeadline = Date.now() + 5000;
        const waitForMutation = (): void => {
            while (Atomics.load(envControl, 3) === 0) {
                const remaining = churnDeadline - Date.now();
                if (remaining <= 0 || Atomics.wait(envControl, 3, 0, remaining) === 'timed-out') {
                    throw new Error('environment worker did not enter another mutation batch');
                }
            }
        };

        const script = `process.stdout.write(JSON.stringify({ stable: process.env[${JSON.stringify(stableKey)}], generation: process.env[${JSON.stringify(generationKey)}], churn: ${JSON.stringify(churnKeys)}.map(key => process.env[key] ?? null) }));`;
        const spawnInheritedProbe = () => {
            const result = new Promise<{ stable?: string; generation?: string; churn?: Array<string | null> }>((resolve, reject) => {
                const child = spawn(process.execPath, ['-e', script], {
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
                let resolveClosed!: () => void;
                const closed = new Promise<void>((resolveClose) => { resolveClosed = resolveClose; });
                child.once('close', () => resolveClosed());
                childProcesses.push({ child, closed });
                let stdout = '';
                let stderr = '';
                child.stdout?.on('data', (chunk) => { stdout += decodeUtf8(chunk); });
                child.stderr?.on('data', (chunk) => { stderr += decodeUtf8(chunk); });
                child.once('error', reject);
                child.once('close', (code, signal) => {
                    if (code !== 0 || signal !== null) {
                        reject(new Error(`inherited child failed: code=${code}, signal=${signal}, stderr=${stderr}`));
                        return;
                    }
                    try {
                        resolve(JSON.parse(stdout) as { stable?: string; generation?: string; churn?: Array<string | null> });
                    } catch (error) {
                        reject(error);
                    }
                });
            });
            result.catch(() => {});
            return result;
        };

        const probeResults: Array<Promise<{ stable?: string; generation?: string; churn?: Array<string | null> }>> = [];
        let overlappingSpawns = 0;
        for (let i = 0; i < 8; i++) {
            waitForMutation();
            const writesBefore = Atomics.load(envControl, 4);
            probeResults.push(spawnInheritedProbe());
            const writesAfter = Atomics.load(envControl, 4);
            if (writesAfter > writesBefore) overlappingSpawns++;
        }
        Atomics.store(envControl, 0, 1);
        Atomics.notify(envControl, 0);
        Atomics.notify(envControl, 3);
        const [probes, completion] = await Promise.all([
            withTimeout(Promise.all(probeResults), 12000, 'inherited children did not finish during environment churn'),
            withTimeout(completed, 5000, 'environment worker did not stop'),
        ]);
        const completedGenerations = Number(String(completion).slice('done:'.length));
        ok(Number.isSafeInteger(completedGenerations) && completedGenerations > 0,
            'worker must complete at least one mutation generation');
        ok(overlappingSpawns > 0, 'at least one async spawn must overlap worker environment mutations');
        for (const probe of probes) {
            strictEqual(probe.stable, `stable-${suffix}`);
            ok(/^generation-\d+$/.test(probe.generation ?? ''),
                `child received a malformed environment generation: ${JSON.stringify(probe)}`);
            strictEqual(probe.churn?.length, churnKeys.length,
                `child did not receive the complete environment snapshot: ${JSON.stringify(probe)}`);
            for (const value of probe.churn ?? []) {
                ok(value === null || /^\d+$/.test(value),
                    `child received a malformed churn value: ${JSON.stringify(probe)}`);
            }
        }
    } finally {
        if (worker) {
            Atomics.store(envControl, 0, 1);
            Atomics.notify(envControl, 0);
            try { await worker.terminate(); } catch {}
        }
        const pendingClose: Promise<void>[] = [];
        for (const { child, closed } of childProcesses) {
            if (child.exitCode === null && child.signalCode === null) {
                try { child.kill('SIGKILL'); } catch {}
            }
            pendingClose.push(closed);
        }
        try { await withTimeout(Promise.all(pendingClose), 1000, 'inherited children did not close after cleanup'); } catch {}
        for (const { key, present, value } of previous) {
            if (present) process.env[key] = value!;
            else delete process.env[key];
        }
    }
});

Deno.test({ name: 'child_process: spawnSync stdio array undefined defaults to pipe', timeout: 10000 }, () => {
    const { cmd, args } = tinyChild(
        'printf hello; printf world >&2',
        'process.stdout.write("hello"); process.stderr.write("world");',
    );
    const r = spawnSync(cmd, args, {
        stdio: [undefined, undefined, undefined],
        env: { ...process.env, CTS_DISABLE_CACHE: 'true' },
        encoding: 'utf8',
    });
    const error = r.error as NodeJS.ErrnoException | undefined;
    strictEqual(r.status, 0,
        `status=${r.status} signal=${r.signal ?? 'none'} error=${error?.code ?? 'none'}: ${error?.message ?? ''}; stdout=${String(r.stdout)}; stderr=${String(r.stderr)}`);
    strictEqual(r.stdout, 'hello');
    strictEqual(r.stderr, 'world');
});

Deno.test({ name: 'child_process: spawnSync writes input to child stdin', timeout: 10000 }, () => {
    // `cat` echoes whatever the parent pipes, which is all this subject needs.
    const { cmd, args } = tinyChild(
        'cat',
        'process.stdin.on("data", chunk => process.stdout.write(chunk));',
    );
    const r = spawnSync(cmd, args, {
        input: 'sync-input',
        encoding: 'utf8',
    });
    strictEqual(r.status, 0);
    strictEqual(r.stdout, 'sync-input');

    const bytes = Buffer.from('view-input');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const fromView = spawnSync(cmd, args, {
        input: view,
        encoding: 'utf8',
    });
    strictEqual(fromView.status, 0);
    strictEqual(fromView.stdout, 'view-input');

    throws(() => spawnSync(cmd, args, { input: {} as never }), TypeError);
});

Deno.test({ name: 'child_process upstream: process.execPath handles Node CLI eval print and warning flags', timeout: 10000 }, () => {
    const cases: [string[], string][] = [
        [['-e', 'console.log("eval-test-1")'], 'eval-test-1'],
        [['--eval', 'console.log("eval-test-2")'], 'eval-test-2'],
        [['-p', '1 + 1'], '2'],
        [['--print', '"hello"'], 'hello'],
        [['-pe', '2 * 3'], '6'],
        [['--no-warnings', '-e', 'console.log("no-warnings-ok")'], 'no-warnings-ok'],
        [['--max-old-space-size=100', '-e', 'console.log("v8-flags-ok")'], 'v8-flags-ok'],
    ];
    for (const [args, expected] of cases) {
        const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
        strictEqual(result.status, 0, result.stderr);
        strictEqual(result.stdout.trim(), expected);
    }
});

Deno.test({ name: 'child_process: spawn emits spawn before stdio and exit events', timeout: 10000 }, async () => {
    const events: string[] = [];
    let stdout = '';
    let exitCode: number | null = null;
    const { cmd, args } = tinyChild('printf ok', 'process.stdout.write("ok")');
    await new Promise<void>((resolve, reject) => {
        const child = spawn(cmd, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        ok(typeof child.pid === 'number' && child.pid > 0);
        child.on('spawn', () => events.push('spawn'));
        child.on('error', reject);
        child.stdout?.on('data', (chunk) => { events.push('stdout:data'); stdout += decodeUtf8(chunk); });
        child.stdout?.on('end', () => events.push('stdout:end'));
        child.on('exit', (code) => { events.push('exit'); exitCode = code; });
        child.on('close', () => {
            events.push('close');
            resolve();
        });
    });

    strictEqual(stdout, 'ok');
    strictEqual(exitCode, 0);
    strictEqual(events[0], 'spawn');
    ok(events.includes('stdout:data'));
    ok(events.indexOf('spawn') < events.indexOf('stdout:data'));
    ok(events.indexOf('spawn') < events.indexOf('exit'));
    ok(events.indexOf('exit') < events.indexOf('close'));
});

for (const [stream, name] of [
    ['stdout', 'child_process: execFile enforces stdout maxBuffer before callback'],
    ['stderr', 'child_process upstream: execFile enforces stderr maxBuffer before callback'],
] as const) {
    Deno.test({ name, timeout: 10000 }, async () => {
        const { cmd, args } = tinyChild(
            `printf 'yikes!\\n'${stream === 'stderr' ? ' >&2' : ''}`,
            `process.${stream}.write("yikes!\\n");`,
        );
        const result = await new Promise<{ err: ExecException | null; output: Buffer }>((resolve) => {
            execFile(cmd, args, { encoding: 'buffer', maxBuffer: 3 }, (err, stdout, stderr) => {
                resolve({ err, output: stream === 'stdout' ? stdout : stderr });
            });
        });
        ok(result.err);
        strictEqual(result.err?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        strictEqual(result.err?.message, `${stream} maxBuffer length exceeded`);
        ok(Buffer.isBuffer(result.output));
        strictEqual(result.output.toString('utf8'), 'yik');
    });
}

Deno.test({ name: 'child_process: execFile maxBuffer preserves decoded Unicode text', timeout: 10000 }, async () => {
    // Octal escapes: /bin/sh printf predates \x support.
    const { cmd, args } = tinyChild(
        "printf '\\342\\202\\254\\342\\202\\254'",
        'process.stdout.write(String.fromCharCode(0x20ac, 0x20ac))',
    );
    const result = await new Promise<{ err: ExecException | null; stdout: string }>((resolve) => {
        execFile(cmd, args, { maxBuffer: 4 }, (err, stdout) => resolve({ err, stdout }));
    });
    strictEqual(result.err?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    strictEqual(result.stdout, String.fromCharCode(0x20ac, 0x20ac));
});

Deno.test({
    name: 'child_process upstream: shell true passes arguments and supports shell pipelines',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    const echo = spawn('echo', ['foo'], { shell: true });
    const echoOut = await readChildStdout(echo);
    strictEqual(echo.spawnargs.at(-1)?.replace(/"/g, ''), 'echo foo');
    strictEqual(echoOut.trim(), 'foo');

    const piped = spawn('echo bar | cat', { shell: true });
    const pipedOut = await readChildStdout(piped);
    strictEqual(pipedOut.trim(), 'bar');
});

Deno.test({ name: 'child_process upstream: spawn missing command emits platform errno', timeout: 10000 }, async () => {
    const err = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
        const child = spawn('no-such-command-for-cno-tests');
        child.on('error', (error) => resolve(error as NodeJS.ErrnoException));
        child.on('exit', () => reject(new Error('missing command should not exit normally')));
    });

    if (Deno.build.os === 'windows') strictEqual(err.errno, -4058);
    else strictEqual(err.errno, -2);
});

Deno.test({
    name: 'child_process: shell true preserves batch arguments and direct exe spawn works',
    ignore: Deno.build.os !== 'windows',
    timeout: 20000,
}, async () => {
    await withTempDir('child-process-batcve', async (dir) => {
        const bat = join(dir, 'hello.bat');
        fs.writeFileSync(bat, '@echo off\r\necho HELLO_FROM_BAT args=[%*]\r\n');
        const evil = 'a" & echo INJECTED & rem "b';

        // `shell: true` is the documented escape hatch: it runs, and the argument
        // stays one literal token inside the brackets (no separate INJECTED line).
        const viaShell = spawnSync(bat, [evil], { encoding: 'utf8', shell: true });
        strictEqual(viaShell.status, 0);
        const shellOut = String(viaShell.stdout ?? '');
        strictEqual(shellOut.includes('HELLO_FROM_BAT'), true, shellOut);
        strictEqual(/args=\[[^\]\r\n]*INJECTED[^\]\r\n]*\]/.test(shellOut), true, shellOut);
        strictEqual(/^INJECTED/m.test(shellOut), false, `INJECTED must stay inside args=[…]: ${shellOut}`);

        // A real .exe is unaffected, including the extensionless PATHEXT form.
        const exe = spawnSync(Deno.execPath(), ['--version'], { encoding: 'utf8' });
        strictEqual(exe.status, 0);
    });
});

// Every entry point, plain AND injecting, against the payload. The whole point of
// the guard is that `INJECTED` never executes, so each case asserts on the child's
// actual output rather than only on the error shape. Error shapes below were all
// measured against real Node v24.18 on Windows.
//
// exec/execSync are deliberately NOT refused: they pass `shell: options.shell ?? true`,
// and Node exempts them the same way, so they DO run the injected command. That is
// upstream behaviour, not a cno bug — asserting it here stops someone "fixing" it
// into a divergence.
Deno.test({
    name: 'child_process: CVE-2024-27980 entry-point matrix (spawn/spawnSync/execFile/execFileSync refuse, exec/execSync exempt)',
    ignore: Deno.build.os !== 'windows',
    timeout: 30000,
}, async () => {
    await withTempDir('child-process-batmatrix', async (dir) => {
        const bat = join(dir, 'hello.bat');
        fs.writeFileSync(bat, '@echo off\r\necho HELLO_BAT args=[%*]\r\n');
        const cmdFile = join(dir, 'hello.cmd');
        fs.writeFileSync(cmdFile, '@echo off\r\necho HELLO_CMD args=[%*]\r\n');
        const batchFiles = [['bat', bat], ['cmd', cmdFile], ['BAT-upper', bat.toUpperCase()]] as const;
        const EVIL = 'a" & echo INJECTED & rem "b';
        const quoted = (p: string) => `"${p}"`;

        const noInjection = (out: string, label: string) => {
            strictEqual(out.includes('INJECTED'), false, `${label}: injected command ran: ${out}`);
        };

        // --- spawn: throws synchronously, bare `spawn EINVAL` (no path/spawnargs).
        for (const [label, file] of batchFiles) {
            for (const [argLabel, args] of [['plain', ['plainarg']], ['injecting', [EVIL]]] as const) {
                throws(() => spawn(file, args).on('error', () => {}), (err: NodeJS.ErrnoException) => {
                    strictEqual(err.code, 'EINVAL');
                    strictEqual(err.errno, -4071);
                    strictEqual(err.message, 'spawn EINVAL');
                    strictEqual(err.syscall, 'spawn');
                    deepStrictEqual(Object.keys(err), ['errno', 'code', 'syscall']);
                    return true;
                }, `spawn ${label}/${argLabel} must throw`);
            }
        }

        // --- spawnSync: reports via `error`, status null, and carries path/spawnargs.
        for (const [label, file] of batchFiles) {
            for (const [argLabel, args] of [['plain', ['plainarg']], ['injecting', [EVIL]]] as const) {
                const r = spawnSync(file, args, { encoding: 'utf8' });
                const out = String(r.stdout ?? '') + String(r.stderr ?? '');
                noInjection(out, `spawnSync ${label}/${argLabel}`);
                strictEqual(/HELLO_(BAT|CMD)/.test(out), false, `spawnSync ${label}/${argLabel}: script ran`);
                strictEqual(r.status, null);
                const err = r.error as NodeJS.ErrnoException;
                strictEqual(err?.code, 'EINVAL');
                strictEqual(err?.errno, -4071);
                strictEqual(err?.syscall, `spawnSync ${file}`);
                strictEqual(err?.message, `spawnSync ${file} EINVAL`);
                strictEqual(err?.path, file);
                deepStrictEqual(Reflect.get(err, 'spawnargs'), args);
            }
        }

        // --- execFile: delegates to spawn, so it throws synchronously too.
        for (const [argLabel, args] of [['plain', ['plainarg']], ['injecting', [EVIL]]] as const) {
            throws(
                () => execFile(bat, args, () => {}),
                { code: 'EINVAL', message: 'spawn EINVAL' },
                `execFile ${argLabel}`,
            );
        }

        // --- execFileSync: rethrows the spawnSync error, decorated with the result.
        for (const [argLabel, args] of [['plain', ['plainarg']], ['injecting', [EVIL]]] as const) {
            throws(() => {
                execFileSync(bat, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
            }, (err: NodeJS.ErrnoException) => {
                noInjection(String(Reflect.get(err, 'stdout') ?? ''), `execFileSync ${argLabel}`);
                strictEqual(err.code, 'EINVAL');
                strictEqual(Reflect.get(err, 'status'), null);
                // Node builds this by ObjectAssign(err, result), so `error` is the error
                // itself. Callers doing `e.error?.code` rely on it being present.
                strictEqual(Reflect.get(err, 'error'), err);
                return true;
            }, `execFileSync ${argLabel} must throw`);
        }

        // --- exec / execSync: EXEMPT (shell ?? true), matching Node. They run, and
        // the injected command DOES execute — cmd.exe re-parses the string. Asserted
        // so the exemption stays deliberate and visible.
        const execOut = await new Promise<string>((resolve) => {
            exec(`${quoted(bat)} plainarg`, (_e, stdout, stderr) => resolve(String(stdout) + String(stderr)));
        });
        strictEqual(execOut.includes('HELLO_BAT'), true, execOut);
        noInjection(execOut, 'exec plain');

        const execEvil = await new Promise<string>((resolve) => {
            exec(`${quoted(bat)} "${EVIL.replace(/"/g, '""')}"`, (_e, stdout, stderr) => resolve(String(stdout) + String(stderr)));
        });
        strictEqual(execEvil.includes('INJECTED'), true, `exec is shell-exempt like Node: ${execEvil}`);

        const execSyncPlain = String(execSync(`${quoted(bat)} plainarg`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
        strictEqual(execSyncPlain.includes('HELLO_BAT'), true, execSyncPlain);
        noInjection(execSyncPlain, 'execSync plain');
        const execSyncEvil = String(execSync(`${quoted(bat)} "${EVIL.replace(/"/g, '""')}"`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
        strictEqual(execSyncEvil.includes('INJECTED'), true, `execSync is shell-exempt like Node: ${execSyncEvil}`);
    });
});

Deno.test({
    name: 'child_process: extensionless command resolving to .bat is ENOENT and never runs (PATHEXT)',
    ignore: Deno.build.os !== 'windows',
    timeout: 20000,
}, async () => {
    await withTempDir('child-process-pathext-bat', async (dir) => {
        fs.writeFileSync(join(dir, 'build.bat'), '@echo off\r\necho HELLO_BUILD args=[%*]\r\n');
        const spec = join(dir, 'build');
        const EVIL = 'a" & echo INJECTED & rem "b';

        const sync = spawnSync(spec, [EVIL], { encoding: 'utf8' });
        const syncOut = String(sync.stdout ?? '') + String(sync.stderr ?? '');
        strictEqual(syncOut.includes('INJECTED'), false, `injected command ran: ${syncOut}`);
        strictEqual(syncOut.includes('HELLO_BUILD'), false, `batch file ran: ${syncOut}`);
        const syncErr = sync.error as NodeJS.ErrnoException;
        strictEqual(syncErr?.code, 'ENOENT');
        strictEqual(syncErr?.errno, -4058);
        strictEqual(syncErr?.message, `spawnSync ${spec} ENOENT`);
        strictEqual(syncErr?.path, spec);
        // Node's ENOENT carries spawnargs, and the key order is errno-first.
        deepStrictEqual(Reflect.get(syncErr, 'spawnargs'), [EVIL]);
        deepStrictEqual(Object.keys(syncErr), ['errno', 'code', 'syscall', 'path', 'spawnargs']);

        // Async spawn defers ENOENT to the 'error' event (unlike EINVAL).
        const asyncErr = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
            const child = spawn(spec, [EVIL]);
            let out = '';
            child.stdout?.on('data', (c) => { out += decodeUtf8(c); });
            child.on('error', (e) => {
                strictEqual(out.includes('INJECTED'), false, out);
                resolve(e as NodeJS.ErrnoException);
            });
            child.on('exit', () => reject(new Error('must not exit normally')));
        });
        strictEqual(asyncErr.code, 'ENOENT');
        deepStrictEqual(Reflect.get(asyncErr, 'spawnargs'), [EVIL]);
    });
});

// Relative commands resolve against the CHILD's cwd. Node runs
// `spawnSync('./tool.exe', { cwd: dir })` when dir holds the file even though the
// parent cwd does not (measured on v24.18). cno's native layer resolves against the
// parent instead — CreateProcessW(NULL, cmdline, …) parses the program out of the
// command line, and lpCurrentDirectory only sets where the child starts — so the JS
// layer pre-resolves to an absolute path. Regressing that turns a working spawn into
// a spurious ENOENT.
Deno.test({
    name: 'child_process: relative command resolves against options.cwd, not the parent cwd',
    ignore: Deno.build.os !== 'windows',
    timeout: 20000,
}, async () => {
    await withTempDir('child-process-relcwd', async (dir) => {
        // A real executable is required — copy one that is guaranteed present.
        const src = join(Deno.env.get('SystemRoot') ?? 'C:\\Windows', 'System32', 'where.exe');
        const tool = join(dir, 'tool.exe');
        fs.copyFileSync(src, tool);

        const viaCwd = spawnSync('./tool.exe', ['/?'], { encoding: 'utf8', cwd: dir });
        strictEqual(viaCwd.error, undefined, String(viaCwd.error?.message));
        strictEqual(viaCwd.status, 0);

        // The extensionless PATHEXT form must work the same way.
        const extensionless = spawnSync('./tool', ['/?'], { encoding: 'utf8', cwd: dir });
        strictEqual(extensionless.error, undefined, String(extensionless.error?.message));
        strictEqual(extensionless.status, 0);

        // Without cwd it is genuinely missing, and spawnfile keeps the caller's spec.
        const missing = spawnSync('./tool.exe', ['/?'], { encoding: 'utf8' });
        strictEqual((missing.error as NodeJS.ErrnoException | undefined)?.code, 'ENOENT');

        const child = spawn('./tool.exe', ['/?'], { cwd: dir, stdio: 'ignore' });
        strictEqual(child.spawnfile, './tool.exe');
        deepStrictEqual(child.spawnargs, ['./tool.exe', '/?']);
        await new Promise<void>((resolve) => child.on('close', () => resolve()));
    });
});

Deno.test({ name: 'child_process: native spawn failures preserve errno and delivery', timeout: 15000 }, async () => {
    await withTempDir('child-process-dirspawn', async (dir) => {
        const sub = join(dir, 'adir');
        const file = join(dir, 'file');
        const missing = join(dir, 'missing');
        fs.mkdirSync(sub);
        fs.writeFileSync(file, 'not a directory');
        const windows = Deno.build.os === 'windows';
        for (const { command, cwd, code } of [
            { command: sub, cwd: undefined, code: windows ? 'ENOENT' : 'EACCES' },
            { command: join(file, 'missing'), cwd: undefined, code: windows ? 'ENOENT' : 'ENOTDIR' },
            { command: missing, cwd: undefined, code: 'ENOENT' },
            { command: process.execPath, cwd: file, code: windows ? 'ENOENT' : 'ENOTDIR' },
            { command: process.execPath, cwd: missing, code: 'ENOENT' },
        ]) {
            const args = ['x'];
            const options = { cwd, stdio: 'ignore' as const };
            const result = spawnSync(command, args, options);
            const error = result.error as NodeJS.ErrnoException;
            ok(error instanceof Error, `${command} must fail with an Error`);
            strictEqual(error.code, code);
            strictEqual(error.errno, Reflect.get(nativeError.errno, code));
            strictEqual(error.syscall, `spawnSync ${command}`);
            strictEqual(error.path, command);
            strictEqual(error.message, `spawnSync ${command} ${code}`);
            deepStrictEqual(error.spawnargs, args);
            strictEqual(result.status, null);

            if (code === 'ENOTDIR') {
                throws(() => spawn(command, args, options), (error: NodeJS.ErrnoException) => {
                    strictEqual(error.code, code);
                    strictEqual(error.errno, nativeError.errno.ENOTDIR);
                    strictEqual(error.message, 'spawn ENOTDIR');
                    strictEqual(error.syscall, 'spawn');
                    strictEqual(error.path, undefined);
                    strictEqual(error.spawnargs, undefined);
                    return true;
                });
            } else {
                const asyncError = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
                    const child = spawn(command, args, options);
                    let failure: NodeJS.ErrnoException | undefined;
                    child.once('error', error => { failure = error as NodeJS.ErrnoException; });
                    child.once('spawn', () => reject(new Error('must not spawn')));
                    child.once('exit', () => reject(new Error('must not exit')));
                    child.once('close', () => {
                        if (failure) resolve(failure);
                        else reject(new Error('close must follow error'));
                    });
                });
                strictEqual(asyncError.code, code);
                strictEqual(asyncError.errno, error.errno);
                strictEqual(asyncError.message, `spawn ${command} ${code}`);
                strictEqual(asyncError.syscall, `spawn ${command}`);
                strictEqual(asyncError.path, command);
                deepStrictEqual(asyncError.spawnargs, args);
                deepStrictEqual(Object.keys(asyncError), ['errno', 'code', 'syscall', 'path', 'spawnargs']);
            }
        }
    });
});

Deno.test({ name: 'child_process: execFile error decoration matches Node per failure kind', timeout: 20000 }, async () => {
    const missing = await new Promise<NodeJS.ErrnoException>((resolve) => {
        execFile(join('.', 'no-such-cno-execfile-target'), ['a'], (err) => resolve(err as NodeJS.ErrnoException));
    });
    strictEqual(missing.code, 'ENOENT');
    strictEqual(Reflect.has(missing, 'killed'), false, 'spawn error must not carry killed');
    strictEqual(Reflect.has(missing, 'signal'), false, 'spawn error must not carry signal');
    ok(Reflect.has(missing, 'cmd'), 'spawn error must carry cmd');

    const exited = await new Promise<NodeJS.ErrnoException>((resolve) => {
        const { cmd, args } = tinyChild('exit 7', 'process.exit(7)');
        execFile(cmd, args, (err) => resolve(err as NodeJS.ErrnoException));
    });
    strictEqual(exited.code as unknown as number, 7);
    strictEqual(Reflect.get(exited, 'killed'), false);
    strictEqual(Reflect.get(exited, 'signal'), null);

    const overflow = await new Promise<NodeJS.ErrnoException>((resolve) => {
        const { cmd, args } = tinyChild(
            "head -c 5000 /dev/zero | tr '\\0' x",
            'process.stdout.write("x".repeat(5000))',
        );
        execFile(cmd, args, { maxBuffer: 10 }, (err) => resolve(err as NodeJS.ErrnoException));
    });
    strictEqual(overflow.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    strictEqual(Reflect.has(overflow, 'killed'), false, 'maxBuffer error must not carry killed');
    strictEqual(Reflect.has(overflow, 'signal'), false, 'maxBuffer error must not carry signal');
    for (const error of [missing, exited, overflow]) strictEqual(Reflect.get(error, 'timedOut'), false);
});

// execSync/execFileSync throw an Error carrying the whole spawnSync result. Node
// builds it with ObjectAssign(err, result), so a result that has an `error` yields a
// self-referencing `error` key — and a plain non-zero exit has no `error` key at all.
Deno.test({ name: 'child_process: execFileSync/execSync error carries the spawnSync result shape', timeout: 20000 }, () => {
    const { cmd, args } = tinyChild('exit 3', 'process.exit(3)');
    throws(() => {
        execFileSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    }, (err: NodeJS.ErrnoException) => {
        strictEqual(Reflect.get(err, 'status'), 3);
        strictEqual(Reflect.has(err, 'error'), false, 'a plain non-zero exit has no `error` key');
        deepStrictEqual(Object.keys(err), ['status', 'signal', 'output', 'pid', 'stdout', 'stderr']);
        return true;
    }, 'non-zero exit must throw');

    throws(() => {
        execFileSync(join('.', 'no-such-cno-execfilesync-target'), ['a'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    }, (err: NodeJS.ErrnoException) => {
        strictEqual(err.code, 'ENOENT');
        strictEqual(Reflect.get(err, 'error'), err, '`error` must be the error itself');
        strictEqual(Reflect.get(err, 'status'), null);
        return true;
    }, 'missing command must throw');
});

Deno.test({ name: 'child_process: kill can escalate after an ignored signal', timeout: 10000, ignore: Deno.build.os === 'windows' }, () => withForkScript('child-process-kill-escalation', `
    process.on('SIGTERM', () => {});
    process.send('ready');
    setInterval(() => {}, 1000);
`, async (child) => {
    try {
        const closed = new Promise<void>((resolve, reject) => {
            child.on('error', reject);
            child.on('close', () => resolve());
        });
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('child did not become ready')), 5000);
            child.on('error', (error) => { clearTimeout(timer); reject(error); });
            child.on('message', (message) => {
                if (message === 'ready') {
                    clearTimeout(timer);
                    resolve();
                }
            });
        });
        strictEqual(child.kill('SIGTERM'), true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        strictEqual(child.exitCode, null);
        strictEqual(child.signalCode, null);
        strictEqual(child.kill('SIGKILL'), true);
        await closed;
        strictEqual(child.signalCode, 'SIGKILL');
    } finally {
        try { child.kill('SIGKILL'); } catch {}
    }
}));

Deno.test({ name: 'child_process upstream: fork buffers child messages until listener is attached', timeout: 10000 }, () => withForkScript('child-process-ipc-buffer', `
            process.send('hello');
            process.send('world');
            console.error('sent messages');
            process.on('message', (message) => {
                if (message === 'ready') process.disconnect();
            });
        `, async (child) => {
    const messages: unknown[] = [];
    await new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.stderr?.on('data', (chunk) => {
            if (!String(chunk).includes('sent messages')) return;
            child.on('message', (message) => messages.push(message));
            child.send('ready');
        });
        child.on('close', () => resolve());
    });

    deepStrictEqual(messages, ['hello', 'world']);
}));

Deno.test({ name: 'child_process: fork child exits after IPC listener is removed', timeout: 10000 }, () => withForkScript('child-process-ipc-unref', `
            const onMessage = () => {};
            process.on('message', onMessage);
            process.off('message', onMessage);
            process.stdout.write('removed');
        `, async (child) => {
    const timeout = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
    }, 3000);

    try {
        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>((resolve, reject) => {
            let stdout = '';
            child.stdout?.on('data', (chunk) => (stdout += decodeUtf8(chunk)));
            child.on('error', reject);
            child.on('close', (code, signal) => resolve({ code, signal, stdout }));
        });
        strictEqual(result.code, 0);
        strictEqual(result.signal, null);
        strictEqual(result.stdout, 'removed');
    } finally {
        clearTimeout(timeout);
        try { child.kill('SIGKILL'); } catch {}
    }
}));

Deno.test({ name: 'child_process upstream: fork json IPC serializes typed array views as arrays', timeout: 10000 }, () => withForkScript('child-process-ipc-json', `
            const shared = new SharedArrayBuffer(3);
            new Uint8Array(shared).set([4, 5, 6]);
            process.send({
                bytes: new Uint8Array([1, 2, 3]),
                nested: { shared: new Uint8Array(shared) },
            });
            process.disconnect();
        `, async (child) => {
    const message = await new Promise<unknown>((resolve, reject) => {
        child.on('message', resolve);
        child.on('error', reject);
    });

    deepStrictEqual(message, {
        bytes: [1, 2, 3],
        nested: { shared: [4, 5, 6] },
    });
}));

Deno.test({ name: 'child_process: fork buffers early process messages and preserves serialization', timeout: 15000 }, async () => {
    for (const serialization of ['json', 'advanced'] as const) {
        const advanced = serialization === 'advanced';
        await withForkScript(`child-process-ipc-${serialization}-early`, `
            const sequences = [];
            let attaching = false;
            let synchronous = false;
            process.on('disconnect', () => process.stdout.write('disconnect\\n'));
            function receive(message) {
                synchronous ||= attaching;
                sequences.push(message.sequence);
                if (sequences.length === 1) process.on('message', receive);
                if (sequences.length !== 3) return;
                process.send({
                    sequences, synchronous,
                    big: message.big + ${advanced ? '1n' : '1'},
                    view: new Uint8Array([4, 5, 6]),
                    receivedView: Array.from(message.view),
                    mapValue: ${advanced ? "message.map.get('key')" : 'message.map.key'},
                    setHas: ${advanced ? 'message.set.has(7)' : 'message.set.includes(7)'},
                });
                process.disconnect();
            }
            setTimeout(() => {
                attaching = true;
                process.${advanced ? 'prependOnceListener' : 'once'}('message', receive);
                attaching = false;
            }, 25);
        `, async (child) => {
            let stderr = '';
            let stdout = '';
            const replies: unknown[] = [];
            const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
            child.stderr?.on('data', chunk => { stderr += decodeUtf8(chunk); });
            child.stdout?.on('data', chunk => { stdout += decodeUtf8(chunk); });
            child.on('message', message => replies.push(message));
            let deadline: ReturnType<typeof setTimeout> | undefined;
            let cleanupDeadline: ReturnType<typeof setTimeout> | undefined;
            try {
                const result = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
                    deadline = setTimeout(() => reject(new Error(`${serialization}: IPC did not settle: ${stderr}`)), 5000);
                    child.once('error', reject);
                    child.once('close', (code, signal) => resolve({ code, signal }));
                    for (let sequence = 0; sequence < 3; sequence++) {
                        strictEqual(child.send({
                            sequence,
                            big: advanced ? 41n : 41,
                            view: new Uint8Array([1, 2, 3]),
                            map: advanced ? new Map([['key', 'value']]) : { key: 'value' },
                            set: advanced ? new Set([7]) : [7],
                        }), true);
                    }
                });
                strictEqual(result.code, 0, stderr);
                strictEqual(result.signal, null, stderr);
                strictEqual(stdout, 'disconnect\n');
                deepStrictEqual(replies, [{
                    sequences: [0, 1, 2], synchronous: false,
                    big: advanced ? 42n : 42,
                    view: advanced ? new Uint8Array([4, 5, 6]) : [4, 5, 6],
                    receivedView: [1, 2, 3], mapValue: 'value', setHas: true,
                }]);
            } finally {
                clearTimeout(deadline);
                child.kill('SIGKILL');
                await Promise.race([
                    closed,
                    new Promise<void>((resolve) => { cleanupDeadline = setTimeout(resolve, 1000); }),
                ]);
                clearTimeout(cleanupDeadline);
            }
        }, { serialization });
    }
});

Deno.test({ name: 'child_process upstream: send after IPC close reports ERR_IPC_CHANNEL_CLOSED', timeout: 10000 }, () => withForkScript('child-process-ipc-closed', 'process.disconnect();\n', async (child) => {
    const code = await new Promise<string | undefined>((resolve, reject) => {
        child.on('error', reject);
        child.on('disconnect', () => {
            const sent = child.send('late', (error) => resolve((error as NodeJS.ErrnoException | null)?.code));
            strictEqual(sent, false);
        });
    });

    strictEqual(code, 'ERR_IPC_CHANNEL_CLOSED');
}));

Deno.test({ name: 'child_process upstream: spawn supports ipc stdio entry outside fd 3 tuple shape', timeout: 10000 }, async () => {
    await withTempDir('child-process-stdio-ipc', async (dir) => {
        const script = join(dir, 'child.mjs');
        fs.writeFileSync(script, `
            import process from 'node:process';
            process.send('hahah');
        `);

        const child = spawn(process.execPath, ['--no-lock', script], {
            stdio: ['ipc', 'ignore', 'ignore'],
            env: { ...process.env, CTS_DISABLE_CACHE: 'true' },
        });
        const message = await new Promise<unknown>((resolve, reject) => {
            child.on('message', resolve);
            child.on('error', reject);
        });

        strictEqual(message, 'hahah');
        child.kill();
    });
});

Deno.test({ name: 'child_process upstream: spawn exposes extra pipe stdio entries by fd index', timeout: 10000 }, async () => {
    await withTempDir('child-process-extra-pipes', async (dir) => {
        const script = join(dir, 'child.mjs');
        fs.writeFileSync(script, `
            const streams = import.meta.use('streams');
            const engine = import.meta.use('engine');
            const pipe = new streams.Pipe();
            pipe.open(4);
            pipe.onread = (data, err) => {
                if (err) {
                    console.error(String(err));
                    pipe.close();
                    process.exit(1);
                    return;
                }
                if (!data) {
                    pipe.close();
                    return;
                }
                if (engine.decodeString(data) === 'start') {
                    pipe.write(engine.encodeString('hello world'))
                        .then(() => pipe.close());
                }
            };
            pipe.startRead();
        `);

        const child = spawn(process.execPath, ['--no-lock', script], {
            stdio: ['ignore', 'ignore', 'inherit', 'ignore', 'pipe'],
            env: { ...process.env, CTS_DISABLE_CACHE: 'true' },
        });
        const extra = child.stdio[4];
        ok(extra, 'child.stdio[4] must expose the requested extra pipe');
        strictEqual(child.stdio[3], null);

        const result = await new Promise<{ code: number | null; got: string }>((resolve, reject) => {
            let got = '';
            extra.on('data', (chunk) => { got += decodeUtf8(chunk); });
            extra.on('error', reject);
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, got }));
            extra.write('start');
        });

        strictEqual(result.code, 0);
        strictEqual(result.got, 'hello world');
    });
});

// The IPC channel must be DUPLEX. An anonymous _pipe() on Windows is
// unidirectional: child->parent worked while every parent->child send() failed
// EPIPE (-4047). Node reference, measured on v24.18.0: send() === true, then
// messages ["ready", {"echo":{"hello":1}}].
Deno.test({ name: 'child_process upstream: fork IPC round-trips parent send to child and back', timeout: 15000 }, () => withForkScript('child-process-ipc-roundtrip', `
            process.send('ready');
            process.on('message', (m) => {
                process.send({ echo: m });
                process.disconnect();
            });
        `, async (child) => {
    const messages: unknown[] = [];
    let sendReturned: unknown = '<send never called>';
    let sendCallbackError: unknown = '<callback never fired>';

    try {
        await new Promise<void>((resolve, reject) => {
            child.on('error', reject);
            child.on('message', (message) => {
                messages.push(message);
                if (messages.length !== 1) return;
                sendReturned = child.send({ hello: 1 }, (error) => {
                    sendCallbackError = error === null || error === undefined ? null : String(error);
                });
            });
            child.on('close', () => resolve());
        });

        deepStrictEqual(messages[0], 'ready', 'child->parent direction must deliver the first message');
        strictEqual(sendReturned, true, `parent->child send() must return true, got ${String(sendReturned)} (callback error: ${String(sendCallbackError)})`);
        strictEqual(sendCallbackError, null, `send() must not report a write error, got ${String(sendCallbackError)}`);
        deepStrictEqual(messages, ['ready', { echo: { hello: 1 } }], 'the child must receive the payload and echo it back');
    } finally {
        try { child.kill('SIGKILL'); } catch {}
    }
}));

Deno.test({ name: 'child_process upstream: fork IPC survives repeated parent sends in both directions', timeout: 15000 }, () => withForkScript('child-process-ipc-pingpong', `
            process.on('message', (m) => {
                if (m === 'stop') { process.disconnect(); return; }
                process.send(m * 2);
            });
            process.send('go');
        `, async (child) => {
    const replies: number[] = [];
    const sendResults: unknown[] = [];
    const sendErrors: string[] = [];
    // Supplying a callback keeps a write failure off the 'error' event, so a
    // broken channel surfaces as a failed assertion rather than a rejection.
    const record = (error: Error | null) => { if (error) sendErrors.push(String(error)); };

    try {
        await new Promise<void>((resolve, reject) => {
            child.on('error', reject);
            child.on('message', (message) => {
                if (message === 'go') {
                    for (const n of [1, 2, 3, 4, 5]) sendResults.push(child.send(n, record));
                    // Nothing will come back on a broken channel; stop waiting.
                    if (sendResults.some((r) => r === false)) child.kill('SIGKILL');
                    return;
                }
                replies.push(message as number);
                if (replies.length === 5) sendResults.push(child.send('stop', record));
            });
            child.on('close', () => resolve());
        });

        deepStrictEqual(sendErrors, [], `no send() may report a write error, got ${sendErrors.join('; ')}`);
        deepStrictEqual(sendResults, [true, true, true, true, true, true], 'every send() must succeed');
        deepStrictEqual(replies, [2, 4, 6, 8, 10], 'each payload must reach the child intact');
    } finally {
        try { child.kill('SIGKILL'); } catch {}
    }
}));

Deno.test({ name: 'child_process upstream: fork execArgv conditions affect child package exports', timeout: 10000 }, async () => {
    await withTempDir('child-process-fork-conditions', async (dir) => {
        const pkgDir = join(dir, 'node_modules', 'test-pkg');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'test-pkg',
            exports: {
                '.': {
                    custom: './custom.cjs',
                    default: './default.cjs',
                },
            },
        }));
        fs.writeFileSync(join(pkgDir, 'default.cjs'), 'module.exports = { type: "default" };\n');
        fs.writeFileSync(join(pkgDir, 'custom.cjs'), 'module.exports = { type: "custom" };\n');
        const script = join(dir, 'child.js');
        fs.writeFileSync(script, `
            const pkg = require('test-pkg');
            process.send({ type: pkg.type, execArgv: process.execArgv });
            process.disconnect();
        `);

        const run = (execArgv?: string[]) => new Promise<any>((resolve, reject) => {
            const child = fork(script, [], {
                silent: true,
                cwd: dir,
                execArgv,
                env: { ...process.env, CTS_DISABLE_CACHE: 'true' },
            });
            child.on('message', resolve);
            child.on('error', reject);
        });

        const plain = await run();
        strictEqual(plain.type, 'default');

        const longFlag = await run(['--conditions=custom']);
        strictEqual(longFlag.type, 'custom');
        deepStrictEqual(longFlag.execArgv, ['--conditions=custom']);

        const shortFlag = await run(['-C', 'custom']);
        strictEqual(shortFlag.type, 'custom');
        deepStrictEqual(shortFlag.execArgv, ['-C', 'custom']);

        const denoStyle = await run(['--conditions=custom', 'run', '-A']);
        strictEqual(denoStyle.type, 'custom');
        deepStrictEqual(denoStyle.execArgv, ['--conditions=custom']);
    });
});
