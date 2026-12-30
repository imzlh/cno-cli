import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import Bun, { spawn, spawnSync } from 'bun';
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { shadowBufferGetters } from '../_helpers/bun-parser';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout';
import type { BunProcessResourceUsage, BunSubprocess } from '../../cno/src/bun/process/types.ts';

const isWindows = Deno.build.os === 'windows';
const supportsAsyncResourceUsage = ['windows', 'linux', 'darwin', 'freebsd', 'netbsd', 'openbsd', 'dragonfly'].includes(Deno.build.os);
const reportLinuxPeakMemory = 'while read name value unit; do if [ "$name" = VmHWM: ]; then printf "%s" "$value"; break; fi; done < /proc/self/status';

function assertResourceUsage(usage: BunProcessResourceUsage | undefined): asserts usage is BunProcessResourceUsage {
    ok(usage);
    for (const value of [usage.cpuTime.user, usage.cpuTime.system, usage.cpuTime.total]) {
        strictEqual(typeof value, 'bigint');
        ok(value >= 0n);
    }
    strictEqual(usage.cpuTime.total, usage.cpuTime.user + usage.cpuTime.system);
    for (const value of [
        usage.contextSwitches.voluntary, usage.contextSwitches.involuntary,
        usage.maxRSS, usage.messages.sent, usage.messages.received,
        usage.ops.in, usage.ops.out, usage.shmSize, usage.signalCount, usage.swapCount,
    ]) {
        ok(Number.isFinite(value) && value >= 0);
    }
    if (Deno.build.os === 'linux' || isWindows) ok(usage.maxRSS > 0);
}

Deno.test({ name: 'bun: spawnSync returns Buffer output and Bun result state', timeout: 10000 }, () => {
    const result = spawnSync(isWindows
        ? ['cmd.exe', '/d', '/s', '/c', 'echo sync-out& exit /b 7']
        : ['/bin/sh', '-c', 'printf sync-out; printf sync-err >&2; exit 7']);

    strictEqual(result.exitCode, 7);
    strictEqual(result.success, false);
    strictEqual(Buffer.isBuffer(result.stdout), true);
    strictEqual(Buffer.isBuffer(result.stderr), true);
    ok(result.stdout.toString().includes('sync-out'));
    if (!isWindows) strictEqual(result.stderr.toString(), 'sync-err');
    assertResourceUsage(result.resourceUsage);
    if (Deno.build.os === 'linux') {
        const probe = spawnSync(['/bin/sh', '-c', reportLinuxPeakMemory]);
        strictEqual(probe.exitCode, 0);
        const reportedKiB = Number(probe.stdout.toString());
        ok(reportedKiB > 0);
        ok(probe.resourceUsage.maxRSS >= reportedKiB * 1024);
    }
    ok(result.pid > 0);
    strictEqual('signalCode' in result, false);
});

Deno.test({ name: 'bun: spawn exposes stable lifecycle state and drains output', timeout: 10000 }, async () => {
    const callback = Promise.withResolvers<unknown[]>();
    let callbackUsage: BunProcessResourceUsage | undefined;
    const child = spawn(isWindows
        ? ['cmd.exe', '/d', '/s', '/c', 'echo async-out& exit /b 3']
        : ['/bin/sh', '-c', 'printf async-out; printf async-err >&2; exit 3'], {
        stdout: 'pipe',
        stderr: 'pipe',
        onExit(subprocess, code, signal, error) {
            callbackUsage = subprocess.resourceUsage();
            callback.resolve([this === child, subprocess === child, code, signal, error]);
        },
    });

    strictEqual(child.exited, child.exited);
    strictEqual(child.exitCode, null);
    strictEqual(child.signalCode, null);
    strictEqual(child.killed, false);
    strictEqual(child.resourceUsage(), undefined);
    strictEqual('status' in child, false);
    strictEqual('success' in child, false);
    strictEqual(child.readable, child.stdout);
    strictEqual(await child.stdout.text(), isWindows ? 'async-out\r\n' : 'async-out');
    const stderr = await child.stderr.text();
    if (!isWindows) strictEqual(stderr, 'async-err');
    strictEqual(await child.exited, 3);
    strictEqual(child.exitCode, 3);
    strictEqual(child.signalCode, null);
    strictEqual(child.killed, true);
    const usage = child.resourceUsage();
    if (supportsAsyncResourceUsage) assertResourceUsage(usage);
    else strictEqual(usage, undefined);
    deepStrictEqual(child.resourceUsage(), usage);
    deepStrictEqual(await callback.promise, [true, true, 3, null, undefined]);
    deepStrictEqual(callbackUsage, usage);
    strictEqual(child.kill(), undefined);
    strictEqual(child.ref(), undefined);
    strictEqual(child.unref(), undefined);
});

