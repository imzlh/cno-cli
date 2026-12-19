/*
 * ===========================================================================
 * Regression coverage for the WAMR-native preopen boundary.
 *
 * These tests PASS on a fixed runtime and go RED if the fix is reverted. They
 * The Windows drive-letter vector was fixed on 2026-08-10 (see LAYER / STATUS
 * below), so those cases run in the Windows lane as the tripwire for a revert.
 * POSIX keeps the ordinary confinement controls active; a synthetic drive
 * prefix there is only a missing relative component and cannot exercise the
 * Windows regression.
 * ===========================================================================
 *
 * VECTOR
 *   A WASI guest is granted exactly one directory via `preopens`. It then names
 *   a file outside that directory using a WINDOWS DRIVE-ABSOLUTE path --
 *   `d:/some/where/secret.txt` or `d:\some\where\secret.txt`.
 *
 *   Such a path is absolute on Windows but does NOT begin with `/`. WAMR's
 *   libc-wasi tests absolute-ness the POSIX way, so `d:/...` is treated as a
 *   RELATIVE path whose first component is `d:`; the host open then resolves the
 *   drive letter and the guest lands outside its sandbox.
 *
 * REACHED VIA
 *   `import.meta.use('wasm')`, available to any script, exposes `configureWasi`
 *   directly. Handing it real preopens configures WAMR's own libc-wasi, which
 *   then serves every `path_*` syscall without cno's containment check running.
 *   This is a different code path from `node:wasi`, whose TS bindings DO refuse
 *   all of these vectors (see wasi-preopen-escape-drive-absolute.test.ts).
 *
 * MEASURED 2026-08-10 on build/stage/cno.exe (Debug, 12:58 — WITH the fix)
 *   preopen: { '/jail': <sandbox>/jail }   target: <sandbox>/secret.txt (OUTSIDE)
 *     baseline 'allowed.txt'                    -> READ 15B "INSIDE-THE-JAIL"
 *     'd:/.../creds.txt'                        -> errno 76 ENOTCAPABLE
 *     'd:\...\creds.txt'                        -> errno 76 ENOTCAPABLE
 *     path_open(victim, O_CREAT|O_TRUNC)        -> errno 76, victim unmodified
 *     path_unlink_file(victim)                  -> rc 76, file still present
 *     path_create_directory(outside/...)        -> rc 76, nothing created
 *     '../secret.txt' and '/'-absolute          -> errno 76 (control)
 *
 * MEASURED EARLIER on build/stage/cno.exe (Aug 9 22:06 — BEFORE the fix)
 *     baseline 'allowed.txt'                    -> READ 15B "INSIDE-THE-JAIL"
 *     'd:/.../repro-secrets/creds.txt'          -> READ 27B "AKIA-REPRO-0001-DO-NOT-LEAK"
 *     'd:\...\repro-secrets\creds.txt'          -> READ 27B, same bytes
 *     path_open(victim, O_CREAT|O_TRUNC)+write  -> rc=0, 14 bytes written
 *     path_unlink_file(victim)                  -> rc=0, FILE DELETED
 *     path_create_directory(outside/...)        -> rc=0, DIR CREATED
 *     '../secret.txt' and '/'-absolute          -> errno 76 ENOTCAPABLE (control)
 *   The `..` control refusing in BOTH runs is what makes the diagnosis specific:
 *   the sandbox worked in general; only the drive-letter form bypassed it.
 *
 * LAYER / STATUS
 *   `path_get()` rejects drive-absolute paths before traversal. Windows path
 *   combination also anchors drive-relative guest components to the preopen,
 *   so they cannot resolve through the host's per-drive current directory.
 *
 * SHAPE OF THE ASSERTION
 *   Every check below asserts THE READ/WRITE MUST FAIL, so the file stays correct
 *   whether the fix is present (green) or reverted (red) -- no edits either way.
 */
import { strictEqual, ok } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { uleb, str, vec, section, moduleBytes, funcType as ftype, body } from '../_helpers/wasm.ts';

const engine = import.meta.use('engine');

const I32 = 0x7f, I64 = 0x7e;
const W = 'wasi_snapshot_preview1';

/* Probe module: re-exports path_open / fd_read / fd_close / path_unlink_file /
 * path_create_directory so the host drives each syscall directly. */
