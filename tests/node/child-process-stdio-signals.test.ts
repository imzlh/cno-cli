/**
 * child_process: stdio configurations, encoding/buffering, Windows signal
 * reality, and argument/env quoting.
 *
 * Every expectation here was measured against real Node v24.18.0 on Windows 11
 * before being written down; where cno cannot match Node the test pins the
 * honest behaviour and says so.
 */
import { strictEqual, ok, throws, deepStrictEqual } from 'node:assert';
import { spawn, spawnSync, execFile, fork } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import * as fs from 'node:fs';
import { scriptIn } from '../_helpers/child-script';
import { withTempDir } from '../_helpers/temp.ts';

const isWindows = Deno.build.os === 'windows';
const WINDOWS_REQUIRED_ENV_VARS = ['PATH', 'SYSTEMROOT', 'TEMP', 'WINDIR'] as const;

function assertWindowsRequiredEnvPresent(got: Record<string, boolean>): void {
    const parentNames = new Set(Object.keys(Deno.env.toObject()).map(name => name.toUpperCase()));
    for (const name of WINDOWS_REQUIRED_ENV_VARS) {
        strictEqual(got[name], parentNames.has(name), `${name} presence must match the Windows parent environment`);
    }
}

/** Child that writes the 256 byte values 0x00..0xff to stdout. */
const BYTES256 = 'const b=Buffer.alloc(256);for(let i=0;i<256;i++)b[i]=i;require("fs").writeSync(1,b);';

function readByteFixture(encoding: BufferEncoding): Promise<string | Buffer> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`callback never fired for encoding '${encoding}'`)), 15000);
        execFile(process.execPath, ['-e', BYTES256], { encoding }, (error, stdout) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(stdout);
        });
    });
}

// ── encoding ────────────────────────────────────────────────────────────────

// The encodings TextDecoder rejects. Routing decodeOutput through it made the
// exec/execFile callback throw inside the 'close' handler after collectOutput had
// already marked itself settled, so the callback was NEVER invoked: a permanent
// hang, not an error. Measured: no callback after 6s for each of these.
for (const encoding of ['binary', 'hex', 'base64', 'base64url'] as const) {
    Deno.test({ name: `child_process: execFile encoding '${encoding}' invokes its callback`, timeout: 20000 }, async () => {
        const stdout = await readByteFixture(encoding);
        strictEqual(typeof stdout, 'string');
        // Measured lengths on Node v24.18 for 256 input bytes.
        const expected: Record<string, number> = { binary: 256, hex: 512, base64: 344, base64url: 342 };
        strictEqual(stdout.length, expected[encoding]);
    });
}

Deno.test({ name: 'child_process: execFile with an unknown encoding yields a Buffer, not a hang', timeout: 20000 }, async () => {
    // Node does not throw for an encoding Buffer cannot use here — it falls
    // back to the raw Buffer (measured on v24.18).
    const stdout = await readByteFixture('bogus-enc' as BufferEncoding);
    ok(Buffer.isBuffer(stdout), `expected a Buffer, got ${typeof stdout}`);
    strictEqual(stdout.length, 256);
});

Deno.test({ name: "child_process: encoding 'ascii' masks high bytes to 0x7f, not U+FFFD", timeout: 20000 }, () => {
    const r = spawnSync(process.execPath, ['-e', BYTES256], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'ascii' });
    strictEqual(typeof r.stdout, 'string');
    const s = r.stdout as string;
    strictEqual(s.length, 256);
    // Node's ascii is byte & 0x7f, so 0x80 -> 0, 0x81 -> 1 ... (measured).
    // Decoding through TextDecoder produced U+FFFD (65533) for every byte
    // >= 0x80 instead — silent corruption of half the byte range.
    const codes: number[] = [];
    for (let i = 0x80; i <= 0x8f; i++) codes.push(s.charCodeAt(i));
    deepStrictEqual(codes, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});