Deno.test({ name: 'bun: async resource usage belongs to each reaped child', ignore: !supportsAsyncResourceUsage, timeout: 10000 }, async () => {
    const children: BunSubprocess<'pipe', 'pipe', 'ignore'>[] = [];
    const drains: Promise<void>[] = [];
    try {
        for (let index = 0; index < 2; index++) {
            children.push(spawn(isWindows
                ? [Deno.execPath(), '--no-lock', 'eval',
                    'console.log("ready"); await Deno.stdin.read(new Uint8Array(1));']
                : ['/bin/sh', '-c',
                    (Deno.build.os === 'linux' ? reportLinuxPeakMemory : 'printf ready')
                        + '; printf "\\n"; read reply; exit 0'], {
                stdin: 'pipe',
                stdout: 'pipe',
                stderr: 'ignore',
            }));
        }
        const readiness = await withTimeout(Promise.all(children.map(async child => {
            const reader = child.stdout.getReader();
            const decoder = new TextDecoder();
            let output = '';
            try {
                while (!output.includes('\n')) {
                    const result = await reader.read();
                    ok(!result.done, 'child stdout ended before readiness');
                    output += decoder.decode(result.value);
                }
            } catch (error) {
                reader.releaseLock();
                throw error;
            }
            const drain = (async () => {
                try {
                    while (!(await reader.read()).done) {}
                } finally {
                    reader.releaseLock();
                }
            })();
            void drain.catch(() => {});
            drains.push(drain);
            return output;
        })), 3000, 'child readiness');
        if (Deno.build.os === 'linux') {
            ok(readiness.every(value => Number(value) > 0));
        } else {
            deepStrictEqual(readiness.map(value => value.trim()), ['ready', 'ready']);
        }
        for (const child of children) strictEqual(child.resourceUsage(), undefined);

        await children[0].stdin.end();
        strictEqual(await withTimeout(children[0].exited, 3000, 'first child exit'), 0);
        const firstUsage = children[0].resourceUsage();
        assertResourceUsage(firstUsage);
        if (Deno.build.os === 'linux') ok(firstUsage.maxRSS >= Number(readiness[0]) * 1024);
        strictEqual(children[1].resourceUsage(), undefined);

        const modified = children[0].resourceUsage();
        assertResourceUsage(modified);
        modified.cpuTime.user = -1n;
        modified.contextSwitches.voluntary = -1;
        deepStrictEqual(children[0].resourceUsage(), firstUsage);

        await children[1].stdin.end();
        strictEqual(await withTimeout(children[1].exited, 3000, 'second child exit'), 0);
        const secondUsage = children[1].resourceUsage();
        assertResourceUsage(secondUsage);
        if (Deno.build.os === 'linux') ok(secondUsage.maxRSS >= Number(readiness[1]) * 1024);
        deepStrictEqual(children[0].resourceUsage(), firstUsage);
    } finally {
        for (const child of children) {
            if (!child.killed) child.kill('SIGKILL');
        }
        await Promise.all(children.map(child => child.exited));
        await Promise.all(drains);
    }
});

Deno.test({ name: 'bun: exit cancels pending stdin without waiting for the source or onExit', ignore: isWindows, timeout: 10000 }, async () => {
    for (const status of [0, 3]) {
        const order: string[] = [];
        const callback = Promise.withResolvers<void>();
        let cancelled: unknown;
        const input = new ReadableStream<Uint8Array>({
            pull() { return new Promise<void>(() => {}); },
            cancel(reason) {
                cancelled = reason;
                order.push('cancel');
                return new Promise<void>(() => {});
            },
        });
        const child = spawn(['/bin/sh', '-c', 'exit ' + status], {
            stdin: input,
            stdout: 'ignore',
            stderr: 'ignore',
            onExit() {
                order.push('onExit');
                callback.resolve();
            },
        });
        strictEqual(child.stdin, input);
        strictEqual(input.locked, true);
        strictEqual(await child.exited, status);
        order.push('exited');
        await Promise.resolve();
        order.push('reaction');
        await callback.promise;
        deepStrictEqual(order, ['cancel', 'exited', 'reaction', 'onExit']);
        strictEqual(input.locked, true);
        if (status === 0) strictEqual(cancelled, undefined);
        else {
            ok(cancelled instanceof DOMException);
            strictEqual(cancelled.name, 'AbortError');
        }
    }
});

Deno.test({ name: 'bun: unref releases child and output pipe references until ref', ignore: isWindows, timeout: 15000 }, () => {
    const result = spawnSync([Deno.execPath(), 'eval', `
        const child = Bun.spawn(['/bin/sleep', '3'], { stdout: 'pipe', stderr: 'ignore' });
        child.exited.then(status => console.log('close:' + status));
        process.once('beforeExit', () => {
            console.log('before:' + child.exitCode);
            child.ref();
            child.kill('SIGTERM');
        });
        child.unref();
    `], { timeout: 8000 });
    strictEqual(result.exitCode, 0, result.stderr.toString());
    strictEqual(result.stdout.toString(), 'before:null\nclose:143\n');
});