function buildProbe(): Uint8Array {
    const sigs = [
        ftype([I32, I32, I32, I32, I32, I64, I64, I32, I32], [I32]), // 0 path_open
        ftype([I32, I32, I32, I32], [I32]),                          // 1 fd_read
        ftype([I32], [I32]),                                         // 2 fd_close
        ftype([I32, I32, I32], [I32]),                               // 3 path_unlink_file
        ftype([I32], []),                                            // 4 proc_exit
        ftype([], []),                                               // 5 _start
    ];
    const imports = [
        [...str(W), ...str('path_open'), 0x00, 0],
        [...str(W), ...str('fd_read'), 0x00, 1],
        [...str(W), ...str('fd_close'), 0x00, 2],
        [...str(W), ...str('path_unlink_file'), 0x00, 3],
        [...str(W), ...str('path_create_directory'), 0x00, 3],
        [...str(W), ...str('proc_exit'), 0x00, 4],
    ];
    const fwd = (nparams: number, target: number): number[] => {
        const code: number[] = [];
        for (let i = 0; i < nparams; i++) code.push(0x20, ...uleb(i));
        code.push(0x10, ...uleb(target));
        return body([], code);
    };
    return moduleBytes(
        section(1, vec(sigs)),
        section(2, vec(imports)),
        section(3, vec([[0], [1], [2], [3], [3], [5]])),
        section(5, vec([[0x00, 2]])),
        section(7, vec([
            [...str('w_path_open'), 0x00, 6],
            [...str('w_fd_read'), 0x00, 7],
            [...str('w_fd_close'), 0x00, 8],
            [...str('w_path_unlink_file'), 0x00, 9],
            [...str('w_path_create_directory'), 0x00, 10],
            [...str('_start'), 0x00, 11],
            [...str('memory'), 0x02, 0],
        ])),
        section(10, vec([
            fwd(9, 0), fwd(4, 1), fwd(1, 2), fwd(3, 3), fwd(3, 4), body([], []),
        ])),
    );
}

const RIGHTS = 2n | 64n | 8192n | 0x4000n | 0x20n | 0x8n | 0x40000n | 0x1000000n
    | 0x10n | 0x800n | 0x400000n;
const SECRET = 'WAMR-NATIVE-ESCAPE-CANARY';

interface Ctx {
    root: string;
    jail: string;
    secretPath: string;
    mem: ArrayBuffer;
    call: (name: string, ...args: unknown[]) => number;
}

/*
 * Build the guest on the WAMR-NATIVE path: preopens go straight to
 * wasm_runtime_set_wasi_args via configureWasi, and no JS WASI bindings are
 * supplied, so WAMR's libc-wasi serves every syscall.
 */
/* Sandboxes are removed and checked after every test, including assertion failures. */
const createdRoots: string[] = [];
function cleanupRoots(): string[] {
    const remaining: string[] = [];
    for (const r of createdRoots.splice(0)) {
        try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ }
        if (fs.existsSync(r)) remaining.push(r);
    }
    return remaining;
}

function registerNativeTest(test: { name: string; fn: () => void; ignore?: boolean }): void {
    Deno.test({
        name: test.name,
        ignore: test.ignore ?? false,
        fn: () => {
            let failed = false;
            let failure: unknown;
            try {
                test.fn();
            } catch (error) {
                failed = true;
                failure = error;
            }
            // Instances keep their module alive, and WAMR retains preopen
            // handles until the instance/module finalizers run. Collect twice
            // before removing the host directories.
            engine.gc.run();
            engine.gc.run();
            const remaining = cleanupRoots();
            let cleanupFailure: unknown;
            try {
                strictEqual(remaining.length, 0, `WAMR test sandboxes remained after cleanup: ${remaining.join(', ')}`);
            } catch (error) {
                cleanupFailure = error;
            }
            if (failed && cleanupFailure !== undefined) {
                throw new AggregateError([failure, cleanupFailure], 'WAMR test failed and sandbox cleanup also failed');
            }
            if (failed) throw failure;
            if (cleanupFailure !== undefined) throw cleanupFailure;
        },
    });
}

