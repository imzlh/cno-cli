import { deepStrictEqual, strictEqual, ok, rejects } from 'node:assert';
import { constants, Dirent, mkdir, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join, toNamespacedPath } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('fsp: read/write/append and truncate round-trip', async () => {
    await withTempDir('fsp-basic', async (root) => {
        const p = join(root, 'a.txt');
        await fsp.writeFile(p, 'hello-fsp');
        strictEqual(await fsp.readFile(p, 'utf8'), 'hello-fsp');
        await fsp.appendFile(p, '-append');
        strictEqual(await fsp.readFile(p, 'utf8'), 'hello-fsp-append');
        await fsp.truncate(p, 5);
        strictEqual(await fsp.readFile(p, 'utf8'), 'hello');
    });
});

Deno.test('fsp: byte files support default Buffer reads, metadata and access', async () => {
    await withTempDir('fsp-bytes', async (root) => {
        const p = join(root, 'bytes.bin');
        await fsp.writeFile(p, new Uint8Array([0x61, 0x62, 0x63]));
        const data = await fsp.readFile(p);
        strictEqual(data.toString('utf8'), 'abc');
        await fsp.chmod(p, 0o755);
        const st = await fsp.stat(p);
        ok(st.isFile());
        strictEqual(st.size, 3);
        await rejects(() => fsp.access(join(root, 'nope.txt')), 'access on missing file must throw');
    });
});

Deno.test('fsp: symlink metadata and target resolution', async () => {
    await withTempDir('fsp-links', async (root) => {
        const target = join(root, 'target.txt');
        const link = join(root, 'link.txt');
        await fsp.writeFile(target, 't');
        await fsp.symlink(target, link);
        const st = await fsp.lstat(link);
        ok(st.isSymbolicLink(), 'lstat of symlink must report isSymbolicLink');
        strictEqual(await fsp.readlink(link), target);
        strictEqual(await fsp.realpath(link), realpathSync(target));
    });
});

Deno.test('fs: sync and promise readdir preserve names and entry types', async () => {
    await withTempDir('fsp-readdir', async (root) => {
        await fsp.writeFile(join(root, 'f1'), '1');
        await fsp.writeFile(join(root, 'f2'), '2');
        await fsp.mkdir(join(root, 'd'));
        deepStrictEqual(readdirSync(root).sort(), ['d', 'f1', 'f2']);
        for (const entries of [
            readdirSync(root, { withFileTypes: true }),
            await fsp.readdir(root, { withFileTypes: true }),
        ]) {
            deepStrictEqual(entries.map((entry) => entry.name).sort(), ['d', 'f1', 'f2']);
            for (const entry of entries) ok(entry instanceof Dirent);
            ok(entries.find((entry) => entry.name === 'd')?.isDirectory());
            ok(entries.find((entry) => entry.name === 'f1')?.isFile());
        }
    });
});

