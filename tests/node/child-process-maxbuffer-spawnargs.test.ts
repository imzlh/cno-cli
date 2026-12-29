import { strictEqual, ok, throws, deepStrictEqual } from 'node:assert';
import { Buffer } from 'node:buffer';
import { spawn, spawnSync, execSync, execFileSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { finished } from 'node:stream';
import { scriptIn } from '../_helpers/child-script';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const missingCommand = 'definitely-not-a-real-binary-xyz';
const binaryOutput = 'const total=Number(process.argv[2]);const bytes=Buffer.alloc(total);'
    + 'for(let index=0;index<total;index++)bytes[index]=index%256;require("fs").writeSync(1,bytes);';

function assertOverflow(result: SpawnSyncReturns<Buffer | string>, command: string, args: string[]): void {
    const error = result.error as (NodeJS.ErrnoException & { spawnargs: string[] }) | undefined;
    ok(error);
    strictEqual(error.code, 'ENOBUFS');
    ok(typeof error.errno === 'number' && error.errno < 0);
    strictEqual(error.syscall, `spawnSync ${command}`);
    strictEqual(error.path, command);
    deepStrictEqual(error.spawnargs, args);
    ok(result.pid > 0);
    strictEqual(result.output[0], null);
    strictEqual(result.output[1], result.stdout);
    strictEqual(result.output[2], result.stderr);
}

Deno.test({ name: 'child_process: sync output uses a combined budget and stops the child', timeout: 10000 }, async () => {
    await withTempDir('cp-budget', async dir => {
        const marker = `${dir}/late`;
        const script = scriptIn(dir, 'combined.js',
            'const fs=require("fs");fs.writeSync(1,"a".repeat(700));fs.writeSync(2,"b".repeat(700));'
            + 'setTimeout(()=>fs.writeFileSync(process.argv[2],"late"),800);'
            + 'setTimeout(()=>process.exit(41),1200);');
        const args = [script, marker];
        let limitReads = 0;
        const result = spawnSync(process.execPath, args, {
            get maxBuffer() { limitReads++; return 1000; },
            timeout: 3000,
        });
        assertOverflow(result, process.execPath, args);
        strictEqual(limitReads, 1);
        strictEqual(result.status, null);
        strictEqual(result.signal, 'SIGTERM');
        ok(result.stdout.length + result.stderr.length > 1000);
        ok(result.stdout.length <= 700 && result.stderr.length <= 700);
        deepStrictEqual(result.stdout, Buffer.alloc(result.stdout.length, 'a'));
        deepStrictEqual(result.stderr, Buffer.alloc(result.stderr.length, 'b'));
        strictEqual(existsSync(marker), false);
    });
});

Deno.test({ name: 'child_process: sync output retains a bounded binary prefix', timeout: 10000 }, async () => {
    await withTempDir('cp-prefix', async dir => {
        const script = scriptIn(dir, 'binary.js', binaryOutput);
        const total = 4 * 1024 * 1024;
        const maxBuffer = 32768;
        const args = [script, String(total)];
        const result = spawnSync(process.execPath, args, { maxBuffer, timeout: 3000 });
        assertOverflow(result, process.execPath, args);
        ok(result.stdout.length > maxBuffer && result.stdout.length < total / 4);
        const prefix = Buffer.alloc(result.stdout.length);
        for (let index = 0; index < prefix.length; index++) prefix[index] = index % 256;
        deepStrictEqual(result.stdout, prefix);
    });
});

Deno.test({
    name: 'child_process: sync overflow preserves handled and already-exited status',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempDir('cp-overflow-exit', async dir => {
        const script = scriptIn(dir, 'handled.js',
            'process.on("SIGTERM",()=>process.exit(23));const fs=require("fs");'
            + 'fs.writeSync(1,"a".repeat(700));fs.writeSync(2,"b".repeat(700));'
            + 'setTimeout(()=>process.exit(41),1500);');
        for (const [command, args] of [
            [process.execPath, [script]],
            ['/bin/sh', ['-c', '(sleep 0.1; printf "%0700d" 0; printf "%0700d" 0 >&2) & exit 23']],
        ] as const) {
            const result = spawnSync(command, [...args], { maxBuffer: 1000, timeout: 3000 });
            assertOverflow(result, command, [...args]);
            strictEqual(result.status, 23);
            strictEqual(result.signal, null);
            ok(result.stdout.length + result.stderr.length > 1000);
        }
    });
});

Deno.test({ name: 'child_process: sync capture distinguishes default, unlimited and fractional caps', timeout: 20000 }, async () => {
    await withTempDir('cp-limits', async dir => {
        const script = scriptIn(dir, 'binary.js', binaryOutput);
        const total = 1280 * 1024;
        const args = [script, String(total)];
        const limited = spawnSync(process.execPath, args, { timeout: 3000 });
        assertOverflow(limited, process.execPath, args);
        ok(limited.stdout.length > 1024 * 1024 && limited.stdout.length <= 1280 * 1024);
        for (const maxBuffer of [undefined, null, 0, Infinity, Number.MAX_VALUE]) {
            const result = spawnSync(process.execPath, args, { maxBuffer, timeout: 3000 } as never);
            strictEqual('error' in result, false, String(maxBuffer));
            strictEqual(result.status, 0);
            strictEqual(result.signal, null);
            strictEqual(result.stdout.length, total);
        }
        for (const [maxBuffer, bytes] of [[0.5, 0], [0.5, 1], [1.5, 1], [1.5, 2]]) {
            const args = [script, String(bytes)];
            const result = spawnSync(process.execPath, args, { maxBuffer, timeout: 3000 });
            if (bytes > maxBuffer) assertOverflow(result, process.execPath, args);
            else {
                strictEqual('error' in result, false);
                strictEqual(result.status, 0);
            }
            strictEqual(result.stdout.length, bytes);
        }
        for (const maxBuffer of [-1, NaN]) {
            throws(() => spawnSync(process.execPath, [script, '1'], { maxBuffer }), {
                name: 'RangeError', code: 'ERR_OUT_OF_RANGE',
            });
        }
    });
});

Deno.test('child_process: sync capture budgets bytes before decoding', () => {
    const text = '\u4e2d'.repeat(500);
    const args = ['-e', `require("fs").writeSync(1,${JSON.stringify(text)})`];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1000, timeout: 3000 });
    assertOverflow(result, process.execPath, args);
    const prefix = result.stdout.endsWith('\ufffd') ? result.stdout.slice(0, -1) : result.stdout;
    strictEqual(prefix, text.slice(0, prefix.length));
    ok(result.stdout.length <= text.length);
    for (const encoding of ['hex', 'base64'] as const) {
        const encoded = spawnSync(process.execPath, ['-e', 'require("fs").writeSync(1,"x".repeat(700))'], {
            encoding, maxBuffer: 800, timeout: 3000,
        });
        strictEqual('error' in encoded, false);
        strictEqual(encoded.status, 0);
        strictEqual(encoded.stdout, Buffer.alloc(700, 'x').toString(encoding));
    }
});

