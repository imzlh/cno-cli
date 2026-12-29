import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { file, write } from 'bun';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findPositiveSizePseudoFile, withDescriptor } from '../_helpers/bun-file';
import { shadowBufferGetters } from '../_helpers/bun-parser';
import { withTempDir, withTempPath } from '../_helpers/temp';
import { withTimeout } from '../_helpers/timeout';

function stagingFiles(): string[] {
    return [...Deno.readDirSync(tmpdir())]
        .map(entry => entry.name)
        .filter(name => name.startsWith(`cno-bun-write-${Deno.pid}-`))
        .sort();
}

const positiveSizePseudoFile = findPositiveSizePseudoFile();

Deno.test({ name: 'bun: file lazily reads paths and local file URLs', timeout: 10000 }, async () => {
    await withTempDir('bun-file-read', async (root) => {
        const path = join(root, 'message.txt');
        await write(path, 'héllo');

        const fromPath = file(path);
        const fromUrl = file(pathToFileURL(path), { type: 'text/plain' });
        strictEqual(fromPath.name, path);
        strictEqual(fromUrl.name, path);
        deepStrictEqual(Reflect.ownKeys(fromPath), []);
        Reflect.set(fromPath, 'path', join(root, 'not-the-source.txt'));
        Reflect.set(fromPath, 'rangeStart', 999);
        Reflect.set(fromPath, 'contentType', 'text/wrong');
        strictEqual(fromPath.size, 6);
        strictEqual(fromPath.type, 'text/plain;charset=utf-8');
        strictEqual(fromUrl.type, 'text/plain;charset=utf-8');
        strictEqual(await fromPath.exists(), true);
        strictEqual(await fromPath.text(), 'héllo');
        deepStrictEqual(Array.from(await fromPath.bytes()), [104, 195, 169, 108, 108, 111]);
        strictEqual((await fromPath.arrayBuffer()).byteLength, 6);
        strictEqual(await new Response(fromPath).text(), 'héllo');
    });
});

Deno.test('bun: file infers Bun 1.4.4 MIME types for common extensions', () => {
    const cases: Record<string, string[]> = {
        'image/avif': ['avif'],
        'image/x-ms-bmp': ['bmp'],
        'text/javascript;charset=utf-8': ['cjs', 'cts', 'js', 'jsx', 'mjs', 'mts', 'mtsx', 'ts', 'tsx'],
        'text/css;charset=utf-8': ['css'],
        'text/csv': ['csv'],
        'application/vnd.ms-fontobject': ['eot'],
        'image/gif': ['gif'],
        'application/gzip': ['gz'],
        'text/html;charset=utf-8': ['htm', 'html'],
        'image/x-icon': ['ico'],
        'image/jpeg': ['jpeg', 'jpg'],
        'application/json;charset=utf-8': ['json', 'map'],
        'text/markdown': ['md'],
        'audio/mpeg': ['mp3'],
        'video/mp4': ['mp4'],
        'font/otf': ['otf'],
        'application/pdf': ['pdf'],
        'image/png': ['png'],
        'image/svg+xml': ['svg', 'svgz'],
        'application/x-tar': ['tar'],
        'font/ttf': ['ttf'],
        'text/plain;charset=utf-8': ['conf', 'log', 'txt'],
        'application/wasm': ['wasm'],
        'audio/x-wav': ['wav'],
        'video/webm': ['webm'],
        'application/manifest+json': ['webmanifest'],
        'image/webp': ['webp'],
        'font/woff': ['woff'],
        'font/woff2': ['woff2'],
        'application/xml': ['xml'],
        'text/yaml': ['yaml', 'yml'],
        'application/zip': ['zip'],
        'application/x-msdownload': ['dll', 'ExE'],
        'application/x-7z-compressed': ['7Z'],
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
        'application/octet-stream': ['jsonc', 'constructor', '__proto__', 'unknown', 'Ktx'],
    };
    for (const [type, extensions] of Object.entries(cases)) {
        for (const extension of extensions) {
            strictEqual(file(`asset.${extension}`).type, type, extension);
        }
    }
    strictEqual(file('ASSET.TXT').type, 'text/plain;charset=utf-8');
    strictEqual(file('dir/.txt').type, 'application/octet-stream');
    strictEqual(file('dir/.hidden.Ktx').slice().type, 'image/ktx');
    strictEqual(file('dir/.hidden.tar.XZ').slice().type, 'application/x-xz');
    strictEqual(file('no-extension').type, 'application/octet-stream');
});

Deno.test('bun: file borrows descriptors and consumes their shared read offset', async () => {
    await withTempPath('bun-file-fd-read', async path => {
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r+', async fd => {
            const prefix = new Uint8Array(2);
            strictEqual(readSync(fd, prefix, 0, 2, null), 2);
            const source = file(fd, { type: 'text/custom' });
            strictEqual(source.name, undefined);
            strictEqual(source.type, 'text/custom');
            strictEqual(file(fd).type, 'application/octet-stream');
            strictEqual(file(fd, { type: '' }).type, 'application/octet-stream');
            strictEqual(source.size, 10);
            strictEqual(source.lastModified, Deno.statSync(path).mtime!.getTime());
            strictEqual(await source.exists(), true);
            strictEqual((await source.stat()).size, 10);
            strictEqual(await source.text(), '23456789');
            strictEqual(await source.text(), '');
            strictEqual(fstatSync(fd).size, 10);

            await withDescriptor(path, 'r', async cloneFd => {
                strictEqual(readSync(cloneFd, new Uint8Array(2), 0, 2, null), 2);
                const clone = structuredClone(file(cloneFd));
                strictEqual(await clone.text(), '23456789');
                strictEqual(readFileSync(cloneFd, 'utf8'), '');
            });
        });
    });
});