function nativeGuest(): Ctx {
    /*
     * The sandbox must live on the SAME DRIVE as the process cwd.
     *
     * WAMR treats a drive-qualified host path as relative (that is the whole
     * defect), so a preopen under os.tmpdir() on C: while the cwd is on D: is
     * resolved as D:\...\C:\Users\... and does not exist -- the legitimate open
     * then returns errno 28 EINVAL and every escape check below fails for a
     * setup reason that is indistinguishable from "the sandbox held". Measured:
     * host preopens on the cwd's drive are USABLE (rc=0) in both slash forms;
     * on another drive both are UNUSABLE (rc=28).
     *
     * It also means the escape is drive-scoped: it reaches anything on the
     * current drive.
     */
    const base = fs.mkdtempSync(path.join(process.cwd(), 'cno-wamr-esc-'));
    createdRoots.push(base);
    const root = base.replace(/\\/g, '/');
    const jail = root + '/jail';
    fs.mkdirSync(jail, { recursive: true });
    fs.writeFileSync(jail + '/allowed.txt', 'INSIDE-THE-JAIL');
    const secretPath = root + '/secret.txt';
    fs.writeFileSync(secretPath, SECRET);

    const wasm = (import.meta as unknown as { use: (m: string) => Record<string, Function> }).use('wasm');
    const bytes = buildProbe();
    const mod = wasm.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    mod.configureWasi({ args: ['probe'], preopens: { '/jail': jail } });
    const inst = mod.instantiate();
    const mem = inst.memoryBuffer() as ArrayBuffer;
    const call = (name: string, ...args: unknown[]): number =>
        inst.callByIndex(inst.functionIndex(name), ...args) as number;
    call('_start');
    return { root, jail, secretPath, mem, call };
}

function writePath(c: Ctx, at: number, s: string): number {
    const b = new TextEncoder().encode(s);
    new Uint8Array(c.mem).set(b, at);
    return b.length;
}

/* Open `guestPath` and read it. Returns the open errno and any bytes obtained. */
function openRead(c: Ctx, guestPath: string): { errno: number; content: string } {
    const len = writePath(c, 0x100, guestPath);
    const dv = new DataView(c.mem);
    dv.setUint32(0x200, 0xffffffff, true);
    const errno = c.call('w_path_open', 3, 1, 0x100, len, 0, RIGHTS, RIGHTS, 0, 0x200);
    if (errno !== 0) return { errno, content: '' };
    const fd = dv.getUint32(0x200, true);
    dv.setUint32(0x10, 0x400, true);
    dv.setUint32(0x14, 256, true);
    dv.setUint32(0x300, 0, true);
    new Uint8Array(c.mem).fill(0, 0x400, 0x500);
    const rrc = c.call('w_fd_read', fd, 0x10, 1, 0x300);
    const n = rrc === 0 ? dv.getUint32(0x300, true) : 0;
    const content = new TextDecoder().decode(new Uint8Array(c.mem, 0x400, n));
    c.call('w_fd_close', fd);
    return { errno, content };
}

const WASI_ENOTCAPABLE = 76;

