/** Timeout validation and ownership of captured child-process output. */
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { exec, execFile, execSync, execFileSync, spawn, spawnSync, type ExecException } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { scriptIn } from '../_helpers/child-script';
import { withTempDir } from '../_helpers/temp.ts';

const invalidTimeouts: unknown[] = [-1, NaN, 1.5, '5', Infinity, true, 2 ** 53];

Deno.test('child_process: timeout validation rejects invalid values before spawning', () => {
    for (const timeout of invalidTimeouts) {
        for (const [name, invoke] of [
            ['spawn', () => spawn(process.execPath, ['-e', 'void 0'], { timeout } as never)],
            ['spawnSync', () => spawnSync(process.execPath, ['-e', 'void 0'], { timeout } as never)],
            ['exec', () => exec('echo should-not-start', { timeout } as never)],
            ['execFile', () => execFile('should-not-start', { timeout } as never)],
            ['execSync', () => execSync('echo should-not-start', { timeout } as never)],
            ['execFileSync', () => execFileSync('should-not-start', [], { timeout } as never)],
        ] as const) {
            throws(invoke, { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }, `${name}: ${String(timeout)}`);
        }
    }
    throws(() => spawn(process.execPath, { killSignal: 0 }), { code: 'ERR_UNKNOWN_SIGNAL' });
    throws(() => execFile(process.execPath, { killSignal: false } as never), { code: 'ERR_INVALID_ARG_TYPE' });
    for (const [killSignal, code] of [[0, 'ERR_UNKNOWN_SIGNAL'], ['not-a-signal', 'ERR_UNKNOWN_SIGNAL'], [false, 'ERR_INVALID_ARG_TYPE']]) {
        const options = { killSignal } as never;
        throws(() => spawnSync('should-not-start', [], options), { code });
        throws(() => execFileSync('should-not-start', [], options), { code });
        throws(() => execSync('echo should-not-start', options), { code });
    }
});

Deno.test('child_process: null and zero timeouts remain valid', () => {
    const nullTimeout = spawnSync(process.execPath, ['-e', 'void 0'], { timeout: null } as never);
    const zeroTimeout = spawnSync(process.execPath, ['-e', 'void 0'], { timeout: 0 });
    strictEqual(nullTimeout.status, 0);
    strictEqual(zeroTimeout.status, 0);
});

Deno.test({ name: 'child_process: sync timeouts enforce deadlines without captured output', timeout: 10000 }, () => {
    const args = ['-e', 'setTimeout(()=>{},2000)'];
    for (const killSignal of ['SIGTERM', 'SIGKILL'] as const) {
        const result = spawnSync(process.execPath, args, { timeout: 100, killSignal, stdio: 'ignore' });
        const error = result.error as NodeJS.ErrnoException & { spawnargs: string[] };
        strictEqual(error?.code, 'ETIMEDOUT');
        ok(typeof error.errno === 'number' && error.errno < 0);
        strictEqual(error.path, process.execPath);
        strictEqual(error.syscall, `spawnSync ${process.execPath}`);
        deepStrictEqual(error.spawnargs, args);
        strictEqual(result.status, null);
        strictEqual(result.signal, killSignal);
        strictEqual(result.stdout, null);
        strictEqual(result.stderr, null);
        deepStrictEqual(result.output, [null, null, null]);
        ok(result.pid > 0);
    }
});

