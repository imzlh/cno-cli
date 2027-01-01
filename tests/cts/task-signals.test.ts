import { ok, rejects, strictEqual } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChildSignalMode, runTaskChild, taskShellArgv, TaskRunner } from '../../src/tasks/index.ts';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';
import { withTaskLock } from '../_helpers/task';
import { withPosixTempDir } from '../_helpers/temp';
import { withTimeout } from '../_helpers/timeout';

const signalNumbers = import.meta.use('signals').signals;

const cno = Deno.execPath().replace(/ \(deleted\)$/, '');
const caught = "trap 'exit 0' INT QUIT TSTP TTIN TTOU; read marker; echo READY; read ignored; exit 1";
const ordinary = 'exec cat';
const terminalSignals = ['SIGINT', 'SIGQUIT', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU'] as const;

async function readMarker(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string) {
    let output = '';
    while (!output.includes(marker)) {
        const { value, done } = await reader.read();
        ok(!done, `child closed stdout before ${marker}: ${output}`);
        output += decodeUtf8(value);
    }
}

async function signalTask(cwd: string, args: string[], signal: Deno.Signal, target: 'group' | 'parent') {
    const child = new Deno.Command('setsid', {
        args, cwd, stdin: 'piped', stdout: 'piped', stderr: 'inherit', env: { CTS_SILENT: 'true' },
    }).spawn();
    const reader = child.stdout.getReader();
    const writer = child.stdin.getWriter();
    try {
        await withTimeout(Promise.race([
            Promise.all([writer.write(encodeUtf8('READY\n')), readMarker(reader, 'READY')]),
            child.status.then(status => { throw new Error(`task exited before ${signal}: ${status.code}`); }),
        ]), 5_000, `${signal} leaf readiness`);
        Deno.kill(target === 'group' ? -child.pid : child.pid, signal);
        return await withTimeout(child.status, 5_000, `${signal} task exit`);
    } finally {
        try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
        await Promise.allSettled([child.status, reader.cancel(), writer.abort()]);
    }
}

Deno.test({
    name: 'cts task cli: terminal signals handled by the foreground task do not kill its parent',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-sigint-parent', async (root) => {
            writeFileSync(join(root, 'deno.json'), JSON.stringify({ tasks: { hold: 'deno run -A child.ts' } }));
            writeFileSync(join(root, 'child.ts'), `
                const keepAlive = setInterval(() => {}, 1000);
                for (const signal of ['SIGINT', 'SIGQUIT', 'SIGTSTP']) {
                    const { promise, resolve } = Promise.withResolvers<void>();
                    Deno.addSignalListener(signal, resolve);
                    console.log('WAIT_' + signal);
                    await promise;
                    Deno.removeSignalListener(signal, resolve);
                }
                clearInterval(keepAlive);
                console.log('CHILD_DONE');
            `);
            const command = `'${cno.replaceAll("'", "'\\''")}' task -q hold`;
            const child = new Deno.Command('script', {
                args: ['-qec', command, '/dev/null'],
                cwd: root, stdin: 'piped', stdout: 'piped', stderr: 'inherit', env: { CTS_SILENT: 'true' },
            }).spawn();
            const reader = child.stdout.getReader();
            const writer = child.stdin.getWriter();
            try {
                for (const [signal, key] of [['SIGINT', 3], ['SIGQUIT', 28], ['SIGTSTP', 26]] as const) {
                    await withTimeout(readMarker(reader, 'WAIT_' + signal), 5_000, signal);
                    await writer.write(Uint8Array.of(key));
                }
                await withTimeout(readMarker(reader, 'CHILD_DONE'), 5_000, 'terminal signal sequence');
                await writer.close();
                const status = await withTimeout(child.status, 5_000, 'terminal task exit');
                strictEqual(status.code, 0);
            } finally {
                try { child.kill('SIGKILL'); } catch {}
                await Promise.allSettled([child.status, reader.cancel(), writer.abort()]);
            }
        });
    },
});

