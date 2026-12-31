import { ok, rejects, strictEqual } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTaskChild, taskShellArgv } from '../../src/tasks/index.ts';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';
import { withPosixTempDir } from '../_helpers/temp';
import { withTimeout } from '../_helpers/timeout';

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