Deno.test({ name: "child_process: encoding 'latin1' is byte identity across 0x80-0xff", timeout: 20000 }, () => {
    const r = spawnSync(process.execPath, ['-e', BYTES256], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'latin1' });
    const s = r.stdout as string;
    strictEqual(s.length, 256);
    // latin1 must NOT be cp1252: TextDecoder('latin1') maps 0x93 to U+201C.
    for (let i = 0x80; i <= 0xff; i++) {
        strictEqual(s.charCodeAt(i), i, `latin1 byte 0x${i.toString(16)} decoded to U+${s.charCodeAt(i).toString(16)}`);
    }
});

Deno.test({ name: 'child_process: spawnSync throws ERR_UNKNOWN_ENCODING for an unusable encoding', timeout: 20000 }, () => {
    // Measured on Node v24.18: spawnSync throws, it does not report through
    // result.error. Previously this returned a codeless error with stdout
    // undefined, so the output was simply lost with no usable code to branch on.
    throws(
        () => spawnSync(process.execPath, ['-e', '0'], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'bogus-enc' as BufferEncoding }),
        (err: NodeJS.ErrnoException) => err.code === 'ERR_UNKNOWN_ENCODING',
    );
});

for (const encoding of ['hex', 'base64'] as const) {
    Deno.test({ name: `child_process: spawnSync encoding '${encoding}' returns the encoded string`, timeout: 20000 }, () => {
        const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("O")'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            encoding,
        });
        strictEqual(r.status, 0);
        strictEqual(r.stdout, encoding === 'hex' ? '4f' : 'Tw==');
    });
}

// ── binary fidelity ─────────────────────────────────────────────────────────

Deno.test({ name: 'child_process: all 256 byte values survive a stdout pipe', timeout: 20000 }, async () => {
    const got = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', BYTES256], { stdio: ['ignore', 'pipe', 'ignore'] });
        const chunks: Buffer[] = [];
        child.stdout?.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
        child.on('error', reject);
        child.on('close', () => resolve(Buffer.concat(chunks)));
    });
    strictEqual(got.length, 256);
    for (let i = 0; i < 256; i++) strictEqual(got[i], i, `byte ${i} came back as ${got[i]}`);
});

Deno.test({ name: 'child_process: all 256 byte values survive a stdin pipe', timeout: 20000 }, async () => {
    const script = 'const c=[];process.stdin.on("data",(d)=>c.push(d));'
        + 'process.stdin.on("end",()=>{process.stdout.write(Buffer.concat(c).toString("hex"));});';
    const input = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) input[i] = i;
    const hex = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
        let out = '';
        child.stdout?.on('data', (d) => { out += String(d); });
        child.on('error', reject);
        child.on('close', () => resolve(out));
        child.stdin?.end(input);
    });
    strictEqual(hex, input.toString('hex'));
});

Deno.test({ name: 'child_process: a multi-byte char split across reads is not corrupted', timeout: 20000 }, async () => {
    // Writes the 3 bytes of U+20AC one at a time with gaps, so the parent
    // necessarily reads a partial sequence.
    const script = 'const fs=require("fs");const e=Buffer.from("\\u20ac");'
        + 'fs.writeSync(1,e.subarray(0,1));'
        + 'setTimeout(()=>{fs.writeSync(1,e.subarray(1,2));'
        + 'setTimeout(()=>{fs.writeSync(1,e.subarray(2,3));},60);},60);';
    const joined = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
        child.stdout?.setEncoding('utf8');
        const parts: string[] = [];
        child.stdout?.on('data', (d) => parts.push(String(d)));
        child.on('error', reject);
        child.on('close', () => resolve(parts.join('')));
    });
    strictEqual(joined, '€');
});

// ── maxBuffer ───────────────────────────────────────────────────────────────