Deno.test({ name: 'child_process: spawn failures preserve command metadata', timeout: 10000 }, async () => {
    for (const command of [missingCommand, 'D:/definitely/not/a/real/path/nope-missing.exe']) {
        const child = spawn(command, ['a', 'b']);
        const error = await withTimeout(new Promise<NodeJS.ErrnoException & { spawnargs: string[] }>((resolve, reject) => {
            child.once('error', resolve);
            child.once('close', () => reject(new Error(`missing error for ${command}`)));
        }), 3000, 'spawn failure');
        strictEqual(error.code, 'ENOENT');
        strictEqual(error.syscall, `spawn ${command}`);
        strictEqual(error.path, command);
        deepStrictEqual(error.spawnargs, ['a', 'b']);
        const result = spawnSync(command, ['a', 'b']);
        const syncError = result.error as NodeJS.ErrnoException & { spawnargs: string[] };
        strictEqual(syncError.code, 'ENOENT');
        strictEqual(syncError.syscall, `spawnSync ${command}`);
        strictEqual(syncError.path, command);
        deepStrictEqual(syncError.spawnargs, ['a', 'b']);
    }
});

Deno.test({ name: 'child_process: failed spawn preserves per-slot stdio and settles streams', timeout: 10000 }, async () => {
    const modes: Array<{
        stdio: 'pipe' | 'ignore' | 'inherit' | Array<'pipe' | 'ignore' | 'inherit'>;
        pipeSlots: number[];
    }> = [
        { stdio: 'pipe', pipeSlots: [0, 1, 2] },
        { stdio: 'ignore', pipeSlots: [] },
        { stdio: 'inherit', pipeSlots: [] },
        { stdio: ['pipe', 'ignore', 'inherit'], pipeSlots: [0] },
        { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], pipeSlots: [0, 1, 2, 3] },
    ];
    for (const { stdio, pipeSlots } of modes) {
        const child = spawn(missingCommand, ['a'], { stdio });
        const failed = new Promise<NodeJS.ErrnoException>((resolve, reject) => {
            child.once('error', resolve);
            child.once('close', () => reject(new Error('missing spawn error')));
        });
        child.stdout?.on('data', () => {});
        child.stderr?.on('data', () => {});
        strictEqual(child.stdio.length, Array.isArray(stdio) ? stdio.length : 3);
        for (let slot = 0; slot < child.stdio.length; slot++) {
            strictEqual(child.stdio[slot] != null, pipeSlots.includes(slot), `stdio slot ${slot}`);
        }
        const settled = stdio === 'pipe' ? Promise.all([child.stdout, child.stderr, child.stdin].map(stream =>
            new Promise<string>(resolve => finished(stream!, error => resolve(error?.code ?? 'clean'))))) : undefined;
        strictEqual((await withTimeout(failed, 3000, 'failed spawn')).code, 'ENOENT');
        if (settled) {
            deepStrictEqual(await withTimeout(settled, 3000, 'failed stdio'), [
                'clean', 'clean', 'ERR_STREAM_PREMATURE_CLOSE',
            ]);
        }
    }
});