Deno.test('bun: descriptor streams and nonnegative slices use positional reads', async () => {
    await withTempPath('bun-file-fd-stream', async path => {
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r', async fd => {
            const prefix = new Uint8Array(4);
            strictEqual(readSync(fd, prefix, 0, 4, null), 4);
            strictEqual(await new Response(file(fd).stream()).text(), '0123456789');
            strictEqual(await new Response(file(fd).slice(2, 5).stream()).text(), '234');
            strictEqual(await new Response(file(fd).slice(-Infinity, 3).stream()).text(), '012');
            strictEqual(readFileSync(fd, 'utf8'), '456789');
            throws(() => file(fd).slice(-1), /Negative slices/);
            strictEqual(await file(fd).slice(1, 3).text(), '12');
            strictEqual(readFileSync(fd, 'utf8'), '3456789');
        });
    });
});

Deno.test('bun: descriptor writes and writers advance the shared offset without closing', async () => {
    await withTempPath('bun-file-fd-write', async path => {
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r+', async fd => {
            const prefix = new Uint8Array(3);
            strictEqual(readSync(fd, prefix, 0, 3, null), 3);
            const target = file(fd);
            strictEqual(await target.write('AB'), 2);
            strictEqual(await write(target, new Response('CD')), 2);
            const writer = target.writer();
            strictEqual(writer.write('E'), 1);
            strictEqual(writer.end(), 1);
            strictEqual(readFileSync(path, 'utf8'), '012ABCDE89');
            strictEqual(readFileSync(fd, 'utf8'), '89');
        });
    });
});

Deno.test('bun: write accepts numeric descriptor destinations', async () => {
    await withTempPath('bun-write-fd', async path => {
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r+', async fd => {
            strictEqual(readSync(fd, new Uint8Array(3), 0, 3, null), 3);
            strictEqual(await write(fd, new Uint8Array([88, 65, 66, 89]).subarray(1, 3)), 2);
            strictEqual(await write(fd, new Response('CD')), 2);
            strictEqual(await write(fd, new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('E'));
                    controller.close();
                },
            }), { createPath: false, mode: 0o600 }), 1);
            strictEqual(readFileSync(path, 'utf8'), '012ABCDE89');
            strictEqual(readFileSync(fd, 'utf8'), '89');
        });

        for (const value of [-1, 1.5, NaN, Infinity, 2 ** 31]) {
            await rejects(() => write(value, 'x'), { code: 'ERR_OUT_OF_RANGE' });
        }
        const closed = openSync(path, 'r+');
        closeSync(closed);
        await rejects(() => write(closed, 'x'), { code: 'EBADF' });
        strictEqual(readFileSync(path, 'utf8'), '012ABCDE89');
    });
});

Deno.test('bun: descriptor BunFiles stream as write sources and expose deletion errors as values', async () => {
    await withTempDir('bun-file-fd-source', async (root) => {
        const sourcePath = join(root, 'source.txt');
        const targetPath = join(root, 'target.txt');
        const samePath = join(root, 'same.txt');
        const largePath = join(root, 'large.bin');
        writeFileSync(sourcePath, 'abcdef');
        writeFileSync(targetPath, 'XXXXXXXX');
        await withDescriptor(sourcePath, 'r', async sourceFd => {
            await withDescriptor(targetPath, 'r+', async targetFd => {
                strictEqual(readSync(sourceFd, new Uint8Array(2), 0, 2, null), 2);
                strictEqual(readSync(targetFd, new Uint8Array(3), 0, 3, null), 3);
                strictEqual(await write(file(targetFd), file(sourceFd)), 4);
                strictEqual(readFileSync(targetPath, 'utf8'), 'XXXcdefX');
                strictEqual(readFileSync(sourceFd, 'utf8'), '');
                strictEqual(readFileSync(targetFd, 'utf8'), 'X');

                const deletion = await file(targetFd).delete() as unknown as Error & { code?: string };
                strictEqual(deletion instanceof TypeError, true);
                strictEqual(deletion.code, 'ERR_INVALID_ARG_TYPE');
                strictEqual(readFileSync(targetPath, 'utf8'), 'XXXcdefX');
            });
        });

        writeFileSync(samePath, '0123456789');
        await withDescriptor(samePath, 'r+', async sameFd => {
            strictEqual(readSync(sameFd, new Uint8Array(2), 0, 2, null), 2);
            const same = file(sameFd);
            strictEqual(await write(same, same), 8);
            strictEqual(readFileSync(samePath, 'utf8'), '012345678923456789');
            strictEqual(fstatSync(sameFd).size, 18);
        });

        await withDescriptor(samePath, 'r+', async directFd => {
            strictEqual(readSync(directFd, new Uint8Array(2), 0, 2, null), 2);
            strictEqual(await write(directFd, file(directFd)), 16);
            strictEqual(readFileSync(samePath, 'utf8'), '0123456789234567892345678923456789');
            strictEqual(fstatSync(directFd).size, 34);
        });

        const large = new Uint8Array(70 * 1024);
        for (let index = 0; index < large.byteLength; index++) large[index] = index % 251;
        writeFileSync(largePath, large);
        await withDescriptor(largePath, 'r+', async largeFd => {
            strictEqual(readSync(largeFd, new Uint8Array(17), 0, 17, null), 17);
            const same = file(largeFd);
            strictEqual(await write(same, same), large.byteLength - 17);
            const actual = readFileSync(largePath);
            strictEqual(actual.byteLength, large.byteLength * 2 - 17);
            deepStrictEqual(new Uint8Array(actual.subarray(0, large.byteLength)), large);
            deepStrictEqual(new Uint8Array(actual.subarray(large.byteLength)), large.subarray(17));
        });
    });
});

