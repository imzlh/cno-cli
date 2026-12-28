import { ok, strictEqual } from 'node:assert';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectOutput } from '../_helpers/node-stream.ts';

// fs.ReadStream / fs.WriteStream must be callable WITHOUT `new`.
//
// Node's are ES5-style constructors, so the ecosystem subclasses them the ES5
// way. `graceful-fs` -- a transitive dependency of fs-extra, archiver, tar-fs and
// npm itself -- does exactly that (graceful-fs.js:297):
//
//     function ReadStream (path, options) {
//       if (this instanceof ReadStream)
//         return fs$ReadStream.apply(this, arguments), this
//       else
//         return ReadStream.apply(Object.create(ReadStream.prototype), arguments)
//     }
//
// Against a `class`, that `.apply` throws "class constructors must be invoked
// with 'new'". Every fs.createReadStream routed through graceful-fs died, so
// `archiver` and `tar-stream` produced NO OUTPUT AT ALL under cno while node
// wrote complete archives -- found by running those packages, not by probing the
// API, because `new fs.ReadStream(...)` works fine and hides it.
//
// The fix must run the init against the CALLER'S object, not construct a copy:
// the async open closes over whatever object it was handed, so copying own
// properties across leaves the caller's stream with a null handle, and it hangs
// with zero bytes and no 'end' -- a silent failure worse than the throw.

async function withTempFile<T>(name: string, contents: string, run: (file: string) => T | Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(join(tmpdir(), 'cno-fs-callable-'));
    try {
        const file = join(dir, name);
        fs.writeFileSync(file, contents);
        return await run(file);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

Deno.test('fs.ReadStream is callable without new', () => withTempFile('bare.txt', 'bare-call-contents', async file => {
    const stream = (fs.ReadStream as unknown as (p: string) => fs.ReadStream)(file);
    ok(stream instanceof fs.ReadStream, 'a bare call still yields a ReadStream');
    strictEqual((await collectOutput(stream)).toString('utf8'), 'bare-call-contents');
}));

Deno.test('fs.WriteStream is callable without new', () => withTempFile('bare-w.txt', '', async file => {
    const stream = (fs.WriteStream as unknown as (p: string) => fs.WriteStream)(file);
    ok(stream instanceof fs.WriteStream);
    await new Promise<void>((resolve, reject) => {
        stream.on('error', reject);
        stream.end('written-without-new', () => resolve());
    });
    strictEqual(fs.readFileSync(file, 'utf8'), 'written-without-new');
}));

Deno.test('ReadStream.apply initializes a caller-supplied object in place', () => withTempFile('applied.txt', 'applied-contents', async file => {
    // Node's exact measured semantics: `.apply(o, args)` on a prototype-linked o
    // initializes o and the caller keeps using o. The returned value is NOT the
    // object -- graceful-fs discards it and returns its own `this` -- so the
    // assertion that matters is that `o` itself became a working stream.
    const target = Object.create(fs.ReadStream.prototype) as fs.ReadStream;
    (fs.ReadStream as unknown as { apply(t: unknown, a: unknown[]): unknown }).apply(target, [file]);

    strictEqual(target.path, file, 'the caller-supplied object was initialized');
    // The load-bearing part: reading must work THROUGH the caller's object. If
    // the init ran against a copy, target.handle stays null and this hangs.
    strictEqual((await collectOutput(target)).toString('utf8'), 'applied-contents');
}));

Deno.test('the graceful-fs ES5 subclass pattern reads a file end to end', () => withTempFile('graceful.txt', 'graceful-fs-contents', async file => {
    // The actual failing shape, reproduced without depending on the package.
    function LegacyReadStream(this: unknown, path: string, options?: object): unknown {
        if (this instanceof LegacyReadStream) {
            (fs.ReadStream as unknown as { apply(t: unknown, a: unknown[]): unknown }).apply(this, [path, options]);
            return this;
        }
        return (LegacyReadStream as unknown as { apply(t: unknown, a: unknown[]): unknown })
            .apply(Object.create(LegacyReadStream.prototype), [path, options]);
    }
    LegacyReadStream.prototype = Object.create(fs.ReadStream.prototype);

    const viaNew = new (LegacyReadStream as unknown as new (p: string) => fs.ReadStream)(file);
    ok(viaNew instanceof fs.ReadStream, 'an ES5 subclass instance is still a ReadStream');
    strictEqual((await collectOutput(viaNew)).toString('utf8'), 'graceful-fs-contents');

    // graceful-fs also relies on the no-new branch returning a usable stream.
    const viaCall = (LegacyReadStream as unknown as (p: string) => fs.ReadStream)(file);
    strictEqual((await collectOutput(viaCall)).toString('utf8'), 'graceful-fs-contents');
}));

Deno.test('WriteStream.apply initializes a caller-supplied object in place', () => withTempFile('applied-w.txt', '', async file => {
    const target = Object.create(fs.WriteStream.prototype) as fs.WriteStream;
    (fs.WriteStream as unknown as { apply(t: unknown, a: unknown[]): unknown }).apply(target, [file]);

    strictEqual(target.path, file);
    await new Promise<void>((resolve, reject) => {
        target.on('error', reject);
        target.end('applied-write', () => resolve());
    });
    strictEqual(fs.readFileSync(file, 'utf8'), 'applied-write');
}));

Deno.test('options still apply on the no-new path', () => withTempFile('sliced.txt', 'ABCDEFGHIJ', async file => {
    // start/end must be honoured however the stream was constructed, or the
    // facade silently drops arguments the class path respects.
    const stream = (fs.ReadStream as unknown as (p: string, o: object) => fs.ReadStream)(file, { start: 2, end: 5 });
    strictEqual((await collectOutput(stream)).toString('utf8'), 'CDEF');
}));