Deno.test('fs: recursive mkdir preserves path traversal and rm owns its tree', async () => {
    await withTempDir('fsp-rm', async (root) => {
        const creators = [
            {
                name: 'sync',
                create: (target: string, mode = 0o777) => Promise.resolve().then(() => mkdirSync(target, { recursive: true, mode })),
            },
            {
                name: 'promise',
                create: (target: string, mode = 0o777) => fsp.mkdir(target, { recursive: true, mode }),
            },
            {
                name: 'callback',
                create: (target: string, mode = 0o777) => new Promise<string | undefined>((resolve, reject) => {
                    mkdir(target, { recursive: true, mode }, (error, first) => error ? reject(error) : resolve(first));
                }),
            },
        ];
        for (const { name, create } of creators) {
            const base = join(root, name);
            await fsp.mkdir(base);
            const tree = join(base, 'first', 'nested');
            strictEqual(await create(tree), toNamespacedPath(join(base, 'first')));
            strictEqual(await create(tree), undefined);
            const race = join(base, 'race');
            const results = await Promise.all([create(race), create(race)]);
            deepStrictEqual(results.filter(result => result !== undefined), [toNamespacedPath(race)]);
            const file = join(base, 'file');
            await fsp.writeFile(file, 'file');
            await rejects(create(file), { code: 'EEXIST', path: file, syscall: 'mkdir' });
            await rejects(create(''), { code: 'ENOENT', path: '', syscall: 'mkdir' });
            if (Deno.build.os === 'windows') continue;
            const fileChild = file + '/leaf';
            await rejects(create(fileChild), { code: 'ENOTDIR', path: fileChild, syscall: 'mkdir' });
            const missing = join(base, 'missing');
            strictEqual(await create(missing + '/../leaf'), missing);
            ok((await fsp.stat(missing)).isDirectory());
            ok((await fsp.stat(join(base, 'leaf'))).isDirectory());
            const actual = join(base, 'actual');
            await fsp.mkdir(join(actual, 'deep'), { recursive: true });
            const link = join(base, 'link');
            await fsp.symlink(join(actual, 'deep'), link);
            strictEqual(await create(link + '/../leaf'), link + '/../leaf');
            ok((await fsp.stat(join(actual, 'leaf'))).isDirectory());
            const broken = join(base, 'broken');
            await fsp.symlink(join(base, 'absent'), broken);
            await rejects(create(broken), { code: 'ENOENT', path: broken, syscall: 'mkdir' });
            await rejects(create(broken + '/child'), {
                code: name === 'sync' ? 'ENOENT' : 'ENOTDIR',
                path: name === 'sync' ? broken + '/child' : broken,
                syscall: 'mkdir',
            });
            const loop = join(base, 'loop');
            await fsp.symlink(loop, loop);
            await rejects(create(loop), { code: 'ELOOP', path: loop, syscall: 'mkdir' });
            if (Deno.uid() === 0) continue;
            const restricted = join(base, 'restricted');
            try {
                await rejects(create(restricted + '/deep/leaf', 0), {
                    code: 'EACCES',
                    path: restricted + (name === 'sync' ? '/deep/leaf' : '/deep'),
                    syscall: 'mkdir',
                });
            } finally {
                await fsp.chmod(restricted, 0o700);
            }
        }
        const deletedCwd = Deno.build.os === 'windows' ? null : `
            const { mkdtempSync, rmdirSync, mkdirSync } = await import('node:fs');
            const { mkdir } = await import('node:fs/promises');
            const root = mkdtempSync('/tmp/cno-mkdir-deleted-cwd-');
            process.chdir(root);
            rmdirSync(root);
            for (const mode of ['sync', 'async']) {
                try {
                    const result = mode === 'sync'
                        ? mkdirSync('x', { recursive: true })
                        : await mkdir('x', { recursive: true });
                    console.log(mode + ':ok:' + (result ?? ''));
                } catch (error) {
                    console.log(mode + ':' + error.code + ':' + error.path);
                }
            }
        `;
        if (deletedCwd) {
            const controller = new AbortController();
            const deadline = setTimeout(() => controller.abort(), 3000);
            try {
                const output = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
                    args: ['eval', '--no-lock', deletedCwd],
                    signal: controller.signal,
                    stdout: 'piped',
                    stderr: 'piped',
                }).output();
                strictEqual(output.code, 0, new TextDecoder().decode(output.stderr));
                strictEqual(new TextDecoder().decode(output.stdout), 'sync:ENOENT:x\nasync:ENOENT:x\n');
            } finally {
                clearTimeout(deadline);
            }
        }
        const nested = join(root, 'x', 'y');
        await fsp.mkdir(nested, { recursive: true });
        ok((await fsp.stat(nested)).isDirectory());
        await fsp.writeFile(join(nested, 'z'), 'z');
        await fsp.rm(root, { recursive: true, force: true });
        await rejects(() => fsp.stat(root));
        strictEqual(await fsp.rm(join(root, 'missing.txt'), { force: true }), undefined);
    });
});

Deno.test('fsp: default and exclusive copies and rename preserve file contents', async () => {
    await withTempDir('fsp-copy', async (root) => {
        const src = join(root, 'copy-src.txt');
        const dst = join(root, 'copy-dst.txt');
        await fsp.writeFile(src, 'copy-content');
        await fsp.copyFile(src, dst);
        strictEqual(await fsp.readFile(dst, 'utf8'), 'copy-content');
        const fresh = join(root, 'fresh.txt');
        await fsp.copyFile(src, fresh, constants.COPYFILE_EXCL);
        strictEqual(readFileSync(fresh, 'utf8'), 'copy-content');
        const renamed = join(root, 'renamed.txt');
        await fsp.rename(dst, renamed);
        await rejects(() => fsp.stat(dst), 'old path must not exist after rename');
        strictEqual(await fsp.readFile(renamed, 'utf8'), 'copy-content');
    });
});