Deno.test('bun: descriptor construction validates eagerly but use stays lazy', async () => {
    for (const value of [-1, 2 ** 31, 1.5, NaN, Infinity]) {
        throws(() => file(value), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
    }

    await withTempPath('bun-file-fd-closed', async path => {
        writeFileSync(path, 'closed');
        const fd = openSync(path, 'r');
        const source = file(fd);
        closeSync(fd);
        strictEqual(source.size, 0);
        strictEqual(source.lastModified, 2 ** 52 - 1);
        strictEqual(await source.exists(), false);
        await rejects(() => source.stat(), { code: 'EBADF' });
        await rejects(() => source.text(), { code: 'EBADF' });
        await rejects(() => source.write('x'), { code: 'EBADF' });
        await rejects(() => write(source, 'x'), { code: 'EBADF' });
    });
});

Deno.test('bun: file reports missing and empty files without fabricated contents', async () => {
    await withTempDir('bun-file-empty', async (root) => {
        const missing = file(join(root, 'missing.bin'));
        strictEqual(missing.size, 0);
        strictEqual(missing.lastModified, 2 ** 52 - 1);
        strictEqual(missing.type, 'application/octet-stream');
        strictEqual(await missing.exists(), false);
        await rejects(() => missing.text());

        const emptyPath = join(root, 'empty.txt');
        strictEqual(await write(emptyPath, ''), 0);
        const empty = file(emptyPath);
        strictEqual(empty.size, 0);
        strictEqual(await empty.text(), '');
        deepStrictEqual(Array.from(await empty.bytes()), []);
        const reader = empty.stream().getReader();
        deepStrictEqual(await reader.read(), { done: true, value: undefined });
        await reader.releaseLock();
    });
});

Deno.test('bun: text and JSON reads detect BOMs after slicing and file replacement', async () => {
    await withTempPath('bun-file-text-encoding', async path => {
        const source = file(path);
        const cases: Array<[number[], string]> = [
            [[65, 0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80], 'Aé😀'],
            [[0xef, 0xbb, 0xbf, 65], 'A'],
            [[0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 65], '\ufeffA'],
            [[0xed, 0xa0, 0x80, 0xe2, 40, 0xa1, 0xf0, 0x9f], '����(��'],
            [[0xff, 0xfe, 65, 0, 0xe9, 0, 0x3d, 0xd8, 0, 0xde], 'Aé😀'],
            [[0xff, 0xfe, 0, 0xd8, 65, 0, 0], '\ud800A'],
            [[0xff, 0xfe, 0xff, 0xfe, 65, 0], '\ufeffA'],
            [[0xff, 0xfe, 65], ''],
            [[0xff, 0xfe], '��'],
            [[0xfe, 0xff, 0, 65], '��\0A'],
        ];
        for (const [input, expected] of cases) {
            const bytes = new Uint8Array(input);
            await write(path, bytes);
            strictEqual(await source.text(), expected);
            deepStrictEqual(await source.bytes(), bytes);
            await write(path, new Uint8Array([9, ...input, 9]));
            strictEqual(await file(path).slice(1, input.length + 1).text(), expected);
        }

        const json = new Uint8Array([0xff, 0xfe, 123, 0, 34, 0, 120, 0, 34, 0, 58, 0, 49, 0, 125, 0]);
        await write(path, json);
        deepStrictEqual(await source.json(), { x: 1 });
        await withDescriptor(path, 'r', async fd => {
            const borrowed = file(fd);
            strictEqual(await borrowed.text(), '{"x":1}');
            strictEqual(await borrowed.text(), '');
            strictEqual(fstatSync(fd).size, json.byteLength);
        });
    });
});

Deno.test('bun: file formData uses its content type and remains repeatable', async () => {
    await withTempDir('bun-file-formdata', async (root) => {
        const urlEncodedPath = join(root, 'values.data');
        await write(urlEncodedPath, 'a=1&b=hello+world&a=2');
        const source = file(urlEncodedPath, { type: 'application/x-www-form-urlencoded' });
        const expected = [['a', '1'], ['b', 'hello world'], ['a', '2']];

        deepStrictEqual([...await source.formData()], expected);
        deepStrictEqual([...await source.formData()], expected);
        deepStrictEqual([...await source.slice().formData()], expected);
        await rejects(() => source.slice('text/plain').formData(), /Unsupported content type/);

        const defaultTextPath = join(root, 'values.txt');
        await write(defaultTextPath, 'x=1');
        await rejects(() => file(defaultTextPath).formData(), /Unsupported content type/);

        for (const type of ['application/x-www-form-urlencoded', 'text/plain']) {
            await rejects(() => file(join(root, 'missing.data'), { type }).formData(), { code: 'ENOENT' });
        }

        const multipartPath = join(root, 'multipart.data');
        await write(multipartPath,
            '--b\r\nContent-Disposition: form-data; name="field"\r\n\r\nvalue\r\n' +
            '--b\r\nContent-Disposition: form-data; name="upload"; filename="x.txt"\r\n' +
            'Content-Type: text/plain\r\n\r\nxy\r\n--b--\r\n');
        const multipart = await file(multipartPath, { type: 'multipart/form-data; boundary=b' }).formData();
        strictEqual(multipart.get('field'), 'value');
        const upload = multipart.get('upload');
        ok(upload instanceof File);
        strictEqual(upload.name, 'x.txt');
        strictEqual(await upload.text(), 'xy');
    });
});

Deno.test('bun: file slices use byte bounds, including nested slices and negatives', async () => {
    await withTempPath('bun-file-slice', async path => {
        await write(path, 'abcdef');
        const source = file(path);

        strictEqual(await source.slice(1, 4).text(), 'bcd');
        strictEqual(await source.slice(1, 4).slice(1).text(), 'cd');
        strictEqual(await source.slice(1, 5).slice(-3, -1).text(), 'cd');
        strictEqual(await source.slice(-5).slice(1, -1).text(), 'cde');
        strictEqual(await source.slice(-3, -1).text(), 'de');
        strictEqual(await source.slice(99).text(), '');
        strictEqual(await source.slice(4, 1).text(), '');
        // [Clamp] semantics: infinities saturate, NaN is 0.
        strictEqual(await source.slice(1, Infinity).text(), 'bcdef');
        strictEqual(await source.slice(-Infinity, 2).text(), 'ab');
        strictEqual(await source.slice(Infinity).text(), '');
        strictEqual(await source.slice(0, -Infinity).text(), '');
        strictEqual(await source.slice(NaN, 3).text(), 'abc');
        strictEqual(source.slice(1, 4, 'text/custom').type, 'text/custom');
    });
});

Deno.test('bun: file slice dispatches overloads without coercing arguments', async () => {
    await withTempDir('bun-file-slice-arguments', async (root) => {
        const path = join(root, 'letters.txt');
        await write(path, 'abcdef');
        const source = file(path);
        const cases: readonly [readonly unknown[], string, string][] = [
            [['text/first'], 'abcdef', 'text/first'],
            [['text/first', 3, 'text/third'], 'abcdef', 'text/first'],
            [['text/first', 'text/second', 'text/third'], 'abcdef', 'text/first'],
            [[1, 'text/second', 'text/third'], 'bcdef', 'text/second'],
            [[1, 3, 'text/third'], 'bc', 'text/third'],
        ];
        for (const [args, text, type] of cases) {
            const sliced = Reflect.apply(source.slice, source, args);
            strictEqual(await sliced.text(), text);
            strictEqual(sliced.type, type);
        }
        strictEqual(await Reflect.apply(source.slice, source, ['', 3, 'text/third']).text(), 'abcdef');
        strictEqual(await Reflect.apply(source.slice, source, [1, '', 'text/third']).text(), 'bcdef');

        const uncoercible = {
            [Symbol.toPrimitive]() { throw new Error('slice coerced an argument'); },
        };
        for (const value of [undefined, null, false, true, 1n, Symbol('slice'), new Number(1), uncoercible]) {
            for (const [args, text] of [
                [[value, 3], 'abc'],
                [[1, value], 'bcdef'],
                [[1, 3, value], 'bc'],
                [['text/first', value, value], 'abcdef'],
                [[1, 'text/second', value], 'bcdef'],
            ] as const) {
                const sliced = Reflect.apply(source.slice, source, args);
                strictEqual(await sliced.text(), text);
                const type = typeof args[0] === 'string' ? args[0]
                    : typeof args[1] === 'string' ? args[1] : source.type;
                strictEqual(sliced.type, type);
            }
        }

        const blob = new Blob(['abcdef']);
        strictEqual(await Reflect.apply(source.slice, blob, [true, 3]).text(), 'bc');
        strictEqual(await Reflect.apply(source.slice, blob, [1, null]).text(), '');
        throws(() => Reflect.apply(source.slice, blob, [uncoercible, 3]), /slice coerced an argument/);
    });
});

Deno.test('bun: slices stay lazy when files appear or change after slicing', async () => {
    await withTempPath('bun-file-lazy-slice', async path => {
        const source = file(path);
        strictEqual(source.size, 0);
        const bounded = source.slice(1, 5).slice(1, -1);
        const tail = source.slice(-3, -1);
        strictEqual(bounded.size, 0);
        await write(path, 'abcdef');
        strictEqual(bounded.size, 2);
        strictEqual(await bounded.text(), 'cd');
        strictEqual(await tail.text(), 'de');

        const unbounded = source.slice(2);
        await write(path, 'ABCDEFGHIJ');
        strictEqual(await unbounded.text(), 'CDEFGHIJ');
        strictEqual(await tail.text(), 'HI');
    });
});

Deno.test('bun: synchronous Blob consumers read file data and slice bounds', async () => {
    await withTempPath('bun-file-blob-bridge', async path => {
        await write(path, 'abcdef');
        const source = file(path).slice(1, 5).slice(-3, -1);
        const getBytes = Reflect.get(source, Symbol.for('cno.blob.bytes'));
        deepStrictEqual(Array.from(Reflect.apply(getBytes, source, [])), [99, 100]);
        const clone = structuredClone(source);
        strictEqual(clone.size, 2);
        strictEqual(await clone.text(), 'cd');
        await write(path, 'uvwxyz');
        strictEqual(await clone.text(), 'cd');

        const url = URL.createObjectURL(source);
        try {
            strictEqual(await (await fetch(url)).text(), 'wx');
        } finally {
            URL.revokeObjectURL(url);
        }
    });
});

Deno.test({
    name: 'bun: zero-stat procfs files read through EOF, including slices',
    ignore: Deno.build.os !== 'linux',
}, async () => {
    const path = '/proc/self/cmdline';
    const expected = Deno.readFileSync(path);
    ok(expected.byteLength > 0);
    const source = file(path);
    strictEqual(source.size, 0);
    deepStrictEqual(await source.bytes(), expected);
    deepStrictEqual(await source.slice(1, 12).bytes(), expected.slice(1, 12));
    deepStrictEqual(await source.slice(-5, -1).bytes(), expected.slice(-5, -1));
    const bytes = Reflect.apply(Reflect.get(source, Symbol.for('cno.blob.bytes')), source, []);
    deepStrictEqual(bytes, expected);
});

Deno.test({
    name: 'bun: positive-size pseudo-files ignore fictional stat lengths',
    ignore: positiveSizePseudoFile === undefined,
}, async () => {
    const { path, bytes: expected } = positiveSizePseudoFile!;
    const source = file(path);
    deepStrictEqual(await source.bytes(), expected);
    deepStrictEqual(await source.slice(1, 3).bytes(), expected.slice(1, 3));
    deepStrictEqual(await source.slice(-2).bytes(), expected.slice(-2));
    const bytes = Reflect.apply(Reflect.get(source, Symbol.for('cno.blob.bytes')), source, []);
    deepStrictEqual(bytes, expected);
});

Deno.test({
    name: 'bun: FIFO reads use sequential chunks instead of zero stat length',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-fifo', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        const source = file(path);
        strictEqual(source.size, 0);
        const writer = new Deno.Command('/bin/sh', {
            args: ['-c', 'printf abcdef > "$1"', 'sh', path],
            stdout: 'null',
            stderr: 'null',
        }).spawn();
        try {
            strictEqual(await source.slice(1, 5).text(), 'bcde');
        } finally {
            strictEqual((await writer.status).code, 0);
        }
    });
});

