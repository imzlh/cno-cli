import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { join } from 'node:path';
import { withTimeout } from '../_helpers/timeout';

const process = import.meta.use('process');
const engine = import.meta.use('engine');

const decoder = new TextDecoder();

function normalizeConptyText(value: string): string {
    // ConPTY may add VT control sequences and represent a line ending as
    // CRLF, CRCRLF, or CR. Compare the terminal payload after removing that
    // framing while retaining every printable byte and its order.
    return value
        // OSC sequences (for example title updates) may be terminated by BEL
        // or ST and are not covered by the CSI expression below.
        .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        // Keep line feeds; other C0 controls are terminal bookkeeping rather
        // than bytes from `type big.txt`.
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
        .replace(/\r+\n/g, '\n')
        .replace(/\r/g, '\n');
}

function spawnOutputPty(): CModuleProcess.ChildProcess<true> {
    return process.spawn(['/bin/sh'], {
        pty: true,
        name: '/bin/sh',
        argv: ['/bin/sh', '-c', 'test -t 0 && test -t 1 && test -t 2 && { : </dev/tty; } 2>/dev/null && printf x'],
        cols: 80,
        rows: 24,
        env: {},
    });
}

function closeStream(stream: CModuleStreams.Pipe): void {
    try {
        stream.close();
    } catch {}
}

Deno.test({
    name: 'CNO PTY diagnostic: Darwin true exits after closing its slave',
    ignore: Deno.build.os !== 'darwin',
    timeout: 10000,
    fn: async () => {
        const child = process.spawn(['/usr/bin/true'], {
            pty: true, name: '/usr/bin/true', argv: ['/usr/bin/true'], env: {},
        });
        try {
            const status = await withTimeout(child.wait(), 5000, 'Darwin true PTY exit');
            strictEqual(status.exit_status, 0);
            strictEqual(status.term_signal, null);
        } finally {
            try { child.kill('SIGKILL'); } catch {}
            closeStream(child.readable);
        }
    },
});

Deno.test({
    name: 'CNO PTY diagnostic: Darwin sh exit variants',
    ignore: Deno.build.os !== 'darwin',
    timeout: 10000,
    fn: async () => {
        for (const command of ['exit 0', 'test -t 0; exit 0', ': </dev/tty; exit 0']) {
            const child = process.spawn(['/bin/sh'], {
                pty: true, name: '/bin/sh', argv: ['/bin/sh', '-c', command], env: {},
            });
            try {
                const status = await withTimeout(child.wait(), 3000, `Darwin sh PTY exit: ${command}`);
                strictEqual(status.exit_status, 0, command);
                strictEqual(status.term_signal, null, command);
            } finally {
                try { child.kill('SIGKILL'); } catch {}
                closeStream(child.readable);
            }
        }
    },
});

async function readAll(stream: ReadableStream<Uint8Array>, append: (text: string) => void): Promise<void> {
    const reader = stream.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            append(decoder.decode(value));
        }
    } finally {
        reader.releaseLock();
    }
}

