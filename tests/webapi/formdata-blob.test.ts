import { strictEqual, ok, deepStrictEqual, throws } from 'node:assert';
import { concatBytes } from '../_helpers/bytes.ts';

Deno.test('FormData: append, set, iteration and delete preserve entry order', () => {
    const fd = new FormData();
    fd.append('before', '0');
    fd.append('a', '1');
    fd.append('between', '2');
    fd.append('a', '2');
    fd.set('after', '3');
    const iterator = fd.entries();
    const first = iterator.next().value;
    first[1] = 'changed';
    strictEqual(fd.get('before'), '0');
    strictEqual(fd.get('a'), '1');
    deepStrictEqual(fd.getAll('a'), ['1', '2']);
    deepStrictEqual([...fd.entries()], [['before', '0'], ['a', '1'], ['between', '2'], ['a', '2'], ['after', '3']]);
    deepStrictEqual([...fd.keys()], ['before', 'a', 'between', 'a', 'after']);
    deepStrictEqual([...fd.values()], ['0', '1', '2', '2', '3']);
    fd.set('a', 'only');
    deepStrictEqual(iterator.next().value, ['a', 'only']);
    deepStrictEqual(fd.getAll('a'), ['only']);
    deepStrictEqual([...fd], [['before', '0'], ['a', 'only'], ['between', '2'], ['after', '3']]);
    fd.append('a', 'again');
    ok(fd.has('a'));
    ok(!fd.has('z'));
    fd.delete('a');
    ok(!fd.has('a'));
    ok(fd.has('between'));
    deepStrictEqual([...fd], [['before', '0'], ['between', '2'], ['after', '3']]);
});

Deno.test('Blob upstream: binary snapshots, object coercion and independent streams', async () => {
    const typed = new Uint8Array([65, 66, 67, 68]);
    const view = new DataView(typed.buffer, 1, 2);
    const blobFromView = new Blob([view]);
    typed[1] = 120;
    typed[2] = 121;
    strictEqual(await blobFromView.text(), 'BC');
    const chunk = await blobFromView.stream().getReader().read();
    chunk.value!.fill(0);
    strictEqual(await new Response(blobFromView.stream()).text(), 'BC');

    const buffer = new ArrayBuffer(3);
    const bufferBytes = new Uint8Array(buffer);
    bufferBytes.set([49, 50, 51]);
    const blobFromBuffer = new Blob([buffer]);
    bufferBytes[0] = 57;
    strictEqual(await blobFromBuffer.text(), '123');

    const object = { value: 'before', toString() { return this.value; } };
    const blobFromObject = new Blob([object as unknown as BlobPart]);
    object.value = 'after';
    strictEqual(await blobFromObject.text(), 'before');
});

Deno.test('Blob: nested byte ranges use clamped bounds and preserve arbitrary bytes', async () => {
    const bytes = new Uint8Array([0, 255, 127, 0]);
    const nested = new Blob(['a', new Blob(['é', bytes]), new Float32Array(bytes.buffer)]);
    const expected = new Uint8Array([0x61, 0xc3, 0xa9, ...bytes, ...bytes]);
    bytes.fill(0);
    deepStrictEqual(await nested.slice(1.5, -1.5).bytes(), expected.slice(2, -2));
    deepStrictEqual(await nested.slice(2.5, Infinity).slice(-4).bytes(), expected.slice(-4));
    strictEqual(nested.slice(Infinity).size, 0);
    strictEqual(nested.slice(0, 1, 'K').type, '');
    throws(() => Reflect.apply(nested.slice, nested, [1n]), TypeError);
    const sliced = nested.slice(1, -1);
    for (const read of [
        () => sliced.bytes(),
        async () => new Uint8Array(await sliced.arrayBuffer()),
        async () => (await sliced.stream().getReader().read()).value!,
    ]) {
        const result = await read();
        deepStrictEqual(result, expected.slice(1, -1));
        result.fill(0);
    }
    deepStrictEqual(await sliced.bytes(), expected.slice(1, -1));
    deepStrictEqual(await nested.bytes(), expected);
});

Deno.test('Blob composition honors subclass byte storage', async () => {
    const bytesSymbol = Symbol.for('cno.blob.bytes');
    class LazyBlob extends Blob {
        override get size(): number {
            return 4;
        }

        [bytesSymbol](): Uint8Array<ArrayBuffer> {
            return new TextEncoder().encode('lazy');
        }
    }

    const composed = new Blob([new LazyBlob([])]);
    strictEqual(composed.size, 4);
    strictEqual(await composed.text(), 'lazy');
});

Deno.test('File upstream: constructor coerces file bits and names like Blob', async () => {
    const file = new File([123, ['x', 'y'] as unknown as BlobPart, { toString: () => 'obj' } as unknown as BlobPart], null as unknown as string);
    strictEqual(file.name, 'null');
    strictEqual(file.type, '');
    strictEqual(file.size, 9);
    strictEqual(await file.text(), '123x,yobj');

    const typed = new Uint8Array([97, 98]);
    const fromTyped = new File([typed], 42 as unknown as string);
    typed[0] = 99;
    strictEqual(fromTyped.name, '42');
    strictEqual(await fromTyped.text(), 'ab');
});