Deno.test({
    name: 'bun: path FIFO stream cancellation interrupts an active read',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-path-fifo-cancel', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        const writer = Deno.openSync(path, { read: true, write: true });
        const reader = file(path).stream().getReader();
        try {
            writer.writeSync(Uint8Array.of(42));
            const first = await withTimeout(reader.read(), 2000, 'path FIFO did not open');
            deepStrictEqual(first.value, Uint8Array.of(42));
            const pendingRead = reader.read();
            await withTimeout(reader.cancel(), 1000, 'path FIFO cancellation remained blocked');
            strictEqual((await withTimeout(pendingRead, 1000, 'path FIFO read remained blocked')).done, true);
        } finally {
            writer.close();
            reader.releaseLock();
        }
    });
});

Deno.test({
    name: 'bun: path FIFO cancellation closes an open handle returned late',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-path-fifo-late-open', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);

        const asyncfs = import.meta.use('asyncfs');
        const openDescriptor = Object.getOwnPropertyDescriptor(asyncfs, 'open');
        ok(openDescriptor);
        const originalOpen = asyncfs.open;
        let markOpened!: () => void;
        let releaseOpen!: () => void;
        const opened = new Promise<void>(resolve => { markOpened = resolve; });
        const released = new Promise<void>(resolve => { releaseOpen = resolve; });
        let closeCalls = 0;
        const delayedOpen: typeof asyncfs.open = async (...args) => {
            const handle = await Reflect.apply(originalOpen, asyncfs, args);
            markOpened();
            await released;
            return new Proxy(handle, {
                get(target, property) {
                    const value = Reflect.get(target, property, target);
                    if (property === 'close' && typeof value === 'function') {
                        return async () => {
                            closeCalls++;
                            return Reflect.apply(value, target, []);
                        };
                    }
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });
        };

        Object.defineProperty(asyncfs, 'open', { ...openDescriptor, value: delayedOpen });
        const reader = file(path).stream().getReader();
        const pendingRead = reader.read();
        let cancellation: Promise<void> | undefined;
        try {
            await withTimeout(opened, 2000, 'path FIFO did not open');
            cancellation = reader.cancel();
            releaseOpen();
            await withTimeout(cancellation, 2000, 'late path FIFO open did not close');
            strictEqual((await withTimeout(pendingRead, 1000, 'cancelled path FIFO read remained pending')).done, true);
            strictEqual(closeCalls, 1);
        } finally {
            releaseOpen();
            Object.defineProperty(asyncfs, 'open', openDescriptor);
            try {
                await withTimeout(cancellation ?? reader.cancel(), 1000, 'late open cleanup remained pending');
            } catch {}
            try {
                await withTimeout(pendingRead.catch(() => {}), 1000, 'late read cleanup remained pending');
            } catch {}
            try { reader.releaseLock(); } catch {}
        }
    });
});