for (const [fd, fill, stream] of [[1, 0x61, 'stdout'], [2, 0x62, 'stderr']] as const) {
    Deno.test({ name: `child_process: maxBuffer exceeded on ${stream} reports ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, timeout: 20000 }, async () => {
        const script = `require("fs").writeSync(${fd},Buffer.alloc(100000,${fill}));`;
        const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
            execFile(process.execPath, ['-e', script], { maxBuffer: 100 }, (e) => resolve(e as NodeJS.ErrnoException));
        });
        ok(err, 'expected a maxBuffer error');
        strictEqual(err?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        if (fd === 1) ok(/maxBuffer length exceeded/.test(err?.message ?? ''), err?.message);
    });
}

Deno.test({ name: 'child_process: output exactly at maxBuffer is not an error', timeout: 20000 }, async () => {
    const res = await new Promise<{ err: unknown; len: number }>((resolve) => {
        execFile(process.execPath, ['-e', 'require("fs").writeSync(1,Buffer.alloc(100,0x61));'], { maxBuffer: 100 }, (err, stdout) => {
            resolve({ err, len: (stdout as string).length });
        });
    });
    strictEqual(res.err, null);
    strictEqual(res.len, 100);
});

Deno.test({ name: 'child_process: output well past the pipe buffer arrives whole', timeout: 30000 }, async () => {
    const N = 4 * 1024 * 1024;
    const out = await new Promise<Buffer>((resolve, reject) => {
        execFile(process.execPath, ['-e', `require("fs").writeSync(1,Buffer.alloc(${N},0x61));`], { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
            if (err) { reject(err); return; }
            resolve(stdout as unknown as Buffer);
        });
    });
    ok(Buffer.isBuffer(out));
    strictEqual(out.length, N);
    ok(out.every((b) => b === 0x61), 'payload was altered in transit');
});

// ── stdio shapes ────────────────────────────────────────────────────────────

Deno.test({ name: 'child_process: an unrecognised stdio entry is rejected, not treated as inherit', timeout: 20000 }, () => {
    // Every unknown value used to fall through to 'inherit', so the child was
    // silently wired to the PARENT's console. Node throws ERR_INVALID_ARG_VALUE.
    for (const bad of [true, {}, 'nonsense'] as unknown[]) {
        throws(
            () => spawn(process.execPath, ['-e', '0'], { stdio: [bad, 'pipe', 'pipe'] as never }),
            (err: NodeJS.ErrnoException) => err.code === 'ERR_INVALID_ARG_VALUE',
            `stdio entry ${JSON.stringify(bad)} was accepted`,
        );
    }
    throws(
        () => spawn(process.execPath, ['-e', '0'], { stdio: 'nonsense' as never }),
        (err: NodeJS.ErrnoException) => err.code === 'ERR_INVALID_ARG_VALUE',
    );
    throws(() => spawnSync(process.execPath, ['-e', '0'], { stdio: ['ignore', 'ipc', 'ignore'] }), {
        code: 'ERR_IPC_SYNC_FORK',
    });
});

Deno.test({ name: 'child_process: redirects share caller-owned offsets across sync and async children', timeout: 20000 }, async () => {
    await withTempDir('cp-fd', async (dir) => {
        const inputPath = join(dir, 'input.txt');
        const logPath = join(dir, 'log.txt');
        fs.writeFileSync(inputPath, '0abc');
        const input = fs.openSync(inputPath, 'r');
        const fd = fs.openSync(logPath, 'w');
        try {
            fs.readSync(input, Buffer.alloc(1), 0, 1, null);
            fs.writeSync(fd, '<');
            const args = ['-e', 'const fs = require("node:fs"); fs.writeSync(1, fs.readFileSync(0)); fs.writeSync(2, "!")'];
            const sync = spawnSync(process.execPath, args, { stdio: [input, fd, { fd }] as never });
            strictEqual(sync.status, 0, sync.error?.message);
            deepStrictEqual(sync.output, [null, null, null]);
            strictEqual(fs.readFileSync(logPath, 'utf8'), '<abc!');

            const child = spawn(process.execPath, args, { stdio: [{ fd: input }, { fd }, fd] as never });
            const closed = new Promise<number | null>((resolve, reject) => {
                child.once('error', reject);
                child.once('close', resolve);
            });
            deepStrictEqual(child.stdio, [null, null, null]);
            strictEqual(await closed, 0);
            fs.writeSync(fd, '>');
            strictEqual(fs.readFileSync(logPath, 'utf8'), '<abc!!>');

            const invalid = { stdio: ['ignore', 0x7ffffffe, 'ignore'] as ['ignore', number, 'ignore'] };
            throws(() => spawn(process.execPath, args, invalid), { code: 'EBADF', syscall: 'spawn' });
            const failed = spawnSync(process.execPath, args, invalid);
            strictEqual(failed.status, null);
            strictEqual((failed.error as NodeJS.ErrnoException)?.code, 'EBADF');
        } finally {
            fs.closeSync(fd);
            fs.closeSync(input);
        }
    });
});

Deno.test({ name: 'child_process: stdio [0,1,2] still means inherit the parent fds', timeout: 20000 }, async () => {
    const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: [0, 1, 2] });
        strictEqual(child.stdout, null);
        strictEqual(child.stderr, null);
        child.on('error', reject);
        child.on('close', (c) => resolve(c));
    });
    strictEqual(code, 0);
});

Deno.test({ name: 'child_process: partial stdio arrays and overlapped keep stdout piped', timeout: 20000 }, async () => {
    for (const stdio of [[], ['pipe'], ['pipe', 'pipe'], [null, null, null], [undefined, undefined, undefined], [-1, -1, -1], 'overlapped'] as never[]) {
        const out = await new Promise<string>((resolve, reject) => {
            const child = spawn(process.execPath, ['-e', 'process.stdout.write("O")'], { stdio });
            ok(child.stdout, `stdout missing for stdio ${JSON.stringify(stdio)}`);
            let acc = '';
            child.stdout?.on('data', (d) => { acc += String(d); });
            child.on('error', reject);
            child.on('close', () => resolve(acc));
        });
        strictEqual(out, 'O', `stdio ${JSON.stringify(stdio)}`);
    }
});

Deno.test({ name: 'child_process: extra fds beyond stderr are exposed by fd index and carry data', timeout: 20000 }, async () => {
    const script = 'const fs=require("fs");fs.writeSync(3,"FROM3");fs.writeSync(4,"FROM4");process.stdout.write("done");';
    const res = await new Promise<{ out: string; got3: string; got4: string; len: number }>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore', 'pipe', 'pipe'] });
        let out = '';
        let got3 = '';
        let got4 = '';
        child.stdout?.on('data', (d) => { out += String(d); });
        child.stdio[3]?.on('data', (d: unknown) => { got3 += String(d); });
        child.stdio[4]?.on('data', (d: unknown) => { got4 += String(d); });
        child.on('error', reject);
        child.on('close', () => resolve({ out, got3, got4, len: child.stdio.length }));
    });
    strictEqual(res.len, 5);
    strictEqual(res.out, 'done');
    strictEqual(res.got3, 'FROM3');
    strictEqual(res.got4, 'FROM4');
});

// ── signals / lifetime ──────────────────────────────────────────────────────

Deno.test({ name: 'child_process: unref allows beforeExit to ref and terminate a live child', ignore: isWindows, timeout: 15000 }, () => {
    const result = spawnSync(process.execPath, ['-e', `
        const child = require('node:child_process').spawn('/bin/sleep', ['3'], { stdio: 'ignore' });
        child.once('error', error => { throw error; });
        child.once('close', (code, signal) => console.log('close:' + (signal ?? code)));
        process.once('beforeExit', () => {
            console.log('before:' + child.exitCode);
            child.ref();
            child.kill('SIGTERM');
        });
        child.unref();
    `], { encoding: 'utf8' });
    strictEqual(result.status, 0, String(result.stderr));
    strictEqual(result.stdout, 'before:null\nclose:SIGTERM\n');
});

// Windows supports only SIGQUIT/SIGTERM/SIGKILL/SIGINT in libuv's uv__kill;
// everything else returns UV_ENOSYS. Node hides that by falling back to an
// unconditional terminate, so these all kill the child and report true
// (measured on Node v24.18/Windows). Without the fallback they returned false
// and left the child running — a leaked process on any kill('SIGHUP') path.
for (const signal of ['SIGHUP', 'SIGABRT', 'SIGBREAK', 'SIGWINCH', 1] as const) {
    Deno.test({ name: `child_process: kill(${JSON.stringify(signal)}) terminates the child on Windows`, timeout: 20000 }, async () => {
        if (!isWindows) return;
        const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: ['ignore', 'ignore', 'ignore'] });
        await new Promise((r) => setTimeout(r, 350));
        const ret = child.kill(signal);
        const closed = await new Promise<{ code: number | null; sig: string | null }>((resolve) => {
            const timer = setTimeout(() => resolve({ code: -1, sig: 'TIMEOUT' }), 8000);
            child.on('close', (code, sig) => { clearTimeout(timer); resolve({ code, sig: sig as string | null }); });
        });
        strictEqual(ret, true, `kill(${String(signal)}) returned false`);
        ok(closed.sig !== 'TIMEOUT', `child survived kill(${String(signal)})`);
    });
}

Deno.test({ name: 'child_process: kill() accepts a lowercase signal name like Node', timeout: 20000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise((r) => setTimeout(r, 300));
    // Node uppercases before lookup, so kill('sigterm') works (measured).
    const ret = child.kill('sigterm');
    const settled = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000);
        child.on('close', () => { clearTimeout(timer); resolve(true); });
    });
    strictEqual(ret, true);
    ok(settled, 'child survived kill("sigterm")');
});

Deno.test({ name: 'child_process: accepts Node signal aliases and reports their canonical names', timeout: 20000 }, async () => {
    if (isWindows) return;
    const aliases = Deno.build.os === 'linux'
        ? [['SIGIOT', 'SIGABRT'], ['SIGPOLL', 'SIGIO']] as const
        : [['SIGIOT', 'SIGABRT']] as const;
    for (const [alias, canonical] of aliases) {
        const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: ['ignore', 'ignore', 'ignore'] });
        try {
            if (Deno.build.os === 'darwin') {
                throws(() => child.kill('SIGPOLL'), (error: NodeJS.ErrnoException) => error.code === 'ERR_UNKNOWN_SIGNAL');
                strictEqual(child.killed, false);
            }
            await new Promise((r) => setTimeout(r, 150));
            strictEqual(child.kill(alias), true);
            const result = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
                child.on('close', (code, signal) => resolve({ code, signal: signal as string | null }));
            });
            strictEqual(result.code, null);
            strictEqual(result.signal, canonical);
        } finally {
            child.kill('SIGKILL');
        }
    }
});

Deno.test({ name: 'process: signal listeners accept Node aliases', timeout: 20000 }, async () => {
    if (isWindows) return;
    const signals = Deno.build.os === 'linux' ? [
        ['SIGIOT', 'SIGABRT'],
        ['SIGIO', 'SIGPOLL'],
        ['SIGPOLL', 'SIGIO'],
    ] as const : [
        ['SIGIOT', 'SIGABRT'],
        ['SIGIO', 'SIGIO'],
    ] as const;
    for (const [listenerSignal, sentSignal] of signals) {
        const script = `
            process.once(${JSON.stringify(listenerSignal)}, () => process.exit(42));
            setTimeout(() => process.kill(process.pid, ${JSON.stringify(sentSignal)}), 25);
            setTimeout(() => process.exit(99), 5000);
        `;
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore'] });
        const result = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
            child.on('close', (code, signal) => resolve({ code, signal: signal as string | null }));
        });
        strictEqual(result.code, 42, `listener ${listenerSignal} did not handle ${sentSignal}`);
        strictEqual(result.signal, null);
    }
});

Deno.test({ name: 'child_process: unknown signal names and invalid numbers throw before changing killed', timeout: 20000 }, () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    try {
        for (const signal of ['NOTASIGNAL', -1, 999]) {
            throws(
                () => Reflect.apply(child.kill, child, [signal]),
                (error: NodeJS.ErrnoException) => error.code === 'ERR_UNKNOWN_SIGNAL',
            );
            strictEqual(child.killed, false);
        }
    } finally {
        child.kill('SIGKILL');
    }
});

Deno.test({ name: 'child_process: kill() on an already-exited child returns false and leaves killed false', timeout: 20000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise<void>((resolve) => child.on('close', () => resolve()));
    await new Promise((r) => setTimeout(r, 120));
    // Capture BEFORE any further calls so a later kill cannot rewrite the result.
    const firstRet = child.kill();
    const killedAfterFirst = child.killed;
    const secondRet = child.kill();
    strictEqual(firstRet, false);
    strictEqual(killedAfterFirst, false);
    strictEqual(secondRet, false);
    strictEqual(child.exitCode, 3);
});

Deno.test({ name: 'child_process: kill(0) probes liveness without preventing a later real kill', timeout: 20000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise((r) => setTimeout(r, 350));
    const ret = child.kill(0);
    const killedFlag = child.killed;
    await new Promise((r) => setTimeout(r, 400));
    const stillAlive = child.exitCode === null && child.signalCode === null;
    const realRet = child.kill('SIGTERM');
    const settled = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000);
        child.on('close', () => { clearTimeout(timer); resolve(true); });
    });
    child.kill('SIGKILL');
    strictEqual(ret, true);
    strictEqual(killedFlag, true);
    ok(stillAlive, 'kill(0) terminated the child');
    strictEqual(realRet, true);
    ok(settled, 'a real kill after kill(0) did not terminate the child');
    strictEqual(child.timedOut, false);
});

Deno.test({ name: 'child_process: exitCode/signalCode reflect the exit shape', timeout: 30000 }, async () => {
    const clean = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise<void>((r) => clean.on('close', () => r()));
    strictEqual(clean.exitCode, 0);
    strictEqual(clean.signalCode, null);

    const failed = spawn(process.execPath, ['-e', 'process.exit(42)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise<void>((r) => failed.on('close', () => r()));
    strictEqual(failed.exitCode, 42);
    strictEqual(failed.signalCode, null);

    const signalled = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise((r) => setTimeout(r, 350));
    signalled.kill('SIGTERM');
    await new Promise<void>((r) => signalled.on('close', () => r()));
    // A signalled child has a null exit code and the signal name.
    strictEqual(signalled.exitCode, null);
    strictEqual(signalled.signalCode, 'SIGTERM');
});

Deno.test({ name: 'child_process: timeout still terminates the child after kill(0)', timeout: 30000 }, async () => {
    const started = Date.now();
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 700,
        killSignal: 'SIGKILL',
    });
    try {
        strictEqual(child.timedOut, false);
        strictEqual(child.kill(0), true);
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout did not kill the child')), 12000);
            child.once('error', error => { clearTimeout(timer); reject(error); });
            child.once('close', () => { clearTimeout(timer); resolve(); });
        });
        strictEqual(child.timedOut, true);
        const elapsed = Date.now() - started;
        ok(elapsed < 11000, `timeout took ${elapsed}ms`);
    } finally {
        child.kill('SIGKILL');
    }
});

// ── fork / IPC ──────────────────────────────────────────────────────────────

Deno.test({ name: 'child_process: fork rejects handles without breaking messages', timeout: 20000 }, async () => {
    await withTempDir('cp-ipc', async (dir) => {
        const script = scriptIn(dir, 'echo.js', 'process.on("message",(m)=>process.send({echo:m}));process.send({ready:true});');
        const child = fork(script, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        try {
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('no ready message')), 9000);
                child.once('message', () => { clearTimeout(timer); resolve(); });
            });
            // Handle passing is not implemented. It used to return true while the
            // child's listener received `undefined` for the handle — silent loss.
            // Node's own code for a handle it cannot serialise is
            // ERR_INVALID_HANDLE_TYPE, thrown synchronously (measured).
            throws(
                () => (child as unknown as { send(m: unknown, h: unknown): boolean }).send({ x: 1 }, { notAHandle: true }),
                (err: NodeJS.ErrnoException) => err.code === 'ERR_INVALID_HANDLE_TYPE',
            );
            // A plain message still works.
            const echoed = await new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('no echo')), 9000);
                child.once('message', (m) => { clearTimeout(timer); resolve(m); });
                child.send({ hello: 'world' });
            });
            deepStrictEqual(echoed, { echo: { hello: 'world' } });
        } finally {
            child.kill('SIGKILL');
        }
    });
});

Deno.test({ name: 'child_process: fork without ipc in stdio reports ERR_CHILD_PROCESS_IPC_REQUIRED', timeout: 20000 }, async () => {
    await withTempDir('cp-ipc', async (dir) => {
        const script = scriptIn(dir, 'noop.js', 'process.exit(0);');
        throws(
            () => fork(script, [], { stdio: ['pipe', 'pipe', 'pipe'] }),
            (err: NodeJS.ErrnoException) => err.code === 'ERR_CHILD_PROCESS_IPC_REQUIRED',
        );
    });
});

// ── argument and env quoting ────────────────────────────────────────────────

Deno.test({ name: 'child_process: hostile argument shapes reach the child verbatim', timeout: 60000 }, async () => {
    await withTempDir('cp-args', async (dir) => {
        const script = scriptIn(dir, 'args.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
        // Every one of these was verified byte-identical against Node v24.18 on
        // Windows; the backslash and quote forms are the classic quote_cmd_arg traps.
        const cases: string[][] = [
            ['a b'], ['a"b'], ['"'], ['a"b"c'], ['a\\b'], ['a\\'], ['a\\\\'], ['a\\\\\\'],
            ['a\\"b'], ['a b\\'], ['"a b"'], ['%PATH%'], ['%CNO_NOT_SET%'], ['a^b'], ['a&b'],
            ['a|b'], ['a>b<c'], ['a\nb'], ['a\r\nb'], ['a\tb'], [''], ['', 'z'], ['   '],
            ['café 日本 €'], ['a=b'], ['a;b'], ['*.txt'], ['--flag=va lue'],
            ["a'b"], ['a{b}c'], ['x'.repeat(256)], ['a"b\\c d\\\\"e%PATH%f'],
        ];
        for (const args of cases) {
            const r = spawnSync(process.execPath, [script, ...args], {
                stdio: ['ignore', 'pipe', 'pipe'],
                encoding: 'utf8',
            });
            strictEqual(r.status, 0, `status for ${JSON.stringify(args)}: ${r.stderr}`);
            deepStrictEqual(JSON.parse(r.stdout as string), args, `argv mismatch for ${JSON.stringify(args)}`);
        }
    });
});

Deno.test({ name: 'child_process: env keys differing only in case are deduplicated on Windows', timeout: 20000 }, async () => {
    if (!isWindows) return;
    const script = 'const f=Object.keys(process.env).filter((k)=>k.toUpperCase().startsWith("CNOCASE"));'
        + 'const o={};for(const k of f)o[k]=process.env[k];process.stdout.write(JSON.stringify(o));';
    // Windows env lookup is case-insensitive, so a block holding both CNOCASE
    // and cnocase is malformed. Node sorts the keys and keeps the first of each
    // case-insensitive group, so the result is CNOCASE=upper whatever the
    // insertion order (measured). Passing all three through left the child
    // seeing three keys with an insertion-order-dependent value.
    for (const env of [
        { CNOCASE: 'upper', cnocase: 'lower', CnoCase: 'mixed' },
        { CnoCase: 'mixed', cnocase: 'lower', CNOCASE: 'upper' },
    ]) {
        const r = spawnSync(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env });
        strictEqual(r.status, 0);
        deepStrictEqual(JSON.parse(r.stdout as string), { CNOCASE: 'upper' }, `for env ${JSON.stringify(env)}`);
    }
});

Deno.test({ name: 'child_process: spawnSync with an explicit env still gives the child Windows required variables', timeout: 20000 }, async () => {
    if (!isWindows) return;
    const script = `const k=${JSON.stringify(WINDOWS_REQUIRED_ENV_VARS)};const o={};`
        + 'for(const n of k)o[n]=Object.keys(process.env).some((e)=>e.toUpperCase()===n);'
        + 'process.stdout.write(JSON.stringify(o));';
    // libuv merges these from the parent on every spawn with an explicit env
    // (win/process.c required_vars). uv_spawn does it for the async path, but
    // the sync native entry point bypasses uv_spawn, so the child used to get
    // no PATH at all and a bare command name stopped resolving.
    for (const env of [{}, { OTHER: '1' }]) {
        const r = spawnSync(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env });
        strictEqual(r.status, 0, `status ${r.status} err=${r.error?.message ?? ''}`);
        const got = JSON.parse(r.stdout as string) as Record<string, boolean>;
        assertWindowsRequiredEnvPresent(got);
    }
});

Deno.test({ name: 'child_process: async spawn with an explicit env still gets Windows required variables', timeout: 20000, ignore: !isWindows }, async () => {
    const script = `const k=${JSON.stringify(WINDOWS_REQUIRED_ENV_VARS)};const o={};`
        + 'for(const n of k)o[n]=Object.keys(process.env).some((e)=>e.toUpperCase()===n);'
        + 'process.stdout.write(JSON.stringify(o));';
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], env: {} });
        const stdout: string[] = [];
        const stderr: string[] = [];
        child.stdout?.on('data', data => stdout.push(String(data)));
        child.stderr?.on('data', data => stderr.push(String(data)));
        child.once('error', reject);
        child.once('close', code => resolve({ code, stdout: stdout.join(''), stderr: stderr.join('') }));
    });
    strictEqual(result.code, 0, result.stderr);
    const got = JSON.parse(result.stdout) as Record<string, boolean>;
    assertWindowsRequiredEnvPresent(got);
});

Deno.test({ name: 'child_process: env null becomes the string "null" and undefined is dropped', timeout: 20000 }, async () => {
    const script = 'process.stdout.write(`${"A" in process.env}:${"B" in process.env}:${process.env.B}:${process.env.C}`);';
    // Measured on Node v24.18: A (undefined) is absent, B (null) is PRESENT as
    // the literal "null", C passes through.
    const r = spawnSync(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        env: { A: undefined, B: null, C: 'ok' } as never,
    });
    const error = r.error as NodeJS.ErrnoException | undefined;
    strictEqual(r.status, 0,
        `status=${r.status} signal=${r.signal ?? 'none'} error=${error?.code ?? 'none'}: ${error?.message ?? ''}; stdout=${String(r.stdout)}; stderr=${String(r.stderr)}`);
    strictEqual(r.stdout, 'false:true:null:ok');
});

Deno.test({ name: 'child_process: argv0 is honoured by both spawn paths', timeout: 20000 }, async () => {
    // The native async spawn reads "argv0" but the option was never forwarded,
    // so the child always reported the real exePath.
    const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', 'process.stdout.write(String(process.argv0));'], { stdio: ['ignore', 'pipe', 'ignore'], argv0: 'MYARGV0' });
        let acc = '';
        child.stdout?.on('data', (d) => { acc += String(d); });
        child.on('error', reject);
        child.on('close', () => resolve(acc));
    });
    strictEqual(out, 'MYARGV0');
    const sync = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.argv0))'], {
        argv0: 'MYARGV0', encoding: 'utf8',
    });
    strictEqual(sync.status, 0, sync.error?.message);
    strictEqual(sync.stdout, 'MYARGV0');
});