Deno.test({
    name: 'cts task shell fallback: terminal signal status follows the leaf command',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-shell-signal', async (root) => {
            for (const signal of terminalSignals) {
                const status = await signalTask(root, taskShellArgv(`sh -c "${caught}"`), signal, 'group');
                strictEqual(status.code, 0, signal);
                strictEqual(status.signal, null, signal);
            }
            for (const [signal, code] of [['SIGINT', 130], ['SIGQUIT', 131]] as const) {
                const status = await signalTask(root, taskShellArgv(`sh -c "${ordinary}"`), signal, 'group');
                strictEqual(status.code, code, signal);
                strictEqual(status.signal, null, signal);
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
        ok((ignoredSignals() & sigpipeMask) !== 0n, 'task child guard reset SIGPIPE to its default action');
    },
});

Deno.test('cts task signals: cleanup preserves primary failures and spans the complete foreground operation', () => withTaskLock('task-signal-cleanup', async (root, lock) => {
    const signals = import.meta.use('signals');
    const process = import.meta.use('process');
    const originalSignal = signals.signal;
    const originalSpawn = process.spawn;
    const runner = new TaskRunner({}, root, lock, { bun: { shell: 'bun', silent: true } });
    let registered = 0;
    let closeCalls = 0;
    let closeIndex = 0;
    let active = 0;
    let waits = 0;
    let reads = 0;
    let pumped = false;
    let spawnFailure: Error | undefined;
    let closeErrors: unknown[] = [new Error('signal close failed')];
    const cleanupEvents: string[] = [];
    try {
        Reflect.set(signals, 'signal', (signal: CModuleSignals.Signal) => {
            registered++;
            active++;
            return {
                signal,
                close() {
                    closeCalls++;
                    active--;
                    cleanupEvents.push('signal-close');
                    if (closeErrors.length) throw closeErrors[Math.min(closeIndex++, closeErrors.length - 1)];
                },
                [Symbol.toStringTag]: 'Signal Handler',
            };
        });
        let exitCode = 7;
        const pipe = {
            close() {},
            async read(buffer: Uint8Array) {
                if (reads++ > 0) return 0;
                buffer[0] = 65;
                return 1;
            },
            async write() {
                await Promise.resolve();
                strictEqual(active, 1, 'pipeline signal guard closed before pumping finished');
                pumped = true;
            },
            async shutdown() {},
        };
        Reflect.set(process, 'spawn', () => {
            if (spawnFailure) throw spawnFailure;
            return {
                stdin: pipe,
                stdout: pipe,
                wait: async () => {
                    waits++;
                    return { exit_status: exitCode, term_signal: null };
                },
            };
        });
        strictEqual(await runner.runEval('true | false'), 1);
        strictEqual(registered, 0, 'builtin-only pipelines do not need signal watchers');
        for (const { run, pipeline } of [
            { run: () => runTaskChild(['fake-child'], {}, root), pipeline: false },
            { run: () => runTaskChild(['fake-child'], {}, root, ChildSignalMode.Passthrough), pipeline: false },
            { run: () => runner.runEval('cno eval "" | cno eval ""'), pipeline: true },
        ]) {
            registered = closeCalls = closeIndex = waits = reads = 0;
            pumped = false;
            exitCode = 7;
            strictEqual(await run(), 7);
            ok(closeCalls > 0, 'the test must exercise signal guard cleanup');
            strictEqual(closeCalls, registered);
            strictEqual(active, 0);
            if (pipeline) {
                strictEqual(registered, 1, 'pipeline stages share one signal guard');
                strictEqual(waits, 2);
                strictEqual(pumped, true);
            }
            exitCode = 0;
            for (const firstError of [undefined, null]) {
                closeErrors = [firstError, new Error('later signal close failed')];
                closeIndex = reads = 0;
                await rejects(run(), error => {
                    strictEqual(error, firstError,
                        'the first cleanup failure, including undefined/null, must be preserved');
                    return true;
                });
                strictEqual(active, 0);
                strictEqual(closeCalls, registered);
            }
        }
        spawnFailure = new Error('spawn failed');
        for (const mode of [ChildSignalMode.Task, ChildSignalMode.Passthrough]) {
            await rejects(runTaskChild(['fake-child'], {}, root, mode), error => error === spawnFailure);
            strictEqual(active, 0);
            strictEqual(closeCalls, registered);
        }

        closeErrors = [];
        const failedWait = new Error('child wait failed');
        for (const fail of [() => { throw failedWait; }, () => Promise.reject(failedWait)]) {
            let waitCalls = 0;
            let killed = 0;
            cleanupEvents.length = 0;
            Reflect.set(process, 'spawn', () => ({
                wait() {
                    if (waitCalls++ === 0) return fail();
                    return Promise.resolve().then(async () => {
                        await Promise.resolve();
                        cleanupEvents.push('reaped');
                        return { exit_status: 1, term_signal: null };
                    });
                },
                kill(signal: CModuleSignals.Signal) {
                    strictEqual(signal, signals.signals.SIGKILL);
                    killed++;
                },
            }));
            strictEqual(await runner.runEval('cno eval ""'), 1);
            strictEqual(waitCalls, 2);
            strictEqual(killed, 1);
            strictEqual(cleanupEvents.join(','), 'reaped,signal-close');
            strictEqual(active, 0);
        }

        const pendingExit = Promise.withResolvers<CModuleProcess.ExitInfo>();
        let spawned = 0;
        let reaped = 0;
        let closedPipes = 0;
        cleanupEvents.length = 0;
        Reflect.set(process, 'spawn', () => {
            spawned++;
            let waitCalls = 0;
            const pipe = {
                close() { closedPipes++; },
                async read() { throw new Error('pipe read failed'); },
                async write() {},
                async shutdown() {},
            };
            return {
                stdin: pipe, stdout: pipe,
                wait() {
                    if (waitCalls++ === 0) return pendingExit.promise;
                    return Promise.resolve().then(async () => {
                        await Promise.resolve();
                        reaped++;
                        cleanupEvents.push('reaped');
                        return { exit_status: 1, term_signal: null };
                    });
                },
                kill(signal: CModuleSignals.Signal) {
                    strictEqual(signal, signals.signals.SIGKILL);
                    pendingExit.resolve({ exit_status: 1, term_signal: null });
                },
            };
        });
        strictEqual(await runner.runEval('cno eval "" | cno eval ""'), 1);
        strictEqual(spawned, 2);
        strictEqual(reaped, 2);
        ok(closedPipes >= 4);
        strictEqual(cleanupEvents.join(','), 'reaped,reaped,signal-close');
        strictEqual(active, 0);

        const closeFailure = new Error('pipe close failed');
        let completedWaits = 0;
        cleanupEvents.length = 0;
        const source = {
            close() {
                if (completedWaits) {
                    cleanupEvents.push('pipe-close-error');
                    throw closeFailure;
                }
            },
            async read() { return 0; },
        };
        Reflect.set(process, 'spawn', () => ({
            stdout: source,
            async wait() {
                completedWaits++;
                return { exit_status: 0, term_signal: null };
            },
        }));
        await rejects(runner.runEval('cno eval "" | true'), error => error === closeFailure);
        strictEqual(completedWaits, 1);
        strictEqual(cleanupEvents.join(','), 'pipe-close-error,signal-close');
        strictEqual(active, 0);
        strictEqual(closeCalls, registered);
    } finally {
        Reflect.set(signals, 'signal', originalSignal);
        Reflect.set(process, 'spawn', originalSpawn);
    }
}));