Deno.test({
    name: 'bun: path FIFO stream stays pending until a writer arrives',
    ignore: Deno.build.os !== 'linux' && Deno.build.os !== 'darwin',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-path-fifo-no-writer-cancel', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        const reader = file(path).stream().getReader();
        const pendingRead = reader.read();
        try {
            const remainedPending = await Promise.race([
                pendingRead.then(() => false, () => false),
                new Promise<boolean>(resolve => setTimeout(() => resolve(true), 50)),
            ]);
            strictEqual(remainedPending, true, 'a FIFO with no writer must not be treated as EOF');
            await withTimeout(reader.cancel(), 1000, 'no-writer FIFO cancellation remained blocked');
            strictEqual((await withTimeout(pendingRead, 1000, 'no-writer FIFO read remained blocked')).done, true);
        } finally {
            try { await reader.cancel(); } catch {}
            try { reader.releaseLock(); } catch {}
        }
    });
});

Deno.test({
    name: 'bun: path FIFO stream waits through an idle writer and reads delayed bytes',
    ignore: Deno.build.os !== 'linux' && Deno.build.os !== 'darwin',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-path-fifo-delayed-writer', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        const writerReady = join(dirname(path), 'writer-ready');
        const writer = new Deno.Command('/bin/sh', {
            args: ['-c', 'exec 3>"$1"; : > "$2"; sleep 1; printf abcdef >&3', 'sh', path, writerReady],
            stdout: 'null',
            stderr: 'null',
        }).spawn();
        const reader = file(path).stream().getReader();
        const pendingRead = reader.read();
        try {
            const writerDeadline = Date.now() + 1000;
            while (!existsSync(writerReady) && Date.now() < writerDeadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            strictEqual(existsSync(writerReady), true, 'FIFO writer did not connect');
            const remainedPending = await Promise.race([
                pendingRead.then(() => false, () => false),
                new Promise<boolean>(resolve => setTimeout(() => resolve(true), 50)),
            ]);
            strictEqual(remainedPending, true, 'an idle connected writer must not be treated as EOF');
            const first = await withTimeout(pendingRead, 3000, 'FIFO did not deliver delayed writer data');
            strictEqual(first.done, false);
            deepStrictEqual(first.value, new TextEncoder().encode('abcdef'));
            strictEqual((await withTimeout(reader.read(), 3000, 'FIFO did not reach writer EOF')).done, true);
            strictEqual((await withTimeout(writer.status, 3000, 'FIFO writer did not exit')).code, 0);
        } finally {
            try { writer.kill('SIGKILL'); } catch {}
            try { await reader.cancel(); } catch {}
            try { reader.releaseLock(); } catch {}
            await writer.status;
        }
    });
});