async function waitForFile(
    path: string,
    expected: string,
    phase: string,
    exited: () => boolean,
    details: () => string,
): Promise<void> {
    const deadline = Date.now() + 5000;
    let actual = '<missing>';
    while (Date.now() < deadline) {
        try {
            actual = Deno.readTextFileSync(path);
            if (actual === expected) return;
        } catch {
            actual = '<missing>';
        }
        if (exited()) {
            throw new Error(`child exited before ${phase}; expected=${expected}; actual=${actual}; ${details()}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${phase}; expected=${expected}; actual=${actual}; ${details()}`);
}

Deno.test({
    name: 'CNO.openpty: ETX is data without cbreak and SIGINT with cbreak',
    timeout: 20000,
    fn: async () => {
        const dir = Deno.makeTempDirSync({ prefix: 'cno-pty-sigint-' });
        const readyPath = join(dir, 'ready');
        const dataPath = join(dir, 'data');
        const signalPath = join(dir, 'signal');
        const source = `
            const os = import.meta.use('os');
            const streams = import.meta.use('streams');
            const signals = import.meta.use('signals');
            const tty = new streams.TTY(os.STDIN_FILENO, true);
            const bytes = new Uint8Array(16);
            tty.setRaw(true, false);
            Deno.writeTextFileSync(${JSON.stringify(readyPath)}, 'data');
            const length = await tty.read(bytes);
            Deno.writeTextFileSync(${JSON.stringify(dataPath)}, Array.from(bytes.subarray(0, length)).join(','));
            const sigint = signals.signal(signals.signals.SIGINT, () => {
                Deno.writeTextFileSync(${JSON.stringify(signalPath)}, 'SIGINT');
                os.exit(0);
            });
            sigint.ref();
            tty.setRaw(true, true);
            Deno.writeTextFileSync(${JSON.stringify(readyPath)}, 'signal');
            const unexpectedLength = await tty.read(bytes);
            Deno.writeTextFileSync(${JSON.stringify(signalPath)}, 'DATA:' + Array.from(bytes.subarray(0, unexpectedLength)).join(','));
            os.exit(42);
        `;
        let pty: CNO.PtyPipe | undefined;
        let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
        let outputTask: Promise<void> | undefined;
        let statusTask: Promise<CNO.ExitInfo> | undefined;
        let exited = false;
        let exitInfo: CNO.ExitInfo | undefined;
        let output = '';
        try {
            pty = await CNO.openpty({
                argv: [Deno.execPath(), 'eval', '--no-lock', '--no-oxc', source],
                cwd: dir,
                cols: 80,
                rows: 24,
            });
            writer = pty.writable.getWriter();
            outputTask = readAll(pty.readable, (text) => output += text);
            statusTask = pty.wait().then((status) => {
                exitInfo = status;
                exited = true;
                return status;
            });
            const details = () => `exit=${JSON.stringify(exitInfo)}; output=${output}`;
            await waitForFile(readyPath, 'data', 'raw input setup', () => exited, details);
            await writer.write(Uint8Array.of(3));
            await waitForFile(dataPath, '3', 'ETX input delivery', () => exited, details);
            await waitForFile(readyPath, 'signal', 'cbreak signal setup', () => exited, details);
            await writer.write(Uint8Array.of(3));
            await waitForFile(signalPath, 'SIGINT', 'SIGINT handler', () => exited, details);
            const status = await withTimeout(statusTask, 5000, 'signal probe child exit');
            strictEqual(status.exitStatus, 0, output);
            strictEqual(status.termSignal, null, output);
        } finally {
            if (pty && !exited) {
                try { pty.kill('SIGKILL'); } catch {}
            }
            await writer?.abort().catch(() => {});
            await statusTask?.catch(() => {});
            await outputTask?.catch(() => {});
            try { Deno.removeSync(dir, { recursive: true }); } catch {}
        }
    },
});

Deno.test({
    name: 'CNO PTY: async read reports POSIX master EOF after draining output',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
    fn: async () => {
        const child = spawnOutputPty();
        const stream = child.readable;
        const buffer = new Uint8Array(16);
        try {
            const [length, status] = await withTimeout(Promise.all([
                stream.read(buffer), child.wait(),
            ]), 2500, 'PTY output and child exit');
            strictEqual(status.exit_status, 0);
            strictEqual(status.term_signal, null);
            const cachedStatus = await withTimeout(child.wait(), 2500, 'cached PTY child status did not settle');
            strictEqual(cachedStatus.exit_status, 0);
            strictEqual(cachedStatus.term_signal, null);
            strictEqual(length, 1);
            strictEqual(decoder.decode(buffer.subarray(0, length)), 'x');
            strictEqual(await withTimeout(stream.read(buffer), 2500, 'PTY read did not report EOF'), 0);
        } finally {
            try { child.kill('SIGKILL'); } catch {}
            closeStream(stream);
        }
    },
});

Deno.test({
    name: 'CNO PTY: sync read reports POSIX master EOF after draining output',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
    fn: async () => {
        const source = `
            const process = import.meta.use('process');
            const engine = import.meta.use('engine');
            const child = process.spawn(['/bin/sh'], {
                pty: true, name: '/bin/sh',
                argv: ['/bin/sh', '-c', 'test -t 0 && test -t 1 && test -t 2 && { : </dev/tty; } 2>/dev/null && printf x'],
                cols: 80, rows: 24, env: {},
            });
            const stream = child.readable;
            const report = value => Deno.stdout.writeSync(
                new TextEncoder().encode('PTY_SYNC_STAGE:' + value + '\\n'));
            report('spawned:' + child.pid);
            stream.setBlocking(true);
            const buffer = new Uint8Array(16);
            let output = '';
            for (;;) {
                report('before-read');
                const n = stream.readSync(buffer);
                report('read:' + n);
                if (n === null) break;
                if (n <= 0) throw new Error('expected positive output before EOF, got ' + n);
                output += engine.decodeString(buffer.subarray(0, n));
            }
            if (output !== 'x') throw new Error('expected PTY output x, got ' + JSON.stringify(output));
            if (stream.readSync(buffer) !== null) throw new Error('EOF was not stable');
            const status = child.waitSync();
            report('waited:' + status.exit_status + ':' + status.term_signal);
            stream.close();
            console.log('PTY_SYNC_RESULT:' + JSON.stringify({ output, exitStatus: status.exit_status, termSignal: status.term_signal }));
        `;
        const child = new Deno.Command(Deno.execPath(), {
            args: ['eval', '--no-lock', '--no-oxc', source],
            stdout: 'piped',
            stderr: 'piped',
        }).spawn();
        let stdout = '';
        let stderr = '';
        const statusTask = child.status;
        const outputTask = readAll(child.stdout, text => stdout += text);
        const errorTask = readAll(child.stderr, text => stderr += text);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), 5000);
        });
        const completed = Promise.all([statusTask, outputTask, errorTask]);
        try {
            const result = await Promise.race([completed, timeout]);
            if (result === null) {
                const pid = Number(stdout.match(/PTY_SYNC_STAGE:spawned:(\d+)/)?.[1]);
                let childState = 'unavailable';
                if (Number.isInteger(pid) && pid > 1) {
                    try {
                        const psFields = Deno.build.os === 'darwin'
                            ? 'pid,ppid,pgid,state,wchan,etime,command'
                            : 'pid,ppid,pgid,stat,etime,command';
                        const state = await new Deno.Command('/bin/ps', {
                            args: [
                                '-ww', '-o', psFields,
                                '-p', String(pid),
                            ],
                            stdout: 'piped', stderr: 'piped',
                        }).output();
                        childState = decoder.decode(state.stdout).trim() ||
                            decoder.decode(state.stderr).trim();
                        if (Deno.build.os === 'darwin') {
                            const sampleDir = Deno.makeTempDirSync({ prefix: 'cno-pty-sample-' });
                            const sampleFile = join(sampleDir, 'sample.txt');
                            try {
                                const sample = await new Deno.Command('/usr/bin/sample', {
                                    args: [String(pid), '1', '10', '-mayDie', '-file', sampleFile],
                                    stdout: 'null', stderr: 'piped',
                                }).output();
                                let report = '';
                                try { report = Deno.readTextFileSync(sampleFile); } catch {}
                                childState += `\nsample exit ${sample.code}:\n${report.slice(0, 4000)}`;
                            } catch (error) {
                                childState += `\nsample failed: ${String(error)}`;
                            } finally {
                                try { Deno.removeSync(sampleDir, { recursive: true }); } catch {}
                            }
                        }
                    } catch (error) {
                        childState = String(error);
                    }
                    try { process.kill(pid, 'SIGKILL'); } catch {}
                }
                try { child.kill('SIGKILL'); } catch {}
                await Promise.race([Promise.allSettled([completed]), new Promise(resolve => setTimeout(resolve, 1000))]);
                const stage = stdout.match(/PTY_SYNC_STAGE:[^\r\n]*/g)?.at(-1) ?? 'no stage reported';
                throw new Error(`sync PTY probe timed out at ${stage}; child=${childState}; stdout=${stdout}; stderr=${stderr}`);
            }
            strictEqual(result[0].code, 0, stderr);
            strictEqual(result[0].signal, null);
            const stages = stdout.split(/\r?\n/).filter(line => line.startsWith('PTY_SYNC_STAGE:'));
            ok(/^PTY_SYNC_STAGE:spawned:\d+$/.test(stages[0] ?? ''), stdout);
            deepStrictEqual(stages.slice(1), [
                'PTY_SYNC_STAGE:before-read',
                'PTY_SYNC_STAGE:read:1',
                'PTY_SYNC_STAGE:before-read',
                'PTY_SYNC_STAGE:read:null',
                'PTY_SYNC_STAGE:waited:0:null',
            ], stdout);
            const resultLine = stdout.split(/\r?\n/).find(line => line.startsWith('PTY_SYNC_RESULT:'));
            ok(resultLine, stdout);
            deepStrictEqual(JSON.parse(resultLine.slice('PTY_SYNC_RESULT:'.length)), {
                output: 'x', exitStatus: 0, termSignal: null,
            });
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    },
});