Deno.test('FormData upstream: methods validate required arguments and callback', () => {
    const fd = new FormData();

    throws(() => Reflect.apply(FormData.prototype.append, fd, ['a']), TypeError);
    throws(() => Reflect.apply(FormData.prototype.set, fd, ['a']), TypeError);
    throws(() => fd.append('a', 'value', 'name.txt'), TypeError);
    throws(() => fd.set('a', 'value', 'name.txt'), TypeError);
    for (const method of ['delete', 'get', 'getAll', 'has', 'forEach'] as const) {
        throws(() => Reflect.apply(FormData.prototype[method], fd, []), TypeError);
    }
    throws(() => Reflect.apply(FormData.prototype.forEach, fd, [null]), TypeError);
});

Deno.test('FormData upstream: filenames wrap Blobs and override File names including empty strings', () => {
    const fd = new FormData();
    const file = new File(['content'], 'original.txt', { type: 'text/plain', lastModified: 123 });

    fd.append('blob', new Blob(['content'], { type: 'text/plain' }), 'name.txt');
    const fromBlob = fd.get('blob');
    ok(fromBlob instanceof File, 'Blob appended with filename must be a File');
    strictEqual(fromBlob.name, 'name.txt');

    fd.append('file', file, '');
    const appended = fd.get('file');
    ok(appended instanceof File);
    strictEqual(appended.name, '');
    strictEqual(appended.type, 'text/plain');

    fd.set('file', file, 'renamed.txt');
    const renamed = fd.get('file');
    ok(renamed instanceof File);
    strictEqual(renamed.name, 'renamed.txt');
    strictEqual(renamed.lastModified, 123);
});

Deno.test('FormData upstream: forEach uses thisArg parent and live entries', () => {
    const fd = new FormData();
    const context = { name: 'ctx' };
    const seen: string[] = [];

    fd.append('a', '1');
    fd.append('b', '2');
    fd.forEach(function (this: typeof context, value, key, parent) {
        strictEqual(this, context);
        strictEqual(parent, fd);
        seen.push(`${key}:${value}`);
        if (key === 'a') {
            fd.delete('b');
            fd.append('c', '3');
        }
    }, context);

    deepStrictEqual(seen, ['a:1', 'c:3']);
});

Deno.test('Blob upstream: endings option normalizes only string parts', async () => {
    const source = 'a\rb\r\nc\nd';
    const native = Deno.build.os === 'windows' ? 'a\r\nb\r\nc\r\nd' : 'a\nb\nc\nd';
    strictEqual(await new Blob([source], { endings: 'transparent' }).text(), source);
    strictEqual(await new Blob([source], { endings: 'native' }).text(), native);

    const bytes = new Uint8Array([13, 10]);
    strictEqual(await new Blob([bytes], { endings: 'native' }).text(), '\r\n');
    throws(() => new Blob([], { endings: 'invalid' as EndingType }), TypeError);
});

Deno.test('File upstream: constructor metadata defaults and string tag', async () => {
    throws(() => Reflect.construct(File, [[]]), TypeError);

    const before = Date.now();
    let typeReads = 0;
    let modifiedReads = 0;
    const file = new File(['bits'], 'name.txt', {
        get type() { return ++typeReads === 1 ? 'TEXT/PLAIN' : 'text/other'; },
        get lastModified() { return ++modifiedReads === 1 ? 123 : 456; },
    });
    const defaultModified = new File([], 'empty');
    const after = Date.now();

    strictEqual(file.name, 'name.txt');
    strictEqual(file.size, 4);
    ok(file instanceof Blob);
    strictEqual(file.type, 'text/plain');
    strictEqual(file.lastModified, 123);
    strictEqual(file.webkitRelativePath, '');
    strictEqual(Object.prototype.toString.call(file), '[object File]');
    ok(defaultModified.lastModified >= before);
    ok(defaultModified.lastModified <= after);
    strictEqual(await file.text(), 'bits');
});

Deno.test('File.fromPathLazy: streams are independent and repeatable', async () => {
    const path = Deno.makeTempFileSync({ prefix: 'cno-lazy-file-' });
    const expected = new Uint8Array(128 * 1024 + 17);
    for (let index = 0; index < expected.length; index++) expected[index] = index % 251;
    try {
        Deno.writeFileSync(path, expected);
        const lazyFile = (File as typeof File & {
            fromPathLazy(path: string, options?: { name?: string; type?: string }): File;
        }).fromPathLazy(path, { name: 'lazy.bin' });
        strictEqual(lazyFile.name, 'lazy.bin');
        strictEqual(lazyFile.size, expected.length);
        deepStrictEqual(await lazyFile.bytes(), expected);

        const readers = [lazyFile.stream().getReader(), lazyFile.stream().getReader()];
        for (const reader of readers) {
            const chunks: Uint8Array[] = [];
            while (true) {
                const next = await reader.read();
                if (next.done) break;
                chunks.push(next.value);
            }
            reader.releaseLock();
            deepStrictEqual(concatBytes(chunks), expected);
        }

        const canceled = lazyFile.stream().getReader();
        await canceled.read();
        await canceled.cancel();
    } finally {
        Deno.removeSync(path);
    }
});