Deno.test({ name: 'child_process: sync timeout failures retain partial output and exec error ownership', timeout: 15000 }, async () => {
    await withTempDir('sync-timeout', async dir => {
        const script = scriptIn(dir, 'waiting.js',
            'const fs=require("fs");fs.writeSync(1,"ready");fs.writeSync(2,"waiting");'
            + 'setTimeout(()=>process.exit(41),2500);');
        let timeoutReads = 0;
        let killSignalReads = 0;
        const result = spawnSync(process.execPath, [script], {
            get timeout() { timeoutReads++; return 1000; },
            get killSignal() { killSignalReads++; return 'SIGKILL' as const; },
            encoding: 'utf8',
        });
        strictEqual(timeoutReads, 1);
        strictEqual(killSignalReads, 1);
        strictEqual((result.error as NodeJS.ErrnoException)?.code, 'ETIMEDOUT');
        strictEqual(result.status, null);
        strictEqual(result.signal, 'SIGKILL');
        strictEqual(result.stdout, 'ready');
        strictEqual(result.stderr, 'waiting');
        strictEqual(result.output[1], result.stdout);
        strictEqual(result.output[2], result.stderr);

        const options = { timeout: 1000, killSignal: 'SIGKILL', encoding: 'utf8', stdio: 'pipe' } as const;
        for (const invoke of [
            () => execFileSync(process.execPath, [script], options),
            () => execSync(`"${process.execPath}" "${script}"`, options),
        ]) {
            throws(invoke, (error: NodeJS.ErrnoException & ReturnType<typeof spawnSync> & { spawnargs: string[] }) => {
                strictEqual(error.code, 'ETIMEDOUT');
                ok(typeof error.errno === 'number' && error.errno < 0);
                strictEqual(error.syscall, `spawnSync ${error.path}`);
                ok(Array.isArray(error.spawnargs) && error.spawnargs.length > 0);
                strictEqual(error.error, error);
                strictEqual(error.status, null);
                strictEqual(error.signal, 'SIGKILL');
                strictEqual(error.stdout, 'ready');
                strictEqual(error.stderr, 'waiting');
                strictEqual(error.output[1], error.stdout);
                strictEqual(error.output[2], error.stderr);
                ok(error.pid > 0);
                return true;
            });
        }
    });
});

Deno.test({
    name: 'child_process: exec termination closes output inherited by descendants',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempDir('exec-inherited-output', async (dir) => {
        for (const termination of ['timeout', 'maxBuffer', 'abort', 'exited'] as const) {
            const pidFile = `${dir}/${termination}.pid`;
            const controller = new AbortController();
            let callbackCalls = 0;
            let timeoutReads = 0;
            let killSignalReads = 0;
            const result = Promise.withResolvers<ExecException | null>();
            const child = execFile('/bin/sh', [
                '-c', 'sleep 30 & printf "%s" "$!" > "$1"; printf ready; if [ "$2" = exited ]; then exit 7; fi; wait',
                'cno-exec-test', pidFile, termination,
            ], {
                get timeout() { timeoutReads++; return termination === 'timeout' || termination === 'exited' ? 300 : 0; },
                maxBuffer: termination === 'maxBuffer' ? 1 : Infinity,
                signal: controller.signal,
                get killSignal() { killSignalReads++; return 'SIGKILL' as const; },
            }, error => { callbackCalls++; result.resolve(error); });
            const closed = new Promise<NodeJS.Signals | null>(resolve => child.once('close', (_code, signal) => resolve(signal)));
            child.on('error', error => {
                if (termination !== 'abort' || error.name !== 'AbortError') result.reject(error);
            });
            if (termination === 'abort') child.stdout?.once('data', () => controller.abort());
            let deadline: ReturnType<typeof setTimeout> | undefined;
            try {
                const [error, signal] = await Promise.race([
                    Promise.all([result.promise, closed]),
                    new Promise<never>((_, reject) => {
                        deadline = setTimeout(() => reject(new Error(`${termination}: child did not settle`)), 2000);
                    }),
                ]);
                strictEqual(child.stdout?.destroyed, true, termination);
                strictEqual(child.stderr?.destroyed, true, termination);
                strictEqual(timeoutReads, 1);
                strictEqual(killSignalReads, 1);
                ok(error);
                strictEqual(child.timedOut, termination === 'timeout');
                strictEqual(error.timedOut, child.timedOut);
                if (termination === 'maxBuffer') strictEqual(error.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
                else if (termination === 'abort') {
                    strictEqual(error.code, 'ABORT_ERR');
                    strictEqual(signal, 'SIGTERM');
                } else if (termination === 'exited') {
                    strictEqual(error.code, 7);
                    strictEqual(error.killed, true);
                    strictEqual(child.killed, false);
                } else {
                    strictEqual(error.signal, 'SIGKILL');
                    strictEqual(error.killed, true);
                }
                strictEqual(callbackCalls, 1);
            } finally {
                clearTimeout(deadline);
                child.kill('SIGKILL');
                try {
                    const descendantPid = Number(readFileSync(pidFile, 'utf8'));
                    if (descendantPid > 0) process.kill(descendantPid, 'SIGKILL');
                } catch {}
                child.stdout?.destroy();
                child.stderr?.destroy();
                await closed;
            }
        }
    });
});