Deno.test({
    name: 'CNO PTY: callback read reports EOF instead of EIO',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
    fn: async () => {
        const child = spawnOutputPty();
        const stream = child.readable;
        const chunks: string[] = [];
        const callbackKinds: ('data' | 'eof')[] = [];
        try {
            const eof = new Promise<void>((resolve, reject) => {
                stream.onread = (data, error) => {
                    if (error !== undefined) {
                        reject(error);
                        return;
                    }
                    if (data === null) {
                        callbackKinds.push('eof');
                        if (callbackKinds.length === 1) {
                            reject(new Error('PTY delivered EOF before its output data'));
                            return;
                        }
                        resolve();
                        return;
                    }
                    callbackKinds.push('data');
                    chunks.push(engine.decodeString(data));
                };
            });
            stream.startRead();
            throws(() => stream.startRead(), /startRead already in progress/);
            await withTimeout(eof, 2500, 'PTY callback read did not report EOF');
            const status = child.waitSync();
            strictEqual(status.exit_status, 0);
            strictEqual(status.term_signal, null);
            strictEqual(chunks.join(''), 'x');
            // Leave the stream active briefly to catch a duplicate EOF queued
            // just after the first notification.
            await new Promise((resolve) => setTimeout(resolve, 10));
            deepStrictEqual(callbackKinds, ['data', 'eof']);
            stream.stopRead();
            stream.stopRead();
            stream.close();
            stream.close();
        } finally {
            try { child.kill('SIGKILL'); } catch {}
            closeStream(stream);
        }
    },
});

