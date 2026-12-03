import { strictEqual, ok, rejects } from 'node:assert';
import * as fs from 'node:fs';
import * as stream from 'node:stream';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

function touch(root: string, name: string, content = 'data'): string {
    const p = join(root, name);
    fs.writeFileSync(p, content);
    return p;
}

Deno.test({ name: 'fs: sync read/write/stat/unlink round-trip', ignore: false }, () => {
    return withTempDir('node-fs', (root) => {
        const p = touch(root, 'a.txt', 'hello');
        const st = fs.statSync(p);
        ok(st.isFile());
        strictEqual(st.size, 5);
        strictEqual(fs.readFileSync(p, 'utf8'), 'hello');

        fs.writeFileSync(p, 'updated');
        strictEqual(fs.readFileSync(p, 'utf8'), 'updated');

        fs.unlinkSync(p);
        ok(!fs.existsSync(p));
    });
});

Deno.test({ name: 'fs: readdir returns entries and Dirent names', timeout: 10000 }, () => {
    return withTempDir('node-fs', (root) => {
        touch(root, 'one.txt');
        touch(root, 'two.txt');
        fs.mkdirSync(join(root, 'dir'));

        const names = fs.readdirSync(root).sort();
        ok(names.includes('one.txt'));
        ok(names.includes('two.txt'));
        ok(names.includes('dir'));

        const dirents = fs.readdirSync(root, { withFileTypes: true });
        for (const d of dirents) {
            ok(d instanceof fs.Dirent);
            ok(typeof d.name === 'string' && d.name.length > 0);
        }
        ok(dirents.find((d) => d.name === 'dir')?.isDirectory());
        ok(dirents.find((d) => d.name === 'one.txt')?.isFile());
    });
});

Deno.test('fs: FileReadStream and FileWriteStream alias the stream constructors', () => {
    strictEqual(fs.FileReadStream, fs.ReadStream);
    strictEqual(fs.FileWriteStream, fs.WriteStream);
});

// --- stream: pipeline + transform -----------------------------------------

Deno.test({ name: 'stream: pipeline pipes and resolves', timeout: 10000 }, async () => {
    const src = stream.Readable.from(['abc', 'def']);
    let out = '';
    const dst = stream.Writable({
        write(chunk: Buffer, _enc, cb) { out += decodeUtf8(chunk); cb(); },
    });
    await new Promise<void>((resolve, reject) => {
        stream.pipeline(src, dst, (err) => (err ? reject(err) : resolve()));
    });
    strictEqual(out, 'abcdef');
});

Deno.test({ name: 'stream: pipeline rejects when source errors', timeout: 10000 }, async () => {
    const src = new stream.Readable({
        read() { this.destroy(new Error('boom')); },
    });
    const dst = new stream.Writable({ write(_c, _e, cb) { cb(); } });
    await rejects(new Promise<void>((resolve, reject) => {
        stream.pipeline(src, dst, (err) => (err ? reject(err) : resolve()));
    }), { message: /boom/ });
});

Deno.test({ name: 'stream: Transform mutates chunks', timeout: 10000 }, async () => {
    const upper = new stream.Transform({
        transform(chunk: Buffer, _enc, cb) {
            cb(null, Buffer.from(chunk.toString().toUpperCase()));
        },
    });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
        upper.on('data', (c: Buffer) => chunks.push(c));
        upper.on('end', () => resolve());
        upper.on('error', reject);
        upper.write('hello');
        upper.end();
    });
    strictEqual(Buffer.concat(chunks).toString(), 'HELLO');
});

Deno.test({ name: 'stream: PassThrough preserves data', timeout: 10000 }, async () => {
    const pt = new stream.PassThrough();
    const chunks: Buffer[] = [];
    pt.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<void>((resolve) => pt.on('end', () => resolve()));
    pt.write('x');
    pt.write('y');
    pt.end();
    await done;
    strictEqual(Buffer.concat(chunks).toString(), 'xy');
});

// --- events: EventEmitter edge cases --------------------------------------

Deno.test({ name: 'events: removeAllListeners clears all', timeout: 10000 }, () => {
    const { EventEmitter } = require('node:events') as typeof import('node:events');
    const ee = new EventEmitter();
    ee.on('e', () => {});
    ee.on('e', () => {});
    strictEqual(ee.listenerCount('e'), 2);
    ee.removeAllListeners('e');
    strictEqual(ee.listenerCount('e'), 0);
});