Deno.test({ name: 'bun: spawn FileSink serializes stdin writes and closes with EOF', timeout: 10000 }, async () => {
    const child = spawn(isWindows
        ? ['cmd.exe', '/d', '/s', '/c', 'more']
        : ['/bin/cat'], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    ok(child.stdin && typeof child.stdin === 'object' && 'write' in child.stdin);
    const sinkPrototype = Object.getPrototypeOf(child.stdin) as Record<string, Function>;
    for (const name of ['start', 'write', 'flush', 'end']) {
        throws(() => Reflect.apply(sinkPrototype[name], {}, name === 'write' ? ['x'] : []), {
            name: 'TypeError', message: 'Expected FileSink', code: 'ERR_INVALID_THIS',
        });
    }
    throws(() => new (child.stdin.constructor as new () => object)(), {
        name: 'TypeError', message: 'Illegal constructor', code: 'ERR_ILLEGAL_CONSTRUCTOR',
    });
    strictEqual(Reflect.apply(sinkPrototype.ref, null, []), undefined);
    strictEqual(Reflect.apply(sinkPrototype.unref, {}, []), undefined);
    child.stdin.start({ highWaterMark: 2 });
    const first = child.stdin.write('abc');
    const second = child.stdin.write(new Uint8Array([100, 101]));
    strictEqual(await first, 3);
    strictEqual(await second, 2);
    strictEqual(await child.stdin.flush(), 5);
    strictEqual(await child.stdin.end(), 0);
    strictEqual(await child.stdout.text(), isWindows ? 'abcde\r\n' : 'abcde');
    strictEqual(await child.exited, 0);
    strictEqual(child.stdin.write('late'), true);
    strictEqual(child.stdin.flush(), true);
    throws(() => child.stdin.write(null as never), {
        name: 'TypeError',
        message: 'write() expects a string, ArrayBufferView, or ArrayBuffer',
        code: 'ERR_STREAM_NULL_VALUES',
    });
});

Deno.test({ name: 'bun: lazy process pipes start independently on access and preserve lifecycle', ignore: isWindows, timeout: 10000 }, async () => {
    await withTempDir('bun-process-lazy', async (root) => {
        const marker = join(root, 'drained');
        const command = ['/bin/sh', '-c',
            'printf ready >&2; dd if=/dev/zero bs=65536 count=16 2>/dev/null; printf done > "$1"',
            'sh', marker];
        const child = spawn(command, { lazy: true, stdout: 'pipe', stderr: 'pipe' });
        try {
            const reader = child.stderr.getReader();
            deepStrictEqual([...((await reader.read()).value!)], [114, 101, 97, 100, 121]);
            await Bun.sleep(50);
            throws(() => Deno.statSync(marker), Deno.errors.NotFound);

            const output = child.readable.bytes();
            strictEqual(child.readable, child.stdout);
            strictEqual((await output).byteLength, 65536 * 16);
            strictEqual(await child.exited, 0);
            strictEqual((await reader.read()).done, true);
            reader.releaseLock();
            strictEqual(await Deno.readTextFile(marker), 'done');
        } finally {
            if (!child.killed) child.kill('SIGKILL');
            await child.exited;
        }

        const eager = spawn(command, { stdout: 'pipe', stderr: 'ignore' });
        strictEqual(await eager.exited, 0);
        strictEqual((await eager.stdout.bytes()).byteLength, 65536 * 16);

        const inheritedStdoutMarker = join(root, 'inherited-stdout-drained');
        const inheritedStderrMarker = join(root, 'inherited-stderr-drained');
        const inherited = spawn(['/bin/sh', '-c',
            '(dd if=/dev/zero bs=65536 count=32 2>/dev/null; printf done > "$1") 2>/dev/null & '
                + '(dd if=/dev/zero bs=65536 count=32 >&2 2>/dev/null; printf done > "$2") >/dev/null & exit 0',
            'sh', inheritedStdoutMarker, inheritedStderrMarker], { lazy: true, stdout: 'pipe', stderr: 'pipe' });
        try {
            strictEqual(await inherited.exited, 0);
            await Bun.sleep(250);
            throws(() => Deno.statSync(inheritedStdoutMarker), Deno.errors.NotFound);
            throws(() => Deno.statSync(inheritedStderrMarker), Deno.errors.NotFound);

            const inheritedStdout = inherited.stdout;
            strictEqual((await inheritedStdout.bytes()).byteLength, 65536 * 32);
            strictEqual(await Deno.readTextFile(inheritedStdoutMarker), 'done');
            throws(() => Deno.statSync(inheritedStderrMarker), Deno.errors.NotFound);

            const inheritedStderr = inherited.stderr;
            strictEqual((await inheritedStderr.bytes()).byteLength, 65536 * 32);
            strictEqual(await Deno.readTextFile(inheritedStderrMarker), 'done');
        } finally {
            for (const output of [inherited.stdout, inherited.stderr]) {
                if (output && typeof output !== 'number') await output.cancel();
            }
        }

        const exited = Promise.withResolvers<unknown[]>();
        const buffered = spawn(['/bin/sh', '-c', 'printf out; printf err >&2; exit 7'], {
            lazy: true, stdout: 'pipe', stderr: 'pipe',
            onExit(child, code, signal, error) {
                exited.resolve([child === buffered, code, signal, error]);
            },
        });
        strictEqual(await buffered.exited, 7);
        deepStrictEqual(await exited.promise, [true, 7, null, undefined]);
        strictEqual(await buffered.stdout.text(), 'out');
        strictEqual(await buffered.stderr.text(), 'err');

        for (const lazy of [1, 'yes']) {
            const limited = spawn(['/bin/cat', '/dev/zero'], {
                lazy: lazy as never, maxBuffer: 2, stdout: 'pipe', stderr: 'ignore',
            });
            const output = limited.stdout;
            const drained = output && typeof output !== 'number'
                ? output.bytes().catch(() => new Uint8Array())
                : Promise.resolve(new Uint8Array());
            strictEqual(await limited.exited, 143);
            await drained;
            if (output && typeof output !== 'number') await output.cancel();
        }

        const controller = new AbortController();
        for (const name of ['aborted', 'addEventListener', 'removeEventListener']) {
            Object.defineProperty(controller.signal, name, { get() { throw new Error('shadowed ' + name); } });
        }
        const cancelled = spawn(['/bin/sh', '-c', 'exec cat /dev/zero'], {
            lazy: true, signal: controller.signal, stdout: 'pipe', stderr: 'ignore',
        });
        controller.abort();
        strictEqual(await cancelled.exited, 143);
        strictEqual(cancelled.signalCode, 'SIGTERM');
        await cancelled.stdout.cancel();
    });
});

Deno.test({ name: 'bun: spawn FileSink uses intrinsic binary brands and view slots', ignore: isWindows, timeout: 10000 }, async () => {
    const child = spawn(['/bin/cat'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const foreign = runInNewContext(`(() => {
        const buffer = new ArrayBuffer(6);
        new Uint8Array(buffer).set([10, 11, 12, 13, 14, 15]);
        return { buffer, typed: new Uint16Array(buffer, 2, 2), data: new DataView(buffer, 3, 2) };
    })()`);
    for (const value of Object.values(foreign) as object[]) {
        shadowBufferGetters(value);
    }

    strictEqual(await child.stdin.write(foreign.buffer), 6);
    strictEqual(await child.stdin.write(foreign.typed), 4);
    strictEqual(await child.stdin.write(foreign.data), 2);

    const detached = new ArrayBuffer(4);
    const detachedTyped = new Uint8Array(detached, 1, 2);
    const detachedData = new DataView(detached, 1, 2);
    structuredClone(detached, { transfer: [detached] });
    strictEqual(await child.stdin.write(detached), 0);
    strictEqual(await child.stdin.write(detachedTyped), 0);
    strictEqual(await child.stdin.write(detachedData), 0);

    for (const value of [new Proxy(foreign.buffer, {}), new Proxy(foreign.typed, {}), new Proxy(foreign.data, {})]) {
        throws(() => child.stdin.write(value), {
            name: 'TypeError',
            message: 'write() expects a string, ArrayBufferView, or ArrayBuffer',
            code: 'ERR_INVALID_ARG_TYPE',
        });
    }

    const originalIsView = ArrayBuffer.isView;
    let intrinsicWrite: Promise<number> | true;
    try {
        ArrayBuffer.isView = (() => { throw new Error('replacement called'); }) as typeof ArrayBuffer.isView;
        intrinsicWrite = child.stdin.write(new Uint8Array([20, 21]));
    } finally {
        ArrayBuffer.isView = originalIsView;
    }
    strictEqual(await intrinsicWrite!, 2);

    await child.stdin.end();
    deepStrictEqual([...await child.stdout.bytes()], [10, 11, 12, 13, 14, 15, 12, 13, 14, 15, 13, 14, 20, 21]);
    strictEqual(await child.exited, 0);
});

Deno.test({ name: 'bun: spawn and spawnSync replace explicit env and preserve typed-array offsets', timeout: 10000 }, async () => {
    const previousSet = Deno.env.get('CNO_SET');
    const previousDrop = Deno.env.get('CNO_DROP');
    try {
        Deno.env.set('CNO_SET', 'parent');
        Deno.env.set('CNO_DROP', 'parent');
        await withTempDir('bun-process-env', async (root) => {
            const asyncChild = spawn([Deno.execPath(), 'eval', '--no-lock',
                `console.log(Deno.env.get('CNO_SET') + ':' + (Deno.env.get('CNO_DROP') ?? 'unset'))`], {
                cwd: root,
                env: { CNO_SET: 'yes', CNO_DROP: undefined },
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const [asyncStdout, asyncStderr, asyncExit] = await Promise.all([
                asyncChild.stdout.text(), asyncChild.stderr.text(), asyncChild.exited,
            ]);
            strictEqual(asyncExit, 0, asyncStderr);
            strictEqual(asyncStdout.trim(), 'yes:unset');

            const bytes = new Uint8Array([0, 65, 66, 67, 0]);
            const sync = spawnSync([Deno.execPath(), 'eval', '--no-lock', `
                const input = new Uint8Array(3);
                let offset = 0;
                while (offset < input.length) {
                    const count = Deno.stdin.readSync(input.subarray(offset));
                    if (count === null || count === 0) break;
                    offset += count;
                }
                const env = [Deno.env.get('CNO_ONLY') ?? 'missing', Deno.env.get('CNO_SET') ?? 'unset',
                    Deno.env.get('CNO_DROP') ?? 'unset'].join(':');
                Deno.stdout.writeSync(new TextEncoder().encode(env + ':' + new TextDecoder().decode(input.subarray(0, offset))));
            `], {
                cwd: root,
                env: { CNO_ONLY: 'value' },
                stdin: bytes.subarray(1, 4),
                stdout: 'pipe',
                stderr: 'pipe',
            });
            strictEqual(sync.exitCode, 0, sync.stderr.toString());
            strictEqual(sync.stdout.toString(), 'value:unset:unset:ABC');
            strictEqual(sync.success, true);
        });
    } finally {
        if (previousSet === undefined) Deno.env.delete('CNO_SET');
        else Deno.env.set('CNO_SET', previousSet);
        if (previousDrop === undefined) Deno.env.delete('CNO_DROP');
        else Deno.env.set('CNO_DROP', previousDrop);
    }
});

Deno.test({ name: 'bun: child stdio uses borrowed descriptors at their current offsets', timeout: 15000 }, async () => {
    await withTempDir('bun-fd', async (root) => {
        const source = join(root, 'source');
        const target = join(root, 'target');
        Deno.writeTextFileSync(source, '0input');
        const input = openSync(source, 'r');
        const output = openSync(target, 'w');
        try {
            strictEqual(readSync(input, new Uint8Array(1), 0, 1, null), 1);
            writeSync(output, '<');
            const command = [Deno.execPath(), 'eval', 'const fs = require("node:fs"); fs.writeSync(1, fs.readFileSync(0)); fs.writeSync(2, "!")'];
            const sync = spawnSync(command, { stdin: input, stdout: output, stderr: output });
            strictEqual(sync.exitCode, 0);
            strictEqual(sync.stdout, output);
            strictEqual(sync.stderr, output);
            strictEqual(Deno.readTextFileSync(target), '<input!');
            const child = spawn(command, { stdio: [input, output, output] });
            strictEqual(child.stdin, input);
            strictEqual(child.stdout, output);
            strictEqual(child.stderr, output);
            strictEqual(await child.exited, 0);
            const fileChild = spawn(command, { stdin: Bun.file(input), stdout: Bun.file(output), stderr: Bun.file(output) });
            strictEqual(fileChild.stdin, input);
            strictEqual(fileChild.stdout, output);
            strictEqual(fileChild.stderr, output);
            strictEqual(await fileChild.exited, 0);
            writeSync(output, '>');
            strictEqual(Deno.readTextFileSync(target), '<input!!!>');
            for (const launch of [spawnSync, spawn]) {
                throws(() => launch(command, { stdout: 0x7ffffffe }), { code: 'EBADF', syscall: 'posix_spawn' });
                throws(() => launch(command, { stdout: 2 ** 32 + 1 }), { code: 'ERR_INVALID_ARG_TYPE' });
            }
        } finally {
            closeSync(output);
            closeSync(input);
        }
    });
});

Deno.test({ name: 'bun: child path stdio resolves against cwd without truncating outputs', timeout: 15000 }, async () => {
    await withTempDir('bun-spawn-file', async (root) => {
        const target = join(root, 'target');
        Deno.writeTextFileSync(join(root, 'input'), 'data');
        const source = Bun.file('input').slice(1, 2);
        const output = Bun.file('target');
        Object.defineProperty(output, 'name', { get() { throw new Error('shadowed path'); } });
        const command = [Deno.execPath(), 'eval', 'const fs = require("node:fs"); fs.writeSync(1, fs.readFileSync(0)); fs.writeSync(2, "!")'];
        const sync = spawnSync(command, { cwd: root, stdin: source, stdout: output, stderr: Bun.file('err') });
        strictEqual(sync.exitCode, 0);
        strictEqual(sync.stdout, undefined);
        strictEqual(sync.stderr, undefined);
        strictEqual(Deno.readTextFileSync(target), 'data');
        strictEqual(Deno.readTextFileSync(join(root, 'err')), '!');

        const child = spawn(command, { cwd: root, stdio: [Bun.file('empty'), output, output] });
        strictEqual(child.stdin, undefined);
        strictEqual(child.stdout, undefined);
        strictEqual(child.stderr, undefined);
        strictEqual(await child.exited, 0);
        strictEqual(Deno.readTextFileSync(join(root, 'empty')), '');
        strictEqual(Deno.readTextFileSync(target), '!ata');

        for (const launch of [spawnSync, spawn]) {
            throws(() => launch(command, { cwd: root, stdout: Bun.file('missing/output') }), {
                code: 'ENOENT', syscall: 'posix_spawn', path: command[0],
            });
            throws(() => launch(command, { cwd: root, stdout: Bun.file('not-created'), stderr: new Blob() as never }), {
                code: 'ERR_INVALID_ARG_TYPE',
            });
            throws(() => Deno.statSync(join(root, 'not-created')), Deno.errors.NotFound);
            throws(() => launch(['missing-command-with-no-path'], {
                cwd: root, env: { PATH: root }, stdout: Bun.file('not-launched'),
            }), { code: 'ENOENT', path: 'missing-command-with-no-path' });
            throws(() => Deno.statSync(join(root, 'not-launched')), Deno.errors.NotFound);
        }
        const inherited = spawn([Deno.execPath(), 'eval', '0'], { stdio: [Bun.stdin, Bun.stdout, Bun.stderr] });
        strictEqual(await inherited.exited, 0);
        strictEqual(inherited.stdin, undefined);
        strictEqual(inherited.stdout, undefined);
        strictEqual(inherited.stderr, undefined);
    });
});

Deno.test({ name: 'bun: static Blob stdin uses intrinsic slots and constructors', ignore: isWindows, timeout: 10000 }, async () => {
    const output = async (value: Blob) => {
        const child = spawn(['/bin/cat'], { stdin: value, stdout: 'pipe', stderr: 'pipe' });
        strictEqual(await child.exited, 0);
        return child.stdout.text();
    };
    const syncOutput = (value: Blob) => spawnSync(['/bin/cat'], {
        stdin: value,
        stdout: 'pipe',
        stderr: 'pipe',
    }).stdout.toString();

    const asyncBlob = new Blob(['async-slots']);
    const syncBlob = new File(['sync-slots'], 'stdin.txt');
    Object.setPrototypeOf(asyncBlob, null);
    Object.setPrototypeOf(syncBlob, null);
    strictEqual(await output(asyncBlob), 'async-slots');
    strictEqual(syncOutput(syncBlob), 'sync-slots');

    for (const value of [Object.create(Blob.prototype), new Proxy(new Blob(['proxy']), {})]) {
        throws(() => spawn(['/bin/cat'], { stdin: value }), (error: Error & { code?: string }) =>
            error.code === 'ERR_INVALID_ARG_TYPE');
        throws(() => spawnSync(['/bin/cat'], { stdin: value }), (error: Error & { code?: string }) =>
            error.code === 'ERR_INVALID_ARG_TYPE');
    }

    let getterCalls = 0;
    const getterBlob = new Blob(['intrinsic']);
    for (const name of ['bytes', 'arrayBuffer', 'stream', 'size'] as const) {
        Object.defineProperty(getterBlob, name, { get() { getterCalls++; throw new Error(name); } });
    }
    strictEqual(await output(getterBlob), 'intrinsic');
    strictEqual(syncOutput(getterBlob), 'intrinsic');
    strictEqual(getterCalls, 0);

    const response = new Response('body');
    Object.defineProperty(response, 'body', { get() { throw new Error('shadowed response'); } });
    const requestChild = spawn(['/bin/cat'], { stdin: response, stdout: 'pipe' });
    strictEqual(requestChild.stdin, undefined);
    strictEqual(await requestChild.stdout.text(), 'body');
    strictEqual(await requestChild.exited, 0);
    throws(() => spawn(['/bin/cat'], { stdin: response }), { code: 'ERR_BODY_ALREADY_USED' });

    const blobDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Blob')!;
    const fileDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'File')!;
    const oldBlob = new Blob(['old-blob']);
    const oldFile = new File(['old-file'], 'stdin.txt');
    try {
        Reflect.set(globalThis, 'Blob', function ReplacementBlob() {});
        Reflect.set(globalThis, 'File', function ReplacementFile() {});
        strictEqual(await output(oldBlob), 'old-blob');
        strictEqual(syncOutput(oldFile), 'old-file');
    } finally {
        Object.defineProperty(globalThis, 'Blob', blobDescriptor);
        Object.defineProperty(globalThis, 'File', fileDescriptor);
    }
});

Deno.test({ name: 'bun: spawn reports signal termination with Bun exit semantics', ignore: isWindows, timeout: 10000 }, async () => {
    const child = spawn(['/bin/sh', '-c', 'while :; do sleep 1; done'], {
        stdout: 'ignore',
        stderr: 'ignore',
    });
    child.kill(0);
    strictEqual(child.killed, false);
    child.kill('SIGTERM');
    strictEqual(child.killed, false);
    strictEqual(await child.exited, 143);
    strictEqual(child.exitCode, null);
    strictEqual(child.signalCode, 'SIGTERM');
    strictEqual(child.killed, true);
    if (supportsAsyncResourceUsage) assertResourceUsage(child.resourceUsage());

    const sync = spawnSync(['/bin/sh', '-c', 'kill -TERM $$']);
    strictEqual(sync.exitCode, null as never);
    strictEqual(sync.signalCode, 'SIGTERM');
    strictEqual(sync.success, false);

    if (Deno.build.os === 'linux') {
        const realtime = spawn(['/bin/sh', '-c', 'kill -35 $$'], { stdout: 'ignore', stderr: 'ignore' });
        strictEqual(await realtime.exited, 163);
        strictEqual(realtime.exitCode, null);
        strictEqual(realtime.signalCode, 35);
        const syncRealtime = spawnSync(['/bin/sh', '-c', 'kill -35 $$']);
        strictEqual(syncRealtime.exitCode, null as never);
        strictEqual(syncRealtime.signalCode, 35);
        strictEqual(syncRealtime.success, false);
    }
});

Deno.test({ name: 'bun: process validation throws synchronously without launching', timeout: 10000 }, async () => {
    throws(() => spawn([]), (error: Error & { code?: string }) => error.code === 'ERR_INVALID_ARG_TYPE');
    throws(() => spawnSync([]), (error: Error & { code?: string }) => error.code === 'ERR_INVALID_ARG_TYPE');
    throws(() => spawnSync(['/definitely/not/a/cno-command']), (error: Error & { code?: string }) => error.code === 'ENOENT');
    await withTempDir('bun-process-invalid', async (root) => {
        const missing = join(root, 'missing');
        throws(() => spawn(['/bin/sh'], { cwd: missing }), (error: Error & { code?: string }) => error.code === 'ENOENT');
        throws(() => spawnSync(['/bin/sh'], { cwd: missing }), (error: Error & { code?: string }) => error.code === 'ENOENT');
    });

    const reason = new Error('cancelled');
    const signal = AbortSignal.abort(reason);
    const cancelled = (error: Error & { code?: string }) =>
        error.name === 'AbortError' && error.code === 'ABORT_ERR' && error.cause === reason;
    const command = [Deno.execPath(), 'eval', ''];
    throws(() => spawn(command, { signal }), cancelled);
    throws(() => spawnSync(command, { signal }), cancelled);
    throws(() => spawnSync(command, { timeout: -1 }), { code: 'ERR_OUT_OF_RANGE' });
    throws(() => spawnSync(command, { timeout: 1.5 }), { code: 'ERR_INVALID_ARG_TYPE' });
    throws(() => spawnSync(command, { signal: {} as AbortSignal }), { code: 'ERR_INVALID_ARG_TYPE' });
    const child = spawn(isWindows
        ? ['cmd.exe', '/d', '/s', '/c', 'ping -n 6 127.0.0.1 >NUL']
        : ['/bin/sh', '-c', 'sleep 5'], { timeout: 5, stdout: 'ignore', stderr: 'ignore' });
    ok(await child.exited !== 0);
    strictEqual(child.killed, true);
});

Deno.test({ name: 'bun: process validates argv0 and killSignal before launch and preserves exec failures', ignore: isWindows, timeout: 10000 }, () => {
    const code = (name: string) => (error: Error & { code?: string }) => error.code === name;
    throws(() => spawnSync(['/bin/echo', 'a\0b']), code('ERR_INVALID_ARG_VALUE'));
    throws(() => spawn(['/bin/echo', 'a\0b']), code('ERR_INVALID_ARG_VALUE'));
    throws(() => spawnSync(['/bin/echo'], { env: { X: 'a\0b' } }), code('ERR_INVALID_ARG_VALUE'));
    throws(() => spawnSync(['/bin/echo'], { cwd: '/tmp\0x' }), code('ERR_INVALID_ARG_VALUE'));
    throws(() => spawn(['/bin/echo'], { killSignal: 'SIGFOO' }), code('ERR_INVALID_ARG_TYPE'));
    throws(() => spawnSync(['/bin/echo'], { killSignal: 'SIGFOO' }), code('ERR_INVALID_ARG_TYPE'));
    throws(() => spawnSync(['/bin/echo'], { killSignal: 0 }), code('ERR_UNKNOWN_SIGNAL'));
    throws(() => spawnSync(['/bin/echo'], { argv0: 'a\0b' }), code('ERR_INVALID_ARG_VALUE'));
    throws(() => spawnSync(['/']), code('EACCES'));
    const result = spawnSync(['/bin/sh', '-c', 'printf %s "$0"; exit 127'], { argv0: 'sh' });
    strictEqual(result.exitCode, 127);
    strictEqual(result.stdout.toString(), 'sh');
});

Deno.test({ name: 'bun: spawnSync enforces deadlines with and without pipe activity', timeout: 10000 }, () => {
    const command = isWindows ? [Deno.execPath(), 'eval', 'await Bun.sleep(2500)'] : ['/bin/sleep', '2'];
    const result = spawnSync(command, { stdout: 'ignore', stderr: 'ignore', timeout: 50, killSignal: 'SIGKILL' });
    strictEqual(result.success, false);
    strictEqual(result.exitCode, null);
    strictEqual(result.signalCode, 'SIGKILL');

    if (!isWindows) {
        const input = new Uint8Array(1024 * 1024);
        const blocked = spawnSync(['/bin/sh', '-c', 'printf ready; exec sleep 2'], { stdin: input, timeout: 350 });
        strictEqual(blocked.signalCode, 'SIGTERM');
        strictEqual(blocked.stdout.toString(), 'ready');
    }
});

Deno.test({ name: 'bun: spawnSync limits each output pipe independently while preserving the triggering bytes', ignore: isWindows, timeout: 10000 }, () => {
    const result = spawnSync(['/bin/sh', '-c', 'printf abcd; printf efgh >&2'], {
        signal: new AbortController().signal, maxBuffer: 4, timeout: 2 ** 31 + 5,
    });
    strictEqual(result.success, true);
    strictEqual(result.stdout.toString(), 'abcd');
    strictEqual(result.stderr.toString(), 'efgh');
    for (const pipe of ['stdout', 'stderr'] as const) {
        const script = pipe === 'stdout' ? 'printf 12345678' : 'printf 12345678 >&2';
        const limited = spawnSync(['/bin/sh', '-c', script + '; exec sleep 2'], { maxBuffer: 2, killSignal: 9 });
        strictEqual(limited[pipe].toString(), '12345678');
        strictEqual(limited.exitCode, null);
        strictEqual(limited.signalCode, 'SIGKILL');
    }
});

Deno.test({ name: 'bun: spawn timeout above the timer limit does not fire immediately', ignore: isWindows, timeout: 10000 }, async () => {
    const child = spawn(['/bin/sh', '-c', 'sleep 0.3; printf done'], {
        timeout: 2 ** 31 + 5,
        stdout: 'pipe',
        stderr: 'ignore',
    });
    strictEqual(await child.stdout.text(), 'done');
    strictEqual(await child.exited, 0);
    strictEqual(child.signalCode, null);
});

Deno.test({ name: 'bun: spawn maxBuffer kills a child that exceeds the stdout limit', ignore: isWindows, timeout: 10000 }, async () => {
    const child = spawn(['/bin/sh', '-c', 'printf 12345678; exec sleep 5'], {
        maxBuffer: 2,
        stdout: 'pipe',
        stderr: 'ignore',
    } as never);
    await child.stdout.text();
    strictEqual(await child.exited, 143);
    strictEqual(child.signalCode, 'SIGTERM');
});

Deno.test({ name: 'bun: FileSink.end treats its argument as metadata and always delivers EOF', ignore: isWindows, timeout: 10000 }, async () => {
    for (const [text, metadata] of [['ok', 'not-an-error' as never], ['err', new Error('boom')]] as const) {
        const child = spawn(['/bin/cat'], { stdin: 'pipe', stdout: 'pipe' });
        strictEqual(await child.stdin.write(text), text.length);
        strictEqual(await child.stdin.end(metadata), text.length);
        strictEqual(await withTimeout(child.stdout.text(), 2000, 'FileSink EOF'), text);
        strictEqual(child.stdin.write('late'), true);
        strictEqual(await child.exited, 0);
    }
});

Deno.test({ name: 'bun: static stdin ignores early child close instead of killing it', ignore: isWindows, timeout: 10000 }, async () => {
    const child = spawn(['/bin/sh', '-c', 'exec 0<&-; sleep 0.3; printf alive'], {
        stdin: new Uint8Array(1 << 20),
        stdout: 'pipe',
        stderr: 'ignore',
    });
    strictEqual(await child.stdout.text(), 'alive');
    strictEqual(await child.exited, 0);
    strictEqual(child.signalCode, null);
});