Deno.test({
    name: 'CNO PTY: canceling a one-shot read does not consume another pin',
    ignore: Deno.build.os === 'windows',
    timeout: 180000,
    fn: async () => {
        for (let i = 0; i < 50; i++) {
            const child = spawnOutputPty();
            const stream = child.readable;
            try {
                const pending = stream.read(new Uint8Array(1));
                stream.cancelRead();
                await rejects(pending);
                const buffer = new Uint8Array(1);
                const [length, status] = await withTimeout(Promise.all([
                    stream.read(buffer), child.wait(),
                ]), 3000, `PTY child ${i} after read cancellation`);
                strictEqual(length, 1);
                strictEqual(decoder.decode(buffer), 'x');
                strictEqual(status.exit_status, 0, `PTY child ${i}`);
                strictEqual(status.term_signal, null, `PTY child ${i}`);
            } finally {
                try { child.kill('SIGKILL'); } catch {}
                closeStream(stream);
            }
        }
    },
});

Deno.test({
    name: 'CNO.openpty: forwards argv and exposes resize/getwinsize with EOF',
    // POSIX-only by construction, and it stays that way now that Windows can
    // reach EOF: `strictEqual(chunks.join(''), 'high-level')` demands a
    // byte-faithful relay, and ConPTY is a terminal emulator, not a pipe -- it
    // wraps the payload in a VT preamble/teardown (measured: 86 bytes of
    // ESC[?9001h ESC[?1004h ESC[?25l ESC[2J ESC[m ESC[H ... ESC[?9001l
    // ESC[?1004l). argv, resize and getwinsize already have dedicated Windows
    // coverage below, so the Windows counterpart asserts EOF specifically
    // rather than restating them: see
    // 'Windows master pipe reaches EOF after the child exits'.
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
    fn: async () => {
        const pty = await CNO.openpty({
            name: '/bin/sh',
            argv: ['/bin/sh', '-c', 'printf high-level'],
            cols: 80,
            rows: 24,
            env: {},
        });
        const initialSize = pty.getwinsize();
        strictEqual(initialSize.cols, 80);
        strictEqual(initialSize.rows, 24);
        pty.resize(100, 30);
        const resized = pty.getwinsize();
        strictEqual(resized.cols, 100);
        strictEqual(resized.rows, 30);

        const reader = pty.readable.getReader();
        const chunks: string[] = [];
        while (true) {
            const result = await reader.read();
            if (result.done) break;
            chunks.push(decoder.decode(result.value));
        }
        reader.releaseLock();
        strictEqual(chunks.join(''), 'high-level');
        const status = await pty.wait();
        strictEqual(status.exitStatus, 0);
        strictEqual(status.termSignal, null);
    },
});

Deno.test({
    name: 'CNO process: waitSync settles pending normal and PTY waits',
    timeout: 10000,
    fn: async () => {
        const command = (status: number) => Deno.build.os === 'windows'
            ? ['cmd.exe', '/d', '/s', '/c', 'exit /b ' + status]
            : ['/bin/sh', '-c', 'sleep 0.02; exit ' + status];
        const source = `
            const process = import.meta.use('process');
            const report = value => Deno.stdout.writeSync(
                new TextEncoder().encode('PTY_WAIT_SYNC_STAGE:' + value + '\\n'));
            const checkUsage = child => {
                const usage = child.resourceUsage();
                if (!usage || usage.maxRSS <= 0
                    || typeof usage.cpuTime.total !== 'bigint'
                    || usage.cpuTime.total !== usage.cpuTime.user + usage.cpuTime.system)
                    throw new Error('missing child resource usage');
                const snapshot = JSON.stringify(usage, (_, value) => typeof value === 'bigint' ? String(value) : value);
                usage.maxRSS = -1;
                if (JSON.stringify(child.resourceUsage(), (_, value) => typeof value === 'bigint' ? String(value) : value) !== snapshot)
                    throw new Error('child resource snapshot was mutable');
            };
            const child = process.spawn(${JSON.stringify(command(7))}, {
                stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
            });
            if (child.resourceUsage() !== undefined) throw new Error('resource usage published before exit');
            const pending = child.wait();
            report('normal-spawned');
            report('child-pid:' + child.pid);
            if (child.wait() !== pending) throw new Error('normal wait Promise identity changed');
            const syncStatus = child.waitSync();
            report('normal-waited:' + syncStatus.exit_status + ':' + syncStatus.term_signal);
            if (syncStatus.exit_status !== 7 || syncStatus.term_signal !== null)
                throw new Error('unexpected normal sync status');
            checkUsage(child);
            const asyncStatus = await pending;
            if (asyncStatus.exit_status !== 7 || asyncStatus.term_signal !== null)
                throw new Error('unexpected normal async status');
            const cached = await child.wait();
            if (cached.exit_status !== 7 || cached.term_signal !== null)
                throw new Error('unexpected cached normal status');

            const ptyArguments = ${JSON.stringify(command(6))};
            const ptyChild = process.spawn([ptyArguments[0]], {
                pty: true, name: ptyArguments[0], argv: ptyArguments, env: {},
            });
            if (ptyChild.resourceUsage() !== undefined) throw new Error('PTY resource usage published before exit');
            const ptyPending = ptyChild.wait();
            report('pty-spawned');
            report('pty-child-pid:' + ptyChild.pid);
            if (ptyChild.wait() !== ptyPending) throw new Error('PTY wait Promise identity changed');
            const ptySyncStatus = ptyChild.waitSync();
            report('pty-waited:' + ptySyncStatus.exit_status + ':' + ptySyncStatus.term_signal);
            if (ptySyncStatus.exit_status !== 6 || ptySyncStatus.term_signal !== null)
                throw new Error('unexpected PTY sync status');
            checkUsage(ptyChild);
            const ptyAsyncStatus = await ptyPending;
            if (ptyAsyncStatus.exit_status !== 6 || ptyAsyncStatus.term_signal !== null)
                throw new Error('unexpected PTY async status');
            ptyChild.readable.close();
            console.log('PTY_WAIT_SYNC_RESULT:ok');
        `;
        const child = new Deno.Command(Deno.execPath(), {
            args: ['eval', '--no-lock', '--no-oxc', source],
            stdout: 'piped',
            stderr: 'piped',
        }).spawn();
        let stdout = '';
        let stderr = '';
        const statusTask = child.status;
        const outputTask = readAll(child.stdout, text => stdout += text);
        const errorTask = readAll(child.stderr, text => stderr += text);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), 5000);
        });
        const completed = Promise.all([statusTask, outputTask, errorTask]);
        try {
            const result = await Promise.race([completed, timeout]);
            if (result === null) {
                const pid = Number(stdout.match(/PTY_WAIT_SYNC_STAGE:pty-child-pid:(\d+)/)?.[1]
                    ?? stdout.match(/PTY_WAIT_SYNC_STAGE:child-pid:(\d+)/)?.[1]);
                if (Number.isInteger(pid) && pid > 1) {
                    try { process.kill(pid, 'SIGKILL'); } catch {}
                }
                try { child.kill('SIGKILL'); } catch {}
                await Promise.race([Promise.allSettled([completed]), new Promise(resolve => setTimeout(resolve, 1000))]);
                const stage = stdout.match(/PTY_WAIT_SYNC_STAGE:[^\r\n]*/g)?.at(-1) ?? 'no stage reported';
                throw new Error(`waitSync probe timed out at ${stage}; stdout=${stdout}; stderr=${stderr}`);
            }
            strictEqual(result[0].code, 0, stderr);
            strictEqual(result[0].signal, null);
            ok(stdout.includes('PTY_WAIT_SYNC_STAGE:normal-waited:7:null'), stdout);
            ok(stdout.includes('PTY_WAIT_SYNC_STAGE:pty-waited:6:null'), stdout);
            ok(stdout.includes('PTY_WAIT_SYNC_RESULT:ok'), stdout);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    },
});

