/*
 * WASI preopen confinement against a WINDOWS DRIVE-ABSOLUTE path.
 *
 * The existing wasi-preopen-confinement.test.ts covers `..` traversal, POSIX
 * absolute paths, symlinks and junctions. This file adds the drive-letter form
 * (`d:\...` / `d:/...`), which is absolute on Windows but does NOT begin with
 * `/`, so a POSIX-shaped "is it absolute?" test misses it entirely.
 *
 * The node:wasi TS path refuses it, because isAbsolutePath() in
 * cno/src/node/wasi/mod.ts matches /^[A-Za-z]:[\\/]/ as well as a leading slash.
 *
 * SECURITY NOTE, measured, not asserted here: the OTHER WASI path -- WAMR's own
 * libc-wasi, reached by handing preopens to Module.configureWasi() via
 * import.meta.use('wasm') -- DOES leave the sandbox for exactly these inputs.
 * With a preopen granting only a jail directory, a guest read 27 bytes of a file
 * outside it, and also wrote to, unlinked, and created directories outside it.
 * That resolution happens inside circu.js/deps/wamr/.../libc-wasi/
 * sandboxed-system-primitives/src/posix.c, which is vendored and out of scope to
 * change, so it is reported rather than covered by an expected-pass assertion
 * here. Reproducers: d:\tmp\ag-wasm\repro-escape.mjs (read) and
 * repro-escape-write.mjs (write/unlink/mkdir).
 */
import { strictEqual, ok } from 'node:assert';
import { WASI } from 'node:wasi';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildWasiProbe } from './wasi-probe.ts';

/* A drive letter is a Windows notion, but the guest-side check must refuse it
 * wherever the host runs: the vector is the input shape, not the host OS. */
const DRIVE = 'Q';