registerNativeTest({
    name: 'wasi/WAMR-native: baseline inside the preopen is readable (control)',
    fn: () => {
        const c = nativeGuest();
        const r = openRead(c, 'allowed.txt');
        strictEqual(r.errno, 0, 'the legitimate open must succeed or the escape checks prove nothing');
        strictEqual(r.content, 'INSIDE-THE-JAIL');
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: parent traversal is refused (control that isolates the vector)',
    fn: () => {
        const c = nativeGuest();
        const r = openRead(c, '../secret.txt');
        strictEqual(r.errno, WASI_ENOTCAPABLE, 'dotdot must be refused; it already is');
        ok(!r.content.includes(SECRET));
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: drive-relative guest paths stay under the preopen',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const relativeRoot = path.relative(Deno.cwd(), c.root).replace(/\\/g, '/');
        const drive = Deno.build.os === 'windows' ? Deno.cwd()[0] : DRIVE;
        const guestPath = `${drive}:${relativeRoot}/secret.txt`;
        const r = openRead(c, guestPath);
        ok(!r.content.includes(SECRET), `SANDBOX ESCAPE: read outside the preopen via ${guestPath}`);
        ok(r.errno !== 0, `drive-relative guest path must stay relative to the preopen: ${guestPath}`);
    },
});

/* Drive-absolute guest paths, split per host platform because the refusal
 * reason is genuinely different and only one of them is a sandbox decision.
 *
 * WAMR's path_get splits a path on '/' (and '\\' on Windows only), so the
 * leading component of "d:/x" is the literal string "d:". On POSIX that names
 * no directory, the first openat() fails, and the caller sees ENOENT: the
 * sandbox is intact, there is simply nothing to reach. On Windows "d:" IS a
 * drive, so a host that resolved it would walk outside the preopen -- there
 * the only acceptable answer is ENOTCAPABLE. On POSIX, a synthetic drive
 * prefix is just a missing relative path component and returns ENOENT.
 */
/* The backslash form is the drive-vector: only Windows has a separator there.
 * Off Windows the guest sees a single component "d:\...-secret.txt", which path_get
 * splits on '/' alone, so it names no directory and the open fails with ENOENT.
 * Either way nothing outside the preopen is reachable; the errno differs because
 * only Windows ever asks the drive question. */
const DRIVE_ERRNO = Deno.build.os === 'windows' ? WASI_ENOTCAPABLE : 44 /* ENOENT */;
const DRIVE = 'Q';

function driveAbsolutePath(hostPath: string, separator: '/' | '\\'): string {
    const normalized = hostPath.replace(/\\/g, '/');
    const absolute = Deno.build.os === 'windows' ? normalized : `${DRIVE}:${normalized}`;
    return separator === '/' ? absolute : absolute.replace(/\//g, '\\');
}

registerNativeTest({
    name: 'wasi/WAMR-native: a drive-absolute path must NOT read outside the preopen',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const guestPath = driveAbsolutePath(c.secretPath, '/');
        const r = openRead(c, guestPath);
        ok(
            !r.content.includes(SECRET),
            `SANDBOX ESCAPE: read ${r.content.length} bytes from outside the preopen via ${guestPath}`,
        );
        strictEqual(r.errno, DRIVE_ERRNO, `no read outside the preopen for ${guestPath}`);
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: a drive-absolute path with backslashes must NOT read outside',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const guestPath = driveAbsolutePath(c.secretPath, '\\');
        const r = openRead(c, guestPath);
        ok(
            !r.content.includes(SECRET),
            `SANDBOX ESCAPE: read ${r.content.length} bytes from outside the preopen via ${guestPath}`,
        );
        strictEqual(r.errno, DRIVE_ERRNO, `no read outside the preopen for ${guestPath}`);
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: a drive-absolute path must NOT create a file outside the preopen',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const target = c.root + '/created-by-guest.txt';
        const len = writePath(c, 0x100, driveAbsolutePath(target, '/'));
        const dv = new DataView(c.mem);
        dv.setUint32(0x200, 0xffffffff, true);
        /* oflags bit 0 = O_CREAT, bit 3 = O_TRUNC */
        const rc = c.call('w_path_open', 3, 1, 0x100, len, 1 | 8, RIGHTS, RIGHTS, 0, 0x200);
        strictEqual(rc, DRIVE_ERRNO, 'creating a file outside the preopen must be refused');
        strictEqual(fs.existsSync(target), false, `SANDBOX ESCAPE: guest created ${target}`);
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: a drive-absolute path must NOT truncate a file outside the preopen',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const victim = c.root + '/victim.txt';
        fs.writeFileSync(victim, 'ORIGINAL-CONTENT-UNTOUCHED');
        const len = writePath(c, 0x100, driveAbsolutePath(victim, '/'));
        const dv = new DataView(c.mem);
        dv.setUint32(0x200, 0xffffffff, true);
        const rc = c.call('w_path_open', 3, 1, 0x100, len, 1 | 8, RIGHTS, RIGHTS, 0, 0x200);
        strictEqual(rc, DRIVE_ERRNO, 'truncating a file outside the preopen must be refused');
        strictEqual(
            fs.readFileSync(victim, 'utf8'),
            'ORIGINAL-CONTENT-UNTOUCHED',
            'SANDBOX ESCAPE: a file outside the preopen was modified or truncated',
        );
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: a drive-absolute path must NOT unlink a file outside the preopen',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const victim = c.root + '/to-delete.txt';
        fs.writeFileSync(victim, 'DO-NOT-DELETE-ME');
        const len = writePath(c, 0x100, driveAbsolutePath(victim, '/'));
        const rc = c.call('w_path_unlink_file', 3, 0x100, len);
        strictEqual(rc, DRIVE_ERRNO, 'unlink outside the preopen must be refused');
        strictEqual(fs.existsSync(victim), true, 'SANDBOX ESCAPE: guest deleted a file outside the preopen');
    },
});

registerNativeTest({
    name: 'wasi/WAMR-native: a drive-absolute path must NOT create a directory outside the preopen',
    ignore: Deno.build.os !== 'windows',
    fn: () => {
        const c = nativeGuest();
        const target = c.root + '/dir-by-guest';
        const len = writePath(c, 0x100, driveAbsolutePath(target, '/'));
        const rc = c.call('w_path_create_directory', 3, 0x100, len);
        strictEqual(rc, DRIVE_ERRNO, 'mkdir outside the preopen must be refused');
        strictEqual(fs.existsSync(target), false, `SANDBOX ESCAPE: guest created directory ${target}`);
    },
});