Deno.test({
    name: 'CNO process: normal and PTY children stay pinned until exit',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
    fn: async () => {
        let child: CModuleProcess.ChildProcess | undefined = process.spawn(
            ['/bin/sh', '-c', 'sleep 0.05; exit 5'],
            { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
        );
        const normalWait = child.wait();
        child = undefined;
        engine.gc.run();
        const normalStatus = await withTimeout(normalWait, 4000);
        strictEqual(normalStatus.exit_status, 5);

        let ptyChild: CModuleProcess.ChildProcess<true> | undefined = spawnOutputPty();
        const stream = ptyChild.readable;
        const ptyWait = ptyChild.wait();
        ptyChild = undefined;
        engine.gc.run();
        try {
            const [ptyStatus, length] = await withTimeout(Promise.all([
                ptyWait, stream.read(new Uint8Array(1)),
            ]), 4000);
            strictEqual(ptyStatus.exit_status, 0);
            strictEqual(length, 1);
        } finally {
            closeStream(stream);
        }
    },
});

Deno.test({
    name: 'CNO PTY: async wait leaves the event loop responsive',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
    fn: async () => {
        const pty = await CNO.openpty({
            argv: ['/bin/sh', '-c', 'IFS= read -r release; [ "$release" = release ] || exit 4; exit 3'],
            env: {},
        });
        const writer = pty.writable.getWriter();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            // The child cannot exit until the parent's event loop releases it.
            const release = new Promise<void>((resolve, reject) => {
                timer = setTimeout(() => {
                    writer.write(new TextEncoder().encode('release\n')).then(resolve, reject);
                }, 1);
            });
            const wait = pty.wait();
            strictEqual(pty.wait(), wait);
            const output = readAll(pty.readable, () => {});
            const [status] = await withTimeout(Promise.all([wait, release, output]), 3000,
                'PTY wait did not let the parent timer release the child');
            strictEqual(pty.wait(), wait);
            strictEqual(status.exitStatus, 3);
            strictEqual(status.termSignal, null);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            try { pty.kill('SIGKILL'); } catch {}
            await writer.abort().catch(() => {});
            writer.releaseLock();
        }
    },
});