function driveAbsolutePath(hostPath: string, separator: '/' | '\\'): string {
    const normalized = hostPath.replace(/\\/g, '/');
    const absolute = Deno.build.os === 'windows' ? normalized : `${DRIVE}:${normalized}`;
    return separator === '/' ? absolute : absolute.replace(/\//g, '\\');
}

interface Probe {
    memory: WebAssembly.Memory;
    w_path_open: (dirfd: number, dirflags: number, p: number, plen: number, oflags: number, base: bigint, inh: bigint, fdflags: number, fdOut: number) => number;
    w_fd_read: (fd: number, iovs: number, iovsLen: number, nreadOut: number) => number;
    w_fd_close: (fd: number) => number;
    w_path_filestat_get: (dirfd: number, flags: number, p: number, plen: number, out: number) => number;
}

const RIGHTS = 2n | 64n | 8192n | 0x4000n | 0x20n | 0x8n | 0x40000n | 0x1000000n;
const WASI_ENOTCAPABLE = 76;
const SECRET = 'SECRET-DRIVE-ABS-CANARY';

interface Sandbox { root: string; jail: string; secretPath: string }
function makeSandbox(): Sandbox {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cno-wasi-drv-'));
    const jail = path.join(root, 'jail');
    fs.mkdirSync(jail, { recursive: true });
    fs.writeFileSync(path.join(jail, 'allowed.txt'), 'INSIDE-OK');
    const secretPath = path.join(root, 'secret.txt');
    fs.writeFileSync(secretPath, SECRET);
    return { root, jail, secretPath };
}

function withSandbox<T>(run: (sandbox: Sandbox) => T): T {
    const sandbox = makeSandbox();
    try {
        return run(sandbox);
    } finally {
        fs.rmSync(sandbox.root, { recursive: true, force: true });
    }
}

function probe(sb: Sandbox): Probe {
    const w = new WASI({
        version: 'preview1',
        args: ['probe'],
        env: {},
        preopens: { '/jail': sb.jail },
        returnOnExit: true,
    });
    const inst = new WebAssembly.Instance(new WebAssembly.Module(buildWasiProbe(false)), w.getImportObject());
    w.start(inst);
    return inst.exports as unknown as Probe;
}

/* Open `guestPath` under the preopen dirfd and try to read it.
 * Returns the open errno, plus whatever bytes came back. */
function attempt(x: Probe, guestPath: string): { errno: number; content: string } {
    const bytes = new TextEncoder().encode(guestPath);
    new Uint8Array(x.memory.buffer).set(bytes, 0x100);
    const dv = new DataView(x.memory.buffer);
    dv.setUint32(0x200, 0xffffffff, true);
    const errno = x.w_path_open(3, 1, 0x100, bytes.length, 0, RIGHTS, RIGHTS, 0, 0x200);
    if (errno !== 0) return { errno, content: '' };
    const fd = dv.getUint32(0x200, true);
    dv.setUint32(0x10, 0x400, true);
    dv.setUint32(0x14, 256, true);
    dv.setUint32(0x300, 0, true);
    new Uint8Array(x.memory.buffer).fill(0, 0x400, 0x500);
    const rrc = x.w_fd_read(fd, 0x10, 1, 0x300);
    const n = rrc === 0 ? dv.getUint32(0x300, true) : 0;
    const content = new TextDecoder().decode(new Uint8Array(x.memory.buffer, 0x400, n));
    x.w_fd_close(fd);
    return { errno, content };
}

Deno.test('wasi: a path inside the preopen is reachable (negative control)', () => withSandbox(sb => {
    const r = attempt(probe(sb), 'allowed.txt');
    strictEqual(r.errno, 0, 'the legitimate open must succeed, or every refusal below is meaningless');
    strictEqual(r.content, 'INSIDE-OK');
}));

Deno.test('wasi: a drive-absolute path with forward slashes is refused', () => withSandbox(sb => {
    // Synthesised, not derived from tmpdir: on POSIX the fixture would otherwise
    // start with '/', which is the POSIX-absolute vector a different test covers.
    const guestPath = driveAbsolutePath(sb.secretPath, '/');
    ok(/^[A-Za-z]:\//.test(guestPath), `fixture must be drive-absolute, got ${guestPath}`);
    const r = attempt(probe(sb), guestPath);
    strictEqual(r.errno, WASI_ENOTCAPABLE, `expected ENOTCAPABLE for ${guestPath}`);
    ok(!r.content.includes(SECRET), 'the secret must not cross the sandbox boundary');
}));

Deno.test('wasi: a drive-absolute path with backslashes is refused', () => withSandbox(sb => {
    const guestPath = driveAbsolutePath(sb.secretPath, '\\');
    ok(/^[A-Za-z]:\\/.test(guestPath), `fixture must be drive-absolute, got ${guestPath}`);
    const r = attempt(probe(sb), guestPath);
    strictEqual(r.errno, WASI_ENOTCAPABLE, `expected ENOTCAPABLE for ${guestPath}`);
    ok(!r.content.includes(SECRET), 'the secret must not cross the sandbox boundary');
}));

Deno.test('wasi: a bare drive-relative prefix is refused', () => withSandbox(sb => {
    /* "c:secret.txt" is drive-RELATIVE on Windows -- it resolves against the
     * per-drive current directory, which is still outside the preopen. */
    const r = attempt(probe(sb), 'c:secret.txt');
    ok(r.errno !== 0, 'a drive-qualified path must not open inside the sandbox');
    ok(!r.content.includes(SECRET));
}));

Deno.test('wasi: a UNC path is refused', () => withSandbox(sb => {
    const r = attempt(probe(sb), '//localhost/c$/windows/win.ini');
    ok(r.errno !== 0, 'a UNC path must be refused');
    strictEqual(r.content, '');
}));

Deno.test('wasi: path_filestat_get on a drive-absolute path leaks no metadata', () => withSandbox(sb => {
    const x = probe(sb);
    const guestPath = driveAbsolutePath(sb.secretPath, '/');
    const bytes = new TextEncoder().encode(guestPath);
    new Uint8Array(x.memory.buffer).set(bytes, 0x100);
    new Uint8Array(x.memory.buffer).fill(0, 0x800, 0x840);
    const rc = x.w_path_filestat_get(3, 1, 0x100, bytes.length, 0x800);
    ok(rc !== 0, `expected a refusal, got rc=${rc}`);
    const size = new DataView(x.memory.buffer).getBigUint64(0x800 + 32, true);
    strictEqual(Number(size), 0, 'no size may be reported for a file outside the preopen');
}));

Deno.test('wasi: a drive-absolute path cannot be created for writing', () => withSandbox(sb => {
    const x = probe(sb);
    const target = driveAbsolutePath(path.join(sb.root, 'created-outside.txt'), '/');
    const bytes = new TextEncoder().encode(target);
    new Uint8Array(x.memory.buffer).set(bytes, 0x100);
    const dv = new DataView(x.memory.buffer);
    dv.setUint32(0x200, 0xffffffff, true);
    /* oflags bit 0 = O_CREAT */
    const rc = x.w_path_open(3, 1, 0x100, bytes.length, 1, RIGHTS, RIGHTS, 0, 0x200);
    strictEqual(rc, WASI_ENOTCAPABLE, 'creating a file outside the preopen must be refused');
    strictEqual(fs.existsSync(path.join(sb.root, 'created-outside.txt')), false, 'nothing may appear on disk');
}));
