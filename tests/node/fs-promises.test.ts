import { deepStrictEqual, strictEqual, ok, rejects } from 'node:assert';
import { Buffer } from 'node:buffer';
import { Dirent, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('fsp: read/write/append round-trip', async () => {
    await withTempDir('fsp-basic', async (root) => {
        const p = join(root, 'a.txt');
        await fsp.writeFile(p, 'hello-fsp');
        strictEqual(await fsp.readFile(p, 'utf8'), 'hello-fsp');
        await fsp.appendFile(p, '-append');
        strictEqual(await fsp.readFile(p, 'utf8'), 'hello-fsp-append');
    });
});

Deno.test('fsp: writeFile accepts Uint8Array and readFile returns Buffer by default', async () => {
    await withTempDir('fsp-bytes', async (root) => {
        const p = join(root, 'bytes.bin');
        await fsp.writeFile(p, new Uint8Array([0x61, 0x62, 0x63]));
        const data = await fsp.readFile(p);
        ok(Buffer.isBuffer(data), 'readFile without encoding must return a Buffer');
        strictEqual(data.toString('utf8'), 'abc');
    });
});

Deno.test('fsp: stat returns file info', async () => {
    await withTempDir('fsp-stat', async (root) => {
        const p = join(root, 'c.txt');
        await fsp.writeFile(p, 'xyz');
        await fsp.chmod(p, 0o755);
        const st = await fsp.stat(p);
        ok(st.isFile());
        strictEqual(st.size, 3);
        ok('mode' in st);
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

Deno.test('fsp: mkdir recursive creates nested dirs', async () => {
    await withTempDir('fsp-mkdir', async (root) => {
        const nested = join(root, 'a', 'b', 'c');
        await fsp.mkdir(nested, { recursive: true });
        const st = await fsp.stat(nested);
        ok(st.isDirectory());
    });
});

Deno.test('fsp: readdir with withFileTypes returns Dirent objects', async () => {
    await withTempDir('fsp-readdir', async (root) => {
        await fsp.writeFile(join(root, 'f1'), '1');
        await fsp.writeFile(join(root, 'f2'), '2');
        await fsp.mkdir(join(root, 'd'));
        const ents = await fsp.readdir(root, { withFileTypes: true });
        deepStrictEqual(ents.map((entry) => entry.name).sort(), ['d', 'f1', 'f2']);
        for (const e of ents) {
            ok(e instanceof Dirent);
        }
        ok(ents.find((e) => e.name === 'd')?.isDirectory());
        ok(ents.find((e) => e.name === 'f1')?.isFile());
    });
});

Deno.test('fsp: rm recursive removes trees and force ignores missing paths', async () => {
    await withTempDir('fsp-rm', async (root) => {
        const nested = join(root, 'x', 'y');
        await fsp.mkdir(nested, { recursive: true });
        await fsp.writeFile(join(nested, 'z'), 'z');
        await fsp.rm(root, { recursive: true, force: true });
        await rejects(() => fsp.stat(root));
        strictEqual(await fsp.rm(join(root, 'missing.txt'), { force: true }), undefined);
    });
});

Deno.test('fsp: access succeeds for existing, throws for missing', async () => {
    await withTempDir('fsp-access', async (root) => {
        const p = join(root, 'ok.txt');
        await fsp.writeFile(p, 'ok');
        await fsp.access(p);
        await rejects(() => fsp.access(join(root, 'nope.txt')), 'access on missing file must throw');
    });
});

Deno.test('fsp: rename moves file', async () => {
    await withTempDir('fsp-rename', async (root) => {
        const a = join(root, 'from.txt');
        const b = join(root, 'to.txt');
        await fsp.writeFile(a, 'content');
        await fsp.rename(a, b);
        await rejects(() => fsp.stat(a), 'old path must not exist after rename');
        strictEqual(await fsp.readFile(b, 'utf8'), 'content');
    });
});

Deno.test('fsp: copyFile copies file contents', async () => {
    await withTempDir('fsp-copy', async (root) => {
        const src = join(root, 'copy-src.txt');
        const dst = join(root, 'copy-dst.txt');
        await fsp.writeFile(src, 'copy-content');
        await fsp.copyFile(src, dst);
        strictEqual(await fsp.readFile(dst, 'utf8'), 'copy-content');
    });
});

Deno.test('fsp: truncate shortens an existing file', async () => {
    await withTempDir('fsp-truncate', async (root) => {
        const p = join(root, 'truncate.txt');
        await fsp.writeFile(p, 'abcdef');
        await fsp.truncate(p, 3);
        strictEqual(await fsp.readFile(p, 'utf8'), 'abc');
    });
});