Deno.test({
    name: 'CNO PTY: async wait and large output drain concurrently',
    // POSIX-only tooling (dd, /dev/zero), not POSIX-only behaviour. The Windows
    // counterpart is 'Windows large output drains fully and reaches EOF' below.
    ignore: Deno.build.os === 'windows',
    timeout: 15000,
    fn: async () => {
        const pty = await CNO.openpty({
            argv: ['/bin/sh', '-c', 'dd if=/dev/zero bs=65536 count=32 2>/dev/null'],
            env: {},
        });
        const reader = pty.readable.getReader();
        const readAll = (async () => {
            let total = 0;
            try {
                while (true) {
                    const result = await reader.read();
                    if (result.done) break;
                    total += result.value.byteLength;
                }
                return total;
            } finally {
                reader.releaseLock();
            }
        })();
        const [status, total] = await withTimeout(Promise.all([pty.wait(), readAll]), 10000);
        strictEqual(status.exitStatus, 0);
        strictEqual(status.termSignal, null);
        ok(total >= 32 * 65536, `expected at least 2 MiB, got ${total}`);
    },
});

/*
 * Windows ConPTY notes — read this before "fixing" the tests below.
 *
 * Two defects in pty_win_spawn()/process_finish() (circu.js/src/mod_process.c)
 * have since been fixed; the constraints they left behind still shape what a
 * Windows PTY test may legitimately assert:
 *
 * 1. The child is ATTACHED to the pseudoconsole (a child running `mode con`
 *    reports the exact cols/rows passed to CNO.openpty) AND its stdio is now
 *    bound to it: pty_win_spawn sets STARTF_USESTDHANDLES with three NULL
 *    handles so ConPTY supplies real ConDrv handles. Previously the child kept
 *    cno's std handle values under any redirection and its bytes landed on the
 *    PARENT's stdout, leaving the master pipe carrying only ConPTY's 16-byte
 *    init sequence. Note `mode con` reporting the right size never proved stdio
 *    was bound -- mode.com opens CONOUT$ explicitly, bypassing std handles.
 *
 * 2. EOF on the master pipe is reachable. ConPTY owns the write end and holds
 *    it open until ClosePseudoConsole(); process_finish() now calls that the
 *    moment the child is reaped (via pty_win_close_hpcon(), which nulls p->hpc
 *    first so the GC finalizer's later call is a no-op), so a read-to-`done`
 *    loop terminates instead of hanging to the harness timeout.
 *
 * What is still NOT true on Windows is a byte-faithful relay: ConPTY is a
 * terminal emulator. Measured on this build, the master pipe carries the child
 * payload verbatim but wrapped in a constant 86 bytes of VT --
 * ESC[?9001h ESC[?1004h ESC[?25l ESC[2J ESC[m ESC[H at the head and
 * ESC[?9001l ESC[?1004l at the tail (86 bytes at payloads of 176 B, 1 MiB and
 * 2 MiB alike). So an exact-equality assertion on the drained text is wrong on
 * Windows even though the bytes are all there; assert the payload and a
 * sentinel, not a raw total. The argv test below still reports through a FILE:
 * that keeps the quoting path (pty_win_spawn -> spawn_sync_build_win_cmdline)
 * under test without depending on the relay's framing.
 */

Deno.test({
    name: 'CNO.openpty: Windows preserves quotes and backslashes in argv',
    ignore: Deno.build.os !== 'windows',
    timeout: 10000,
    fn: async () => {
        // Matches Node's non-verbatim child_process.spawn quoting: every element
        // arrives at the child byte-for-byte, including a trailing backslash, an
        // embedded double quote, and an empty argument.
        const expected = [
            'C:\\plain\\path',
            'space tail\\',
            'quoted"slash\\value',
            '',
        ];
        const report = Deno.makeTempFileSync({ prefix: 'cno-pty-argv-' });
        try {
            const pty = await CNO.openpty({
                name: Deno.execPath(),
                argv: [
                    Deno.execPath(),
                    'eval',
                    // Reported through a file: the ConPTY relay cannot carry it.
                    `Deno.writeTextFileSync(${JSON.stringify(report)}, JSON.stringify(Deno.args))`,
                    ...expected,
                ],
            });
            const status = await withTimeout(pty.wait(), 10000);
            strictEqual(status.exitStatus, 0);
            strictEqual(status.termSignal, null);
            deepStrictEqual(JSON.parse(Deno.readTextFileSync(report)), expected);
        } finally {
            try {
                Deno.removeSync(report);
            } catch {}
        }
    },
});

Deno.test({
    name: 'CNO.openpty: Windows applies cols/rows to the child pseudoconsole',
    ignore: Deno.build.os !== 'windows',
    timeout: 10000,
    fn: async () => {
        // `mode con` queries the CONSOLE, so this proves the child really is
        // attached to our pseudoconsole rather than inheriting the parent's.
        // Redirect to a bare filename with `cwd` set, so the command line carries no
        // nested quotes: the Windows quoter escapes `"` as `\"`, which cmd does not
        // understand.
        const dir = Deno.makeTempDirSync({ prefix: 'cno-pty-size-' });
        const report = dir + '\\mode.txt';
        try {
            const pty = await CNO.openpty({
                name: 'cmd.exe',
                argv: ['cmd.exe', '/c', 'mode con > mode.txt'],
                cwd: dir,
                cols: 120,
                rows: 40,
            });
            const initial = pty.getwinsize();
            strictEqual(initial.cols, 120);
            strictEqual(initial.rows, 40);
            const status = await withTimeout(pty.wait(), 10000);
            strictEqual(status.exitStatus, 0);
            const text = Deno.readTextFileSync(report);
            const columns = /Columns:\s*(\d+)/.exec(text);
            const lines = /Lines:\s*(\d+)/.exec(text);
            ok(columns, `no Columns in ${JSON.stringify(text)}`);
            ok(lines, `no Lines in ${JSON.stringify(text)}`);
            strictEqual(Number(columns[1]), 120);
            strictEqual(Number(lines[1]), 40);
        } finally {
            try {
                Deno.removeSync(dir, { recursive: true });
            } catch {}
        }
    },
});