Deno.test({
    name: 'cts task child: guard protects terminal signals but forwards or propagates direct signals',
    ignore: Deno.build.os !== 'linux',
    fn() {
        return withPosixTempDir('task-child-signals', async (root) => {
            const taskModule = new URL('../../src/tasks/index.ts', import.meta.url).href;
            writeFileSync(join(root, 'runner.ts'), `
                import { runTaskChild } from ${JSON.stringify(taskModule)};
                Deno.exit(await runTaskChild(['sh', '-c', Deno.args[0]], Deno.env.toObject(), Deno.cwd()));
            `);
            const args = [cno, 'run', 'runner.ts'];
            for (const signal of terminalSignals) {
                const status = await signalTask(root, [...args, caught], signal, 'group');
                strictEqual(status.code, 0, signal);
                strictEqual(status.signal, null, signal);
            }
            for (const signal of ['SIGHUP', 'SIGUSR1', 'SIGTERM'] as const) {
                const status = await signalTask(root, [...args, ordinary], signal, 'parent');
                if (signal === 'SIGTERM') {
                    strictEqual(status.code, 143);
                    strictEqual(status.signal, null);
                } else {
                    strictEqual(status.signal, signal);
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
            writeFileSync(join(root, 'deno.json'), JSON.stringify({
                tasks: { serve: 'cno --no-lock --cached-only run leaf.ts' },
            }));
            writeFileSync(join(root, 'leaf.ts'), `
                Deno.addSignalListener('SIGTERM', () => {
                    Deno.writeTextFileSync('leaf.handled', 'SIGTERM');
                    Deno.exit(0);
                });
                setInterval(() => {}, 1000);
                console.log('READY');
            `);
            const args = [cno, '--no-lock', '--cached-only', 'task', 'serve'];
            const status = await signalTask(root, args, 'SIGTERM', 'parent');
            strictEqual(status.code, 0);
            strictEqual(status.signal, null);
            strictEqual(readFileSync(join(root, 'leaf.handled'), 'utf8'), 'SIGTERM');
        });
    },
});

Deno.test({
    name: 'cli foreground binaries: forward signals, drain handlers and preserve signal versus numeric exits',
    ignore: Deno.build.os !== 'linux',
    timeout: 60000,
    fn() {
        return withPosixTempDir('binary-foreground-signals', async root => {
            const name = 'cno-signal-local';
            const systemName = 'cno-signal-system';
            const cachedName = 'cno-signal-cached';
            const localDir = join(root, 'node_modules', '.bin');
            const systemDir = join(root, 'system-bin');
            const cache = join(root, 'cache');
            const cachedPackage = join(cache, 'npm', cachedName + '@1.0.0');
            for (const directory of [localDir, systemDir, cachedPackage]) Deno.mkdirSync(directory, { recursive: true });
            writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'foreground-signal-fixture', version: '1.0.0' }));
            writeFileSync(join(cachedPackage, 'package.json'), JSON.stringify({
                name: cachedName, version: '1.0.0', bin: { [cachedName]: './leaf' },
            }));
            const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
            const wrapper = '#!/bin/sh\nexec ' + quote(cno) + ' --no-lock --cached-only run '
                + quote(join(root, 'leaf.ts')) + ' "$@"\n';
            for (const path of [join(localDir, name), join(systemDir, systemName), join(cachedPackage, 'leaf')]) {
                writeFileSync(path, wrapper);
                Deno.chmodSync(path, 0o755);
            }
            writeFileSync(join(root, 'leaf.ts'), `
                const [directory, mode, signal] = Deno.args;
                setTimeout(() => Deno.exit(91), 5000);
                if (mode === 'handled' || mode === 'numeric') {
                    let finishing = false;
                    Deno.addSignalListener(signal as Deno.Signal, () => {
                        if (finishing) return;
                        finishing = true;
                        setTimeout(() => {
                            Deno.writeTextFileSync(directory + '/finished', signal);
                            console.log('DONE:' + signal);
                            Deno.exit(mode === 'numeric' ? 130 : 0);
                        }, 100);
                    });
                }
                Deno.writeTextFileSync(directory + '/ready.tmp', String(Deno.pid));
                Deno.renameSync(directory + '/ready.tmp', directory + '/ready');
                if (mode === 'self') {
                    const release = setInterval(() => {
                        try { Deno.statSync(directory + '/release'); } catch (error) {
                            if (error instanceof Deno.errors.NotFound) return;
                            throw error;
                        }
                        clearInterval(release);
                        Deno.kill(Deno.pid, signal as Deno.Signal);
                    }, 5);
                }
            `);
            const forwardedSignals = ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP'] as const;
            const cases = [
                ...forwardedSignals.flatMap(signal => [
                    { signal, mode: 'handled', target: 'group' },
                    { signal, mode: 'handled', target: 'parent' },
                    { signal, mode: 'default', target: 'group' },
                ] as const),
                { signal: 'SIGINT', mode: 'numeric', target: 'group' },
                { signal: 'SIGTERM', mode: 'default', target: 'parent' },
                { signal: 'SIGTERM', mode: 'self', target: 'none' },
                { signal: 'SIGUSR1', mode: 'handled', target: 'parent' },
            ] as const;
            const invocations = [
                ['bun', 'x', '--no-install', name],
                ['bun', 'run', systemName],
                ['exec', '--cache-dir=' + cache, cachedName],
            ];
            let index = 0;
            for (const invocation of invocations) for (const entry of cases) {
                const directory = join(root, String(index++));
                Deno.mkdirSync(directory);
                const label = invocation.join(' ') + ': ' + entry.mode + ' ' + entry.target + ' ' + entry.signal;
                const child = new Deno.Command('setsid', {
                    args: [cno, '--no-lock', '--cached-only', ...invocation, directory, entry.mode, entry.signal],
                    cwd: root, stdin: 'null', stdout: 'piped', stderr: 'piped',
                    env: {
                        CTS_SILENT: 'true', BUN_OPTIONS: '', NODE_OPTIONS: '',
                        PATH: systemDir + ':' + (Deno.env.get('PATH') ?? ''),
                    },
                }).spawn();
                const status = child.status.then(value => ({
                    value, finishedOnExit: existsSync(join(directory, 'finished')),
                }));
                const output = child.output();
                let waiting = true;
                const readiness = (async () => {
                    while (waiting && !existsSync(join(directory, 'ready'))) {
                        await new Promise(resolve => setTimeout(resolve, 5));
                    }
                })();
                try {
                    await withTimeout(Promise.race([
                        readiness,
                        status.then(({ value }) => { throw new Error('binary exited before readiness: ' + value.code); }),
                    ]), 4000, label + ' readiness');
                    ok(Number(readFileSync(join(directory, 'ready'), 'utf8')) > 0, label);
                    if (entry.target !== 'none') {
                        Deno.kill(entry.target === 'group' ? -child.pid : child.pid, entry.signal);
                    } else {
                        writeFileSync(join(directory, 'release'), 'release');
                    }
                    const exited = await withTimeout(status, 4000, label + ' exit');
                    try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                    const result = await withTimeout(output, 1000, label + ' output');
                    const diagnostic = label + '\n' + decodeUtf8(result.stderr);
                    const handled = entry.mode === 'handled' && entry.signal !== 'SIGUSR1' || entry.mode === 'numeric';
                    strictEqual(exited.finishedOnExit, handled, diagnostic);
                    strictEqual(exited.value.signal, handled ? null : entry.signal, diagnostic);
                    strictEqual(exited.value.code, handled ? entry.mode === 'numeric' ? 130 : 0
                        : 128 + signalNumbers[entry.signal]!, diagnostic);
                    strictEqual(decodeUtf8(result.stdout), handled ? 'DONE:' + entry.signal + '\n' : '', diagnostic);
                    strictEqual(decodeUtf8(result.stderr), '', label);
                } finally {
                    waiting = false;
                    try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                    await Promise.allSettled([status, output, readiness]);
                }
            }
        });
    },
});