Deno.test({
    name: 'bun: descriptor FIFO streams read delayed writes and retain the caller fd',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-fd-fifo', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        const writer = new Deno.Command('/bin/sh', {
            args: ['-c', 'exec 3>"$1"; sleep 0.1; printf abcdef >&3', 'sh', path],
            stdout: 'null',
            stderr: 'null',
        }).spawn();
        await withDescriptor(path, 'r', async fd => {
            const source = file(fd);
            const stream = source.stream();
            strictEqual(source.stream(), stream);
            strictEqual(await new Response(stream).text(), 'abcdef');
            strictEqual(fstatSync(fd).isFIFO(), true);
        });
        strictEqual((await writer.status).code, 0);
    });
});

Deno.test({
    name: 'bun: cancelling a descriptor FIFO stream keeps its fd readable',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await withTempPath('bun-file-fd-fifo-cancel', async path => {
        const created = await new Deno.Command('mkfifo', { args: [path] }).output();
        strictEqual(created.code, 0);
        const writer = new Deno.Command('/bin/sh', {
            args: ['-c', 'exec 3>"$1"; sleep 0.2; printf abcdef >&3', 'sh', path],
            stdout: 'null',
            stderr: 'null',
        }).spawn();
        await withDescriptor(path, 'r', async fd => {
            const reader = file(fd).stream().getReader();
            const pendingRead = reader.read();
            await new Promise(resolve => setTimeout(resolve, 20));
            await reader.cancel();
            strictEqual((await pendingRead).done, true);
            strictEqual((await writer.status).code, 0);

            const buffer = Buffer.alloc(6);
            strictEqual(readSync(fd, buffer, 0, buffer.byteLength, null), buffer.byteLength);
            strictEqual(buffer.toString(), 'abcdef');
            strictEqual(fstatSync(fd).isFIFO(), true);
        });
    });
});

Deno.test({ name: 'bun: write preserves typed-array offsets and accepts Blob/Response inputs', timeout: 10000 }, async () => {
    await withTempPath('bun-file-write-inputs', async path => {
        const source = new Uint8Array([0, 65, 66, 0]);
        strictEqual(await write(path, source.subarray(1, 3)), 2);
        deepStrictEqual(Array.from(await file(path).bytes()), [65, 66]);

        const data = new ArrayBuffer(5);
        new Uint8Array(data).set([0, 88, 89, 90, 0]);
        strictEqual(await write(path, new DataView(data, 1, 3)), 3);
        strictEqual(await file(path).text(), 'XYZ');

        const streamedBlob = new Blob(['streamed']);
        streamedBlob.arrayBuffer = async () => { throw new Error('must use Blob.stream'); };
        strictEqual(await write(path, streamedBlob), 8);
        strictEqual(await file(path).text(), 'streamed');
        strictEqual(await write(path, new Response(null)), 0);
        strictEqual(await file(path).text(), '');
        strictEqual(await file(path).write('options', {}), 7);
        strictEqual(await file(path).write('hint', { highWaterMark: 1 }), 4);
        deepStrictEqual(stagingFiles(), []);
    });
});

Deno.test({ name: 'bun: write materializes BlobPart arrays before opening any destination', timeout: 10000 }, async () => {
    await withTempPath('bun-file-write-parts', async path => {
        for (const destination of ['path', 'file', 'fd'] as const) {
            writeFileSync(path, 'original');
            const source = new Uint8Array([0, 65, 0]);
            const blob = new Blob(['blob']);
            Object.defineProperty(blob, 'stream', { get() { throw new Error('shadowed Blob stream'); } });
            const parts = [
                '\ud83d', '\ude00', new DataView(source.buffer, 1, 1),
                { toString() { source[1] = 66; return '!'; } },
                blob, null, undefined, ['x', 'y'], file(path),
            ] as never;
            const fd = destination === 'fd' ? openSync(path, 'r+') : undefined;
            try {
                const written = destination === 'file'
                    ? await file(path).write(parts)
                    : await write(fd ?? path, parts);
                strictEqual(written, 15);
                strictEqual(readFileSync(path, 'utf8'), '��A!blobx,y');
                if (fd !== undefined) strictEqual(fstatSync(fd).size, written);
            } finally {
                if (fd !== undefined) closeSync(fd);
            }
        }

        const indexed = ['a', 'b'];
        indexed[Symbol.iterator] = function* () { yield 'ignored'; };
        Object.defineProperty(indexed, 0, { get() { indexed.push('ignored'); return 'a'; } });
        for (const [parts, expected] of [
            [indexed, 'ab'],
            [new Proxy(['a', 'b'], {}), 'a,b'],
            [[false, true, 0, 12], 'falsetrue012'],
            [[], ''],
        ] as const) {
            strictEqual(await write(path, parts as never), expected.length);
            strictEqual(readFileSync(path, 'utf8'), expected);
        }

        writeFileSync(path, 'preserved');
        const failure = new Error('part conversion failed');
        for (const parts of [[Symbol('invalid')], ['before', { toString() { throw failure; } }]]) {
            await rejects(() => write(path, parts as never), parts.length === 1 ? TypeError : failure);
            await rejects(() => file(path).write(parts as never), parts.length === 1 ? TypeError : failure);
            strictEqual(readFileSync(path, 'utf8'), 'preserved');
        }
    });
});