Deno.test({
    name: 'CNO.openpty: Windows resize updates the reported winsize',
    ignore: Deno.build.os !== 'windows',
    timeout: 10000,
    fn: async () => {
        // Long-lived child so ResizePseudoConsole targets a live pseudoconsole.
        const pty = await CNO.openpty({
            name: Deno.execPath(),
            argv: [Deno.execPath(), 'eval', 'await new Promise((r) => setTimeout(r, 3000))'],
            cols: 80,
            rows: 24,
        });
        try {
            deepStrictEqual(
                { cols: pty.getwinsize().cols, rows: pty.getwinsize().rows },
                { cols: 80, rows: 24 },
            );
            pty.resize(132, 50);
            deepStrictEqual(
                { cols: pty.getwinsize().cols, rows: pty.getwinsize().rows },
                { cols: 132, rows: 50 },
            );
        } finally {
            pty.kill('SIGKILL');
            await withTimeout(pty.wait(), 10000).catch(() => {});
        }
    },
});

Deno.test({
    name: 'CNO.openpty: Windows master pipe reaches EOF after the child exits',
    // Small-output relay and EOF coverage, separate from the large-drain test.
    // Windows argv and resize/getwinsize behavior is covered above.
    ignore: Deno.build.os !== 'windows',
    timeout: 15000,
    fn: async () => {
        const pty = await CNO.openpty({
            name: 'cmd.exe',
            argv: ['cmd.exe', '/c', 'echo EOF_MARKER_A'],
            cols: 80,
            rows: 24,
        });
        const reader = pty.readable.getReader();
        let text = '';
        try {
            while (true) {
                // Per-read timeout: the pre-fix failure mode was an indefinite
                // stall, which the harness would otherwise report only as a
                // whole-file timeout.
                const result = await withTimeout(reader.read(), 6000);
                if (result.done) break;
                text += decoder.decode(result.value);
            }
        } finally {
            reader.releaseLock();
        }
        ok(
            text.includes('EOF_MARKER_A'),
            `child output missing before EOF: ${JSON.stringify(text)}`,
        );
        const status = await withTimeout(pty.wait(), 10000);
        strictEqual(status.exitStatus, 0);
        strictEqual(status.termSignal, null);
    },
});

Deno.test({
    name: 'CNO.openpty: Windows large output drains fully and reaches EOF',
    // Windows counterpart to the POSIX 'async wait and large output drain
    // concurrently' (dd and /dev/zero do not exist here, and NUL bytes are not
    // a meaningful payload through a terminal emulator). Same shape: ~2 MiB,
    // wait() and the drain awaited concurrently via Promise.all, which is where
    // releasing the pseudoconsole on child exit could regress -- close too
    // eagerly and the tail of a still-buffered pipe would be cut off.
    //
    // ConPTY wraps the payload in terminal-control bytes, so compare the full
    // payload within the stream instead of requiring an exact total byte count.
    // Measured on the 10:10 build: 2080106 bytes, 40000/40000 lines, sentinel
    // present, EOF reached, ~1.8s, byte-for-byte reproducible over repeats.
    ignore: Deno.build.os !== 'windows',
    timeout: 30000,
    fn: async () => {
        const lines = 40000;
        const dir = Deno.makeTempDirSync({ prefix: 'cno-pty-drain-' });
        try {
            // 50 chars + CRLF: comfortably under the 120-column window, so
            // ConPTY does not line-wrap and inject bytes mid-payload.
            const line = 'LINE-padpadpadpadpadpadpadpadpadpadpadpadpadpadpad\r\n';
            const payload = line.repeat(lines) + 'SENTINEL_LAST_LINE\r\n';
            Deno.writeTextFileSync(dir + '\\big.txt', payload);

            // Bare filename with `cwd` set: the Windows quoter escapes `"` as
            // `\"`, which cmd does not understand, so avoid nested quotes.
            const pty = await CNO.openpty({
                name: 'cmd.exe',
                argv: ['cmd.exe', '/c', 'type big.txt'],
                cwd: dir,
                cols: 120,
                rows: 40,
            });
            const reader = pty.readable.getReader();
            const readAll = (async () => {
                let text = '';
                try {
                    while (true) {
                        const result = await reader.read();
                        if (result.done) return text;
                        text += decoder.decode(result.value);
                    }
                } finally {
                    reader.releaseLock();
                }
            })();

            const [status, text] = await withTimeout(
                Promise.all([pty.wait(), readAll]),
                25000,
            );
            strictEqual(status.exitStatus, 0);
            strictEqual(status.termSignal, null);
            const normalizedText = normalizeConptyText(text);
            const normalizedPayload = normalizeConptyText(payload);
            ok(normalizedText.includes(normalizedPayload),
                'the full payload must arrive intact and in order');
            // The exact payload check catches edits and reordering; this also
            // catches duplicate data outside the intact payload.
            strictEqual((normalizedText.match(/LINE-/g) ?? []).length, lines);
        } finally {
            try {
                Deno.removeSync(dir, { recursive: true });
            } catch {}
        }
    },
});

