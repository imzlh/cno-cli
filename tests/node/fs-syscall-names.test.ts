/**
 * Pins `err.syscall` on fs errors to the **libuv operation name**, which is what
 * real Node reports — not the JS function you called.
 *
 * This existed as a measured defect: cno reported the JS API name, so
 * `readFileSync(missing)` said `syscall: 'readFileSync'` where Node says
 * `'open'`, and `readdirSync` said `'readdirSync'` where Node says `'scandir'`.
 * Real packages branch on this field — `graceful-fs`, `rimraf`, `fs-extra` and
 * `chokidar` all test `err.syscall === 'open'` / `=== 'scandir'` — so every one
 * of those checks silently took the wrong branch.
 *
 * The cases below are deliberately weighted toward the names that are NOT
 * derivable from the JS name, because those are the ones a well-meaning
 * "simplification" to `name.replace(/Sync$/, '')` would break:
 *
 *     readdir  -> scandir     realpath -> lstat (sync/cb only!)
 *     copyFile -> copyfile    utimes   -> utime  (singular)
 *     rm, cp   -> lstat       truncate -> open
 *
 * Every expectation was measured against real Node v24.18.0 on Windows 11 by
 * triggering the failure and reading `err.syscall`, not recalled. Where Node is
 * internally inconsistent (`realpathSync` says 'lstat' but `realpathSync.native`
 * and `fs.promises.realpath` say 'realpath'; module-level `futimes` says 'futime'
 * but `FileHandle.utimes` says 'futimes') the measured value is pinned as-is
 * rather than normalised — matching Node is the whole point.
 *
 * See `cno/src/node/fs/syscall-names.ts` for the table these assert against.
 */
import { rejects, throws } from 'node:assert';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';

/** Promisify a callback-style fs function so the same assertion shape applies. */
function cb(fn: (...a: never[]) => void, ...args: unknown[]): () => Promise<unknown> {
    return () => new Promise((resolve, reject) => {
        (fn as unknown as (...a: unknown[]) => void)(
            ...args,
            (err: unknown, v: unknown) => (err ? reject(err) : resolve(v)),
        );
    });
}

/**
 * The four names no one would guess. `scandir` and `copyfile` are libuv spellings
 * with no camel hump; `lstat` is the *probe step* rather than the operation; and
 * `utime` is singular where the JS API is plural.
 */
Deno.test('fs syscall: libuv names that the JS API name does not imply', async () => {
    await withTempDir('fs-syscall-uv', async (root) => {
        const missing = join(root, 'missing');
        const file = join(root, 'f.txt');
        fs.writeFileSync(file, 'hi');

        // readdir -> scandir, for a missing dir AND for a plain file (ENOTDIR).
        throws(() => fs.readdirSync(missing), { syscall: 'scandir' });
        throws(() => fs.readdirSync(file), { syscall: 'scandir' });
        await rejects(async () => cb(fs.readdir, missing)(), { syscall: 'scandir' });
        await rejects(async () => fsp.readdir(missing), { syscall: 'scandir' });

        // copyFile -> copyfile (lowercase f), on both the source and dest legs.
        throws(() => fs.copyFileSync(missing, join(root, 'c')), { syscall: 'copyfile' });
        await rejects(async () => cb(fs.copyFile, missing, join(root, 'c2'))(), { syscall: 'copyfile' });
        await rejects(async () => fsp.copyFile(missing, join(root, 'c3')), { syscall: 'copyfile' });

        // rm/cp lstat their target first, so a missing path fails in the probe.
        throws(() => fs.rmSync(missing), { syscall: 'lstat' });
        throws(() => fs.cpSync(missing, join(root, 'x')), { syscall: 'lstat' });
        await rejects(async () => fsp.rm(missing), { syscall: 'lstat' });

        // utimes -> utime. Singular, and not a typo: libuv is uv_fs_utime.
        throws(() => fs.utimesSync(missing, 0, 0), { syscall: 'utime' });
        await rejects(async () => fsp.utimes(missing, 0, 0), { syscall: 'utime' });
        throws(() => fs.lutimesSync(missing, 0, 0), { syscall: 'lutime' });
    });
});

/**
 * `realpath` is Node's own inconsistency and the reason the table cannot be keyed
 * on the API name alone: the plain sync/callback forms resolve by walking with
 * lstat and report that, while `.native` and the promise form call uv_fs_realpath.
 */
Deno.test('fs syscall: realpath reports lstat, but .native and promises report realpath', async () => {
    await withTempDir('fs-syscall-realpath', async (root) => {
        const missing = join(root, 'missing');

        throws(() => fs.realpathSync(missing), { syscall: 'lstat' });
        await rejects(async () => cb(fs.realpath, missing)(), { syscall: 'lstat' });

        const nativeSync = (fs.realpathSync as unknown as { native: (p: string) => string }).native;
        throws(() => nativeSync(missing), { syscall: 'realpath' });
        await rejects(async () => fsp.realpath(missing), { syscall: 'realpath' });
    });
});

/**
 * A single operation reports different steps depending on which one failed, so a
 * name-only mapping is not enough. Node opens then reads, and says so.
 */