Deno.test({ name: 'bun: write recognizes Blob inputs by intrinsic slots', timeout: 10000 }, async () => {
    await withTempPath('bun-file-write-blob-slots', async path => {
        const writeBoth = async (value: Blob, expected: string) => {
            strictEqual(await write(path, value), expected.length);
            strictEqual(await file(path).text(), expected);
            strictEqual(await file(path).write(value), expected.length);
            strictEqual(await file(path).text(), expected);
        };

        const blob = new Blob(['blob-slots']);
        Object.setPrototypeOf(blob, null);
        await writeBoth(blob, 'blob-slots');

        const inputFile = new File(['file-slots'], 'input.txt');
        Object.setPrototypeOf(inputFile, null);
        await writeBoth(inputFile, 'file-slots');

        let getterCalls = 0;
        const getters = new Blob(['intrinsic']);
        for (const name of ['arrayBuffer', 'stream', 'size'] as const) {
            Object.defineProperty(getters, name, { get() { getterCalls++; throw new Error(name); } });
        }
        await writeBoth(getters, 'intrinsic');
        strictEqual(getterCalls, 0);

        for (const value of [Object.create(Blob.prototype), new Proxy(new Blob(['proxy']), {})]) {
            await writeBoth(value, '[object Blob]');
        }
        const custom = { toString: () => 'custom' };
        await writeBoth(custom as never, 'custom');

        const blobDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Blob')!;
        const fileDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'File')!;
        const oldBlob = new Blob(['old-blob']);
        const oldFile = new File(['old-file'], 'input.txt');
        try {
            Reflect.set(globalThis, 'Blob', function ReplacementBlob() {});
            Reflect.set(globalThis, 'File', function ReplacementFile() {});
            await writeBoth(oldBlob, 'old-blob');
            await writeBoth(oldFile, 'old-file');
        } finally {
            Object.defineProperty(globalThis, 'Blob', blobDescriptor);
            Object.defineProperty(globalThis, 'File', fileDescriptor);
        }
    });
});

Deno.test('bun: write binary brands do not use a replaced ArrayBuffer.isView', async () => {
    await withTempPath('bun-file-write-brands', async path => {
        const originalIsView = ArrayBuffer.isView;
        let typedResult: Uint8Array;
        let dataResult: Uint8Array;
        try {
            ArrayBuffer.isView = (() => { throw new Error('replacement called'); }) as typeof ArrayBuffer.isView;

            const typed = new Uint8Array([65, 66, 67, 68]).subarray(1, 3);
            const data = new DataView(new Uint8Array([9, 69, 70, 9]).buffer, 1, 2);
            for (const view of [typed, data]) {
                shadowBufferGetters(view);
            }

            strictEqual(await write(path, typed), 2);
            typedResult = await file(path).bytes();
            strictEqual(await file(path).write(data), 2);
            dataResult = await file(path).bytes();
        } finally {
            ArrayBuffer.isView = originalIsView;
        }
        deepStrictEqual(typedResult!, new Uint8Array([66, 67]));
        deepStrictEqual(dataResult!, new Uint8Array([69, 70]));
    });
});

Deno.test({ name: 'bun: write creates parents, truncates, and is safe for same-file input', timeout: 10000 }, async () => {
    await withTempDir('bun-file-write-paths', async (root) => {
        const path = join(root, 'nested', 'value.txt');
        strictEqual(await write(path, 'longer'), 6);
        strictEqual(await write(path, 'x'), 1);
        strictEqual(await file(path).text(), 'x');

        strictEqual(await write(path, file(path)), 1);
        strictEqual(await file(path).text(), 'x');
        strictEqual(await write(path, 'hé'), 3);
        strictEqual(await write(path, file(path).slice(1)), 2);
        strictEqual(await file(path).text(), 'é');
        strictEqual(await write(path, new Response(file(path))), 2);
        strictEqual(await file(path).text(), 'é');

        const alias = join(root, 'same-file.txt');
        await Deno.link(path, alias);
        strictEqual(await write(alias, file(path).slice(1)), 1);
        deepStrictEqual(Array.from(await file(path).bytes()), [169]);
        deepStrictEqual([...Deno.readDirSync(dirname(path))].map(entry => entry.name).filter(name => name.includes('.cno-bun-write-')), []);
    });
});

Deno.test('bun: write recognizes Request and Response inputs by intrinsic slots', async () => {
    await withTempPath('bun-file-write-body-slots', async path => {
        const writeBody = async (value: Request | Response, expected: string) => {
            Object.setPrototypeOf(value, null);
            Object.defineProperties(value, {
                body: { get() { throw new Error('shadowed body getter ran'); } },
                bodyUsed: { get() { throw new Error('shadowed bodyUsed getter ran'); } },
            });
            strictEqual(await write(path, value), expected.length);
            strictEqual(await file(path).text(), expected);
        };

        const NativeRequest = Request;
        const NativeResponse = Response;
        const request = new NativeRequest('https://example.invalid/', { method: 'POST', body: 'request-data' });
        const response = new NativeResponse('response-data');
        try {
            Reflect.set(globalThis, 'Request', class ReplacementRequest {});
            Reflect.set(globalThis, 'Response', class ReplacementResponse {});
            await writeBody(request, 'request-data');
            await writeBody(response, 'response-data');
        } finally {
            Reflect.set(globalThis, 'Request', NativeRequest);
            Reflect.set(globalThis, 'Response', NativeResponse);
        }

        for (const [value, expected] of [
            [new Proxy(new Response('proxy'), {}), '[object Response]'],
            [new Proxy(new Request('https://example.invalid/'), {}), '[object Request]'],
            [Object.create(Response.prototype), '[object Response]'],
            [Object.create(Request.prototype), '[object Request]'],
        ] as const) {
            strictEqual(await write(path, value as never), expected.length);
            strictEqual(await file(path).text(), expected);
        }
    });
});