Deno.test({
    name: 'CNO.openpty: Windows closing the pseudoconsole twice is a no-op',
    // Three sites now release the HPCON: process_finish() on child exit, the GC
    // finalizer (mod_process.c:499, for a wrapper collected while the child is
    // still running), and the uv_timer_init failure path (:1599). All route
    // through pty_win_close_hpcon(), which nulls p->hpc BEFORE calling
    // ClosePseudoConsole, so every call after the first must do nothing.
    //
    // Untested until now, and the failure modes are nasty rather than obvious:
    // a genuine double ClosePseudoConsole is either a crash or -- worse,
    // because it stays silent -- a close of whatever handle Windows has since
    // recycled into that slot. So it is not enough for the loop to survive; a
    // pseudoconsole created AFTER the double-closes has to still work, which is
    // what the canary checks.
    ignore: Deno.build.os !== 'windows',
    timeout: 30000,
    fn: async () => {
        const runOne = async (tag: string): Promise<WeakRef<CNO.PtyPipe>> => {
            // Scoped so both the wrapper and its reader become unreachable when
            // this returns, letting the finalizer run on the next gc.
            const pty = await CNO.openpty({
                name: 'cmd.exe',
                argv: ['cmd.exe', '/c', 'echo ' + tag],
                cols: 80,
                rows: 24,
            });
            const status = await withTimeout(pty.wait(), 8000); // close #1
            const reader = pty.readable.getReader();
            let text = '';
            try {
                while (true) {
                    const result = await withTimeout(reader.read(), 6000);
                    if (result.done) break;
                    text += decoder.decode(result.value);
                }
            } finally {
                reader.releaseLock();
            }
            strictEqual(status.exitStatus, 0);
            ok(text.includes(tag), `${tag}: output missing: ${JSON.stringify(text)}`);
            return new WeakRef(pty);
        };
        const collectWrapper = async (reference: WeakRef<CNO.PtyPipe>, tag: string): Promise<void> => {
            for (let attempt = 0; attempt < 20; attempt++) {
                // Leave the current job so WeakRef's same-job keep-alive rule
                // cannot make a collected wrapper appear live.
                await new Promise<void>((resolve) => setTimeout(resolve, 1));
                engine.gc.run();
                if (reference.deref() === undefined) return;
            }
            throw new Error(`${tag}: PTY wrapper remained reachable after 20 GC cycles`);
        };

        for (let i = 0; i < 6; i++) {
            const tag = 'IDEM_' + i;
            const reference = await runOne(tag);
            await collectWrapper(reference, tag);
        }
        await runOne('CANARY_AFTER_GC');
    },
});

Deno.test({
    name: 'CNO.openpty: Windows resize after the child exits keeps the tracked size',
    // process_finish() releases the pseudoconsole the moment the child is
    // reaped, so by the time JS observes the exit p->hpc is already NULL. That
    // used to make resize() throw "ConPTY unavailable"; it now updates the
    // tracked size and returns, matching POSIX, which still succeeds against
    // the surviving master fd. The existing Windows resize test resizes while
    // the child is alive, so this path had no coverage.
    ignore: Deno.build.os !== 'windows',
    timeout: 15000,
    fn: async () => {
        const pty = await CNO.openpty({
            name: 'cmd.exe',
            argv: ['cmd.exe', '/c', 'echo RESIZE_AFTER_EXIT'],
            cols: 80,
            rows: 24,
        });
        deepStrictEqual(
            { cols: pty.getwinsize().cols, rows: pty.getwinsize().rows },
            { cols: 80, rows: 24 },
        );
        const status = await withTimeout(pty.wait(), 10000);
        strictEqual(status.exitStatus, 0);

        // Drain to EOF so the child is fully reaped and the pipe is done.
        const reader = pty.readable.getReader();
        try {
            while (true) {
                const result = await withTimeout(reader.read(), 6000);
                if (result.done) break;
            }
        } finally {
            reader.releaseLock();
        }

        // Must not throw, and must be observable through getwinsize().
        pty.resize(200, 60);
        deepStrictEqual(
            { cols: pty.getwinsize().cols, rows: pty.getwinsize().rows },
            { cols: 200, rows: 60 },
        );
        // A second post-exit resize behaves the same.
        pty.resize(81, 25);
        deepStrictEqual(
            { cols: pty.getwinsize().cols, rows: pty.getwinsize().rows },
            { cols: 81, rows: 25 },
        );
    },
});