Deno.test({
    name: 'bun internal shell: SIGINT follows the final stage without forwarding or losing continuation state',
    ignore: Deno.build.os !== 'linux',
    timeout: 45000,
    fn() {
        return withPosixTempDir('task-bun-sigint', async root => {
            writeFileSync(join(root, 'leaf.ts'), `
                const [directory, id, mode] = Deno.args;
                setTimeout(() => Deno.exit(91), 5000);
                if (mode !== 'default') {
                    Deno.addSignalListener('SIGINT', () => {
                        Deno.writeTextFileSync(directory + '/' + id + '.handled', 'SIGINT');
                        setTimeout(() => {
                            Deno.writeTextFileSync(directory + '/' + id + '.finished', 'finished');
                            Deno.exit(mode === 'numeric' ? 130 : 0);
                        }, mode === 'delayed' ? 200 : 25);
                    });
                }
                Deno.writeTextFileSync(directory + '/' + id + '.ready', String(Deno.pid));
                if (mode === 'release') {
                    const timer = setInterval(() => {
                        try { Deno.statSync(directory + '/release'); } catch (error) {
                            if (error instanceof Deno.errors.NotFound) return;
                            throw error;
                        }
                        clearInterval(timer);
                        Deno.exit(0);
                    }, 5);
                }
            `);
            const cases = [
                { modes: ['handled'], signal: 'SIGINT', target: 'group', code: 0, stdout: 'SELF\nNUMERIC\nAFTER\n' },
                { modes: ['default', 'handled'], signal: 'SIGINT', target: 'group', code: 0, stdout: 'SELF\nNUMERIC\nAFTER\n' },
                { modes: ['delayed', 'default'], signal: 'SIGINT', target: 'group', code: 130, stdout: '' },
                { modes: ['default'], signal: 'SIGINT', target: 'group', code: 130, stdout: '' },
                { modes: ['numeric'], signal: 'SIGINT', target: 'group', code: 0, stdout: 'RECOVERED\nSELF\nNUMERIC\nAFTER\n' },
                { modes: ['release', 'release'], signal: 'SIGINT', target: 'parent', code: 0, stdout: 'SELF\nNUMERIC\nAFTER\n' },
                { modes: ['handled'], signal: 'SIGTERM', target: 'parent', code: 143, stdout: '' },
                { modes: ['handled'], signal: 'SIGQUIT', target: 'group', code: 131, stdout: '' },
            ] as const;
            for (const [index, entry] of cases.entries()) {
                const directory = join(root, String(index));
                Deno.mkdirSync(directory);
                const script = entry.modes.map((mode, stage) => 'cno --no-lock --cached-only run leaf.ts '
                    + index + ' ' + stage + ' ' + mode).join(' | ')
                    + ` || echo RECOVERED; sh -c 'kill -INT $$' || echo SELF; sh -c 'exit 130' || echo NUMERIC; echo AFTER`;
                const child = new Deno.Command('setsid', {
                    args: [cno, '--no-lock', '--cached-only', 'bun', 'exec', '--shell=bun', script],
                    cwd: root, stdin: 'null', stdout: 'piped', stderr: 'piped',
                    env: { CTS_SILENT: 'true', BUN_OPTIONS: '', NODE_OPTIONS: '' },
                }).spawn();
                const output = child.output();
                let waiting = true;
                const readiness = (async () => {
                    while (waiting && !entry.modes.every((_, stage) => existsSync(join(directory, stage + '.ready')))) {
                        await new Promise(resolve => setTimeout(resolve, 5));
                    }
                })();
                try {
                    await withTimeout(Promise.race([
                        readiness,
                        child.status.then(status => { throw new Error('shell exited before readiness: ' + status.code); }),
                    ]), 4000, 'Bun shell readiness');
                    Deno.kill(entry.target === 'group' ? -child.pid : child.pid, entry.signal);
                    if (entry.target === 'parent' && entry.signal === 'SIGINT') {
                        await new Promise(resolve => setTimeout(resolve, 75));
                        for (const stage of entry.modes.keys()) {
                            ok(!existsSync(join(directory, stage + '.handled')), 'parent SIGINT reached a pipeline stage');
                        }
                        writeFileSync(join(directory, 'release'), 'release');
                    }
                    const status = await withTimeout(child.status, 4000, 'Bun shell signal exit');
                    strictEqual(status.code, entry.code, script);
                    strictEqual(status.signal, entry.code >= 128 ? entry.signal : null, script);
                    if (entry.target === 'group' && entry.signal === 'SIGINT') {
                        for (const [stage, mode] of entry.modes.entries()) {
                            if (mode !== 'default') {
                                strictEqual(readFileSync(join(directory, stage + '.handled'), 'utf8'), 'SIGINT');
                                strictEqual(readFileSync(join(directory, stage + '.finished'), 'utf8'), 'finished');
                            }
                        }
                    }
                } finally {
                    waiting = false;
                    try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                    await Promise.allSettled([child.status, output, readiness]);
                }
                const result = await output;
                strictEqual(decodeUtf8(result.stdout), entry.stdout, decodeUtf8(result.stderr));
                strictEqual(decodeUtf8(result.stderr), '');
            }
        });
    },
});