Deno.test({ name: 'bun: Response writes stream without arrayBuffer materialization', timeout: 10000 }, async () => {
    await withTempPath('bun-file-response-stream', async path => {
        let chunks = 0;
        const response = new Response(new ReadableStream({
            pull(controller) {
                if (chunks === 24) {
                    controller.close();
                    return;
                }
                controller.enqueue(new Uint8Array(64 * 1024).fill(chunks++));
            },
        }));
        response.arrayBuffer = async () => { throw new Error('must not materialize a Response'); };
        strictEqual(await write(path, response), 24 * 64 * 1024);
        strictEqual(response.bodyUsed, true);
        const actual = await file(path).bytes();
        for (let chunk = 0; chunk < 24; chunk++) {
            strictEqual(actual[chunk * 64 * 1024], chunk);
            strictEqual(actual[(chunk + 1) * 64 * 1024 - 1], chunk);
        }
        await rejects(() => write(path, response), /already used or locked/);
    });
});

Deno.test('bun: failed Response streams preserve existing files and clean staging files', async () => {
    await withTempDir('bun-file-response-error', async (root) => {
        const path = join(root, 'output.bin');
        await write(path, 'original');
        let reads = 0;
        const response = new Response(new ReadableStream({
            pull(controller) {
                if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2, 3]));
                else controller.error(new Error('input failed'));
            },
        }));
        await rejects(() => write(path, response), /input failed/);
        await withDescriptor(path, 'r', async fd => {
            for (const destination of [path, fd]) {
                const cleanup = Promise.withResolvers<void>();
                let cancelled: unknown;
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array([1]));
                        controller.enqueue({});
                    },
                    cancel(reason) {
                        cancelled = reason;
                        if (destination === fd) throw new Error('cancel failed');
                        return cleanup.promise;
                    },
                });
                try {
                    await rejects(withTimeout(write(destination, stream), 2000, 'write waited for cancellation'), (error: unknown) => {
                        strictEqual(error, cancelled);
                        return destination === fd
                            ? error instanceof Error && 'code' in error && error.code === 'EBADF'
                            : error instanceof TypeError;
                    });
                    strictEqual(stream.locked, false);
                } finally {
                    cleanup.resolve();
                }
            }
        });
        strictEqual(await file(path).text(), 'original');
        deepStrictEqual([...Deno.readDirSync(root)].map(entry => entry.name), ['output.bin']);
        deepStrictEqual(stagingFiles(), []);
    });
});

Deno.test('bun: write validates parent creation, mode and locked Response bodies', async () => {
    await withTempDir('bun-file-write-options', async (root) => {
        const path = join(root, 'not-created', 'output.bin');
        await rejects(() => write(path, 'x', { createPath: false }));
        strictEqual(await file(path).exists(), false);
        await rejects(() => write(path, new Blob(['x']), { createPath: false }));
        strictEqual(await file(path).exists(), false);
        strictEqual(await write(path, new Blob(['secret']), { mode: 0o600 }), 6);
        if (Deno.build.os !== 'windows') strictEqual((Deno.statSync(path).mode ?? 0) & 0o777, 0o600);

        const response = new Response('locked');
        const reader = response.body!.getReader();
        try {
            await rejects(() => write(path, response), /already used or locked/);
            strictEqual(await file(path).text(), 'secret');
        } finally {
            await reader.cancel();
            reader.releaseLock();
        }
        deepStrictEqual(stagingFiles(), []);
    });
});

Deno.test({ name: 'bun: file stream cancellation releases its descriptor', timeout: 10000 }, async () => {
    await withTempPath('bun-file-stream', async path => {
        await write(path, 'a'.repeat(128 * 1024));
        const reader = file(path).stream().getReader();
        const first = await reader.read();
        ok(first.done === false && first.value.byteLength > 0);
        await reader.cancel('test cancellation');
        await reader.releaseLock();

        strictEqual(await write(path, 'closed'), 6);
        strictEqual(await file(path).text(), 'closed');
    });
});

Deno.test('bun: path file stream validates its advisory chunk size', async () => {
    await withTempDir('bun-file-stream-size', async (root) => {
        const path = join(root, 'stream.bin');
        await write(path, 'contents');
        const source = file(path);

        for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity]) {
            const stream = source.stream(value as number);
            await stream.cancel();
        }
        for (const value of ['1', {}, new Number(1), Symbol('size')]) {
            throws(() => source.stream(value as never), {
                name: 'TypeError',
                message: 'chunkSize must be a number',
                code: 'ERR_INVALID_ARG_TYPE',
            });
        }

        const missing = file(join(root, 'missing.bin'));
        throws(() => missing.stream('1' as never), { code: 'ERR_INVALID_ARG_TYPE' });

        await withDescriptor(path, 'r', async fd => {
            await file(fd).stream(Symbol('ignored') as never).cancel();
        });

        const fallback = Reflect.apply(
            Object.getPrototypeOf(source).stream,
            new Blob(['blob']),
            ['ignored'],
        ) as ReadableStream;
        await fallback.cancel();
    });
});

Deno.test('bun: file and write reject unsupported options and inputs', async () => {
    await withTempPath('bun-file-errors', async path => {
        throws(() => file(`${path}\0suffix`), { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' });
        throws(() => file(new URL(`${pathToFileURL(path).href}%00suffix`)), {
            name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE',
        });
        throws(() => file(path, { endings: 'native' } as BlobPropertyBag), /unsupported option "endings"/);
        await rejects(
            () => write(path, 'x', { unsupported: true } as never),
            /unsupported option "unsupported"/,
        );
        // Bun.file().write accepts unknown options as forward-compatible hints.
        strictEqual(await file(path).write('x', { unsupported: true } as never), 1);
    });
});