Deno.test({ name: 'child_process: extra stdio destroy supports wrappers and closes its pipe', timeout: 10000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},400)'], {
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', () => resolve());
    });
    try {
        const extra = child.stdio[3]!;
        const original = extra._destroy;
        extra._destroy = (...args) => original.call(extra, ...args);
        const closed = new Promise<void>((resolve, reject) => {
            extra.once('close', resolve);
            extra.once('error', reject);
        });
        extra.destroy();
        await withTimeout(closed, 3000, 'extra stdio close');
    } finally {
        child.kill();
        await withTimeout(exited, 3000, 'extra stdio child');
    }
});

Deno.test({ name: 'child_process: sync exec failures append only nonempty stderr', timeout: 10000 }, () => {
    for (const useShell of [false, true]) {
        for (const stderr of ['', 'BOOM']) {
            const script = `process.stderr.write('${stderr}');process.exit(4)`;
            const invoke = () => useShell
                ? execSync(`"${process.execPath}" -e "${script}"`, { stdio: 'pipe' })
                : execFileSync(process.execPath, ['-e', script], { stdio: 'pipe' });
            throws(invoke, (error: NodeJS.ErrnoException & { status?: number }) => {
                strictEqual(error.status, 4);
                ok(error.message.startsWith('Command failed: '));
                strictEqual(error.message.endsWith(stderr ? '\nBOOM' : '\n'), stderr !== '');
                strictEqual('error' in error, false);
                return true;
            });
        }
    }
});