Deno.test('fs syscall: the reported step follows the failure, not the API', async () => {
    await withTempDir('fs-syscall-step', async (root) => {
        const missing = join(root, 'missing');
        const dir = join(root, 'dir');
        fs.mkdirSync(dir);

        // readFile: the open failed vs the read failed.
        throws(() => fs.readFileSync(missing), { syscall: 'open' });
        throws(() => fs.readFileSync(dir), { syscall: 'read' });

        // writeFile refuses at the O_TRUNC open; appendFile opens fine and the
        // write is refused.
        throws(() => fs.writeFileSync(dir, 'x'), { syscall: 'open' });
        throws(() => fs.appendFileSync(dir, 'x'), { syscall: 'write' });

        // truncate(path) has no libuv equivalent: Node opens, then ftruncates.
        throws(() => fs.truncateSync(missing, 0), { syscall: 'open' });

        // All three forms of readFile agree on 'open' for a missing path.
        await rejects(async () => cb(fs.readFile, missing)(), { syscall: 'open' });
        await rejects(async () => fsp.readFile(missing), { syscall: 'open' });
    });
});

/**
 * FileHandle methods use a DIFFERENT name set from the module-level functions.
 * `fh.utimes` reports 'futimes' where module `futimesSync` reports 'futime', and
 * `fh.readv` reports 'readv' where module `readvSync` collapses onto 'read'. This
 * is why the FileHandle path deliberately bypasses the module-level table.
 */
Deno.test('fs syscall: FileHandle names differ from the module-level names', async () => {
    await withTempDir('fs-syscall-fh', async (root) => {
        const file = join(root, 'f.txt');
        fs.writeFileSync(file, 'hi');

        const fh = await fsp.open(file, 'r+');
        await fh.close();

        // Plural here, singular at module level. Both measured.
        await rejects(async () => fh.utimes(0, 0), { syscall: 'futimes' });
        throws(() => fs.futimesSync(9999, 0, 0), { syscall: 'futime' });

        // Not collapsed onto read/write, unlike readvSync/writevSync.
        await rejects(async () => fh.readv([Buffer.alloc(4)]), { syscall: 'readv' });
        await rejects(async () => fh.writev([Buffer.from('x')]), { syscall: 'writev' });
        throws(() => fs.readvSync(9999, [Buffer.alloc(4)]), { syscall: 'read' });
        throws(() => fs.writevSync(9999, [Buffer.from('x')]), { syscall: 'write' });

        // A JS-ish name, and appendFile reports 'writeFile' too.
        await rejects(async () => fh.readFile(), { syscall: 'readFile' });
        await rejects(async () => fh.writeFile('x'), { syscall: 'writeFile' });
        await rejects(async () => fh.appendFile('x'), { syscall: 'writeFile' });

        await rejects(async () => fh.stat(), { syscall: 'fstat' });
        await rejects(async () => fh.chown(0, 0), { syscall: 'fchown' });
    });
});

/**
 * The plain cases, asserted as a block so a future table edit that breaks one of
 * the boring identity mappings is caught too. All measured on v24.18.0.
 */
Deno.test('fs syscall: identity mappings still hold', async () => {
    await withTempDir('fs-syscall-identity', async (root) => {
        const missing = join(root, 'missing');
        const file = join(root, 'f.txt');
        const dir = join(root, 'dir');
        fs.writeFileSync(file, 'hi');
        fs.mkdirSync(dir);
        fs.writeFileSync(join(dir, 'child.txt'), 'x');

        throws(() => fs.statSync(missing), { syscall: 'stat' });
        throws(() => fs.lstatSync(missing), { syscall: 'lstat' });
        throws(() => fs.openSync(missing, 'r'), { syscall: 'open' });
        throws(() => fs.accessSync(missing), { syscall: 'access' });
        throws(() => fs.mkdirSync(dir), { syscall: 'mkdir' });
        throws(() => fs.rmdirSync(dir), { syscall: 'rmdir' });
        throws(() => fs.unlinkSync(missing), { syscall: 'unlink' });
        throws(() => fs.renameSync(missing, join(root, 'r')), { syscall: 'rename' });
        throws(() => fs.readlinkSync(missing), { syscall: 'readlink' });
        throws(() => fs.chmodSync(missing, 0o644), { syscall: 'chmod' });
        throws(() => fs.mkdtempSync(join(missing, 'p-')), { syscall: 'mkdtemp' });
        throws(() => fs.opendirSync(missing), { syscall: 'opendir' });
        throws(() => fs.linkSync(missing, join(root, 'l')), { syscall: 'link' });

        // fd operations on a never-opened descriptor.
        throws(() => fs.readSync(9999, Buffer.alloc(4), 0, 4, null), { syscall: 'read' });
        throws(() => fs.fstatSync(9999), { syscall: 'fstat' });
        throws(() => fs.ftruncateSync(9999, 0), { syscall: 'ftruncate' });
        throws(() => fs.fsyncSync(9999), { syscall: 'fsync' });
        throws(() => fs.fdatasyncSync(9999), { syscall: 'fdatasync' });
        throws(() => fs.closeSync(9999), { syscall: 'close' });

        // opendir keeps its own name in the promise form; it must not leak the
        // 'scandir' that the underlying readdir would report.
        await rejects(async () => fsp.opendir(missing), { syscall: 'opendir' });
        await rejects(async () => fsp.mkdtemp(join(missing, 'p-')), { syscall: 'mkdtemp' });
    });
});
