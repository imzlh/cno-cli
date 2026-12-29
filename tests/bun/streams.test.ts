import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { runInNewContext } from 'node:vm';
import {
    concatArrayBuffers, readableStreamToArray, readableStreamToArrayBuffer, readableStreamToBlob,
    readableStreamToBytes, readableStreamToFormData, readableStreamToJSON, readableStreamToText,
} from 'bun';
import { shadowBufferGetters } from '../_helpers/bun-parser';

function stream<T>(chunks: T[]): ReadableStream<T> {
    return new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
}

Deno.test('bun: concatArrayBuffers honors offsets and length limits', () => {
    const bytes = new Uint8Array([9, 1, 2, 8]);
    const chunks = [new DataView(bytes.buffer, 1, 2), new Uint8Array([3, 4])];
    deepStrictEqual([...new Uint8Array(concatArrayBuffers(chunks))], [1, 2, 3, 4]);
    deepStrictEqual([...concatArrayBuffers(chunks, 3, true)], [1, 2, 3]);
    const uint8 = concatArrayBuffers(chunks, undefined, true);
    strictEqual(uint8.constructor, Uint8Array);
    strictEqual(uint8.byteOffset, 0);
    deepStrictEqual([...uint8], [1, 2, 3, 4]);
    strictEqual(concatArrayBuffers(chunks).constructor, ArrayBuffer);
    strictEqual(concatArrayBuffers(chunks, 0).byteLength, 0);
    strictEqual(concatArrayBuffers(chunks, 99).byteLength, 4);
    deepStrictEqual([...concatArrayBuffers(chunks, 2 ** 32 + 1, true)], [1]);
    throws(() => concatArrayBuffers(chunks, -1), RangeError);
    throws(() => concatArrayBuffers(chunks, NaN), RangeError);
    throws(() => (concatArrayBuffers as unknown as () => ArrayBuffer)(), TypeError);
    strictEqual((concatArrayBuffers as unknown as (value: undefined) => ArrayBuffer)(undefined).byteLength, 0);
    strictEqual(concatArrayBuffers(chunks, '1' as unknown as number).byteLength, 4);
    strictEqual((concatArrayBuffers as unknown as (chunks: typeof chunks, max: number, bytes: object) => Uint8Array)(chunks, 2, {}).constructor, Uint8Array);
});

Deno.test('bun: concatArrayBuffers requires a non-proxy Array container', () => {
    const bytes = new Uint8Array([1, 2]);
    const call = concatArrayBuffers as unknown as (buffers: unknown) => ArrayBuffer;
    for (const value of [{}, { 0: bytes, length: 1 }, { map: () => [bytes] }, new Set([bytes])]) {
        throws(() => call(value), { name: 'TypeError', message: 'Argument must be an array' });
    }
    throws(() => call(new Proxy([bytes], {})), { name: 'TypeError', message: 'Argument must be an array' });

    const subclass = new (class extends Array<Uint8Array> {})(bytes);
    deepStrictEqual([...new Uint8Array(concatArrayBuffers(subclass))], [1, 2]);
    const shadowed = [bytes];
    Object.defineProperty(shadowed, 'map', { get() { throw new Error('shadowed map getter ran'); } });
    deepStrictEqual([...new Uint8Array(concatArrayBuffers(shadowed))], [1, 2]);

    const window = new DataView(bytes.buffer);
    const transferred = [bytes, bytes];
    Object.defineProperty(transferred, 1, {
        get() {
            structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
            return Uint8Array.of(3);
        },
    });
    const detached = { name: 'Error', code: 'ERR_INVALID_STATE' };
    throws(() => concatArrayBuffers(transferred), detached);
    for (const chunk of [window, bytes.buffer, bytes]) {
        throws(() => concatArrayBuffers([Uint8Array.of(1), chunk], 0), detached);
    }
});

Deno.test('bun: binary chunks use cross-realm brands and intrinsic view windows', async () => {
    const foreign = runInNewContext(`(() => {
        const raw = new Uint8Array([9, 65, 66, 9]);
        const shared = new SharedArrayBuffer(4);
        new Uint8Array(shared).set([9, 67, 68, 9]);
        return { buffer: raw.buffer, typed: raw.subarray(1, 3), data: new DataView(raw.buffer, 1, 2), shared: new Uint8Array(shared, 1, 2) };
    })()`);
    deepStrictEqual([...new Uint8Array(concatArrayBuffers([foreign.buffer, foreign.typed, foreign.data, foreign.shared]))], [9, 65, 66, 9, 65, 66, 65, 66, 67, 68]);

    const shadowed = new DataView(new Uint8Array([9, 69, 70, 9]).buffer, 1, 2);
    shadowBufferGetters(shadowed);
    deepStrictEqual([...await readableStreamToBytes(stream([foreign.typed, shadowed]))], [65, 66, 69, 70]);
});

Deno.test('bun: readableStreamToBlob applies Blob part semantics to each chunk', async () => {
    const source = new Uint8Array([9, 65, 66, 9]);
    const blob = await readableStreamToBlob(stream([
        new DataView(source.buffer, 1, 2), new Blob(['!']), 12, null, new SharedArrayBuffer(1),
    ]));
    strictEqual(blob.type, '');
    deepStrictEqual([...new Uint8Array(await blob.arrayBuffer())], [65, 66, 33, 49, 50, 0]);
    strictEqual(await (await readableStreamToBlob(stream([null]))).text(), 'null');
    const original = new File(['hello'], 'words.txt', { type: 'text/plain', lastModified: 42 });
    shadowBufferGetters(original, ['size', 'type', 'name', 'lastModified']);
    const file = await readableStreamToBlob(stream([original])) as File;
    strictEqual(file instanceof File, true);
    strictEqual(file === original, false);
    strictEqual(file.name, 'words.txt');
    strictEqual(file.type, 'text/plain;charset=utf-8');
    strictEqual(file.lastModified, 42);
    strictEqual(await file.text(), 'hello');
    const section = file.slice(1.9, -1) as File;
    strictEqual(section instanceof File, true);
    deepStrictEqual([section.name, section.type, section.lastModified, await section.text()], ['words.txt', file.type, 42, 'ell']);
    strictEqual(section.slice(0, 0).type, file.type);
    strictEqual(section.slice(0, 0).slice(0, 1, 'image/png').type, '');
    const typed = new Blob(['hello'], { type: 'image/png' });
    strictEqual((await readableStreamToBlob(stream([typed]))).type, 'image/png');
    strictEqual((await readableStreamToBlob(stream([typed, '']))).type, '');
    const wide = await readableStreamToBlob(stream([Uint8Array.of(255, 254, 97), Uint8Array.of(0, 98, 0)]));
    strictEqual(await wide.text(), 'ab');
});

Deno.test('bun: stream conversions handle mixed bytes and UTF-8', async () => {
    const source = new Uint8Array([9, 65, 66, 9]);
    const stringBytes = await readableStreamToArrayBuffer(stream(['AB']));
    strictEqual(stringBytes instanceof Uint8Array, true);
    deepStrictEqual([...new Uint8Array(stringBytes)], [65, 66]);
    deepStrictEqual([...new Uint8Array(await readableStreamToArrayBuffer(stream([new DataView(source.buffer, 1, 2), '!'])))], [65, 66, 33]);
    deepStrictEqual([...await readableStreamToBytes(stream([source.subarray(1, 3)]))], [65, 66]);
    strictEqual(await readableStreamToText(stream([new Uint8Array([0xef, 0xbb]), new Uint8Array([0xbf, 0xc3]), new Uint8Array([0xa9])])), 'é');
    strictEqual(await readableStreamToText(stream([new Uint8Array([0xc3]), 'x', new Uint8Array([0xa9])])), '�x�');
    deepStrictEqual([...await readableStreamToBytes(stream(['\ud800', '\ud83d', '\ude00']))], [
        0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd,
    ]);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    strictEqual(await readableStreamToText(stream(['\ufeffA'])), 'A');
    strictEqual(await readableStreamToText(stream(['x', bom, new Uint8Array([65])])), 'x\ufeffA');
    strictEqual(await readableStreamToText(stream([new Uint8Array(), '', bom, new Uint8Array([65])])), 'A');
    strictEqual(await readableStreamToText(stream([new Uint8Array([0xef]), '', new Uint8Array([0xbb, 0xbf, 0x78])])), 'x');
    // Bun also strips one BOM from a final string run independently of the
    // stream-leading BOM rule.
    strictEqual(await readableStreamToText(stream([bom, '\ufeffA'])), 'A');
    strictEqual(await readableStreamToText(stream(['\ufeff', bom, 'A'])), '\ufeffA');
    strictEqual(await readableStreamToText(stream(['\ud800', '', '\ud83d', '\ude00'])), '\ud800😀');
    strictEqual(await readableStreamToText(stream(['\ud800', bom, '\ud83d', '\ude00', '\ud800'])), '�\ufeff😀�');
    const sequences: Array<[number[], string]> = [
        [[0xef, 0xbb, 0xbf, 0xc3, 0xa9, 0xe4, 0xb8, 0xad, 0xf0, 0x9f, 0x98, 0x80], 'é中😀'],
        [[0xe0, 0x80, 0x80, 0xed, 0xa0, 0x80], '������'],
        [[0xe1, 0x80, 65, 0xf1, 0x80, 0x80, 65, 0xef, 0xbb], '�A�A�'],
    ];
    for (const [input, expected] of sequences) {
        const bytes = new Uint8Array(input);
        for (let split = 0; split <= bytes.byteLength; split++) {
            strictEqual(await readableStreamToText(stream([
                bytes.subarray(0, split), '', new Uint8Array(), bytes.subarray(split),
            ])), expected);
        }
    }
    deepStrictEqual(await readableStreamToJSON(stream(['{"a":', new TextEncoder().encode('1}')])), { a: 1 });
    await rejects(readableStreamToJSON(stream(['invalid'])), SyntaxError);
});

Deno.test('bun: stream consumers keep the lock on initial errors but release it on later failures', async () => {
    const error = new Error('source failure');
    const failed = new ReadableStream({ start(controller) { controller.error(error); } });
    await rejects(readableStreamToBytes(failed), value => value === error);
    strictEqual(failed.locked, true);
    await rejects(readableStreamToText(failed), { code: 'ERR_INVALID_STATE', message: 'Invalid state: ReadableStream is locked' });
    const broken = new ReadableStream({ pull(controller) { controller.error(error); } });
    await rejects(readableStreamToBytes(broken), value => value === error);
    strictEqual(broken.locked, false);
    const invalidState = { name: 'TypeError', code: 'ERR_INVALID_STATE' };
    for (const consume of [
        readableStreamToArray, readableStreamToText, readableStreamToBytes, readableStreamToArrayBuffer,
        readableStreamToJSON, readableStreamToFormData, readableStreamToBlob,
    ]) {
        throws(() => consume(Object.create(ReadableStream.prototype)), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        const locked = stream([Uint8Array.of(48), Uint8Array.of(32)]);
        const reader = locked.getReader();
        await rejects(consume(locked), { ...invalidState, message: 'Invalid state: ReadableStream is locked' });
        strictEqual(locked.locked, true);
        await reader.read();
        reader.releaseLock();
        await rejects(consume(locked), { ...invalidState, message: 'Invalid state: ReadableStream has already been used' });
        const ready = stream([Uint8Array.of(48)]);
        ready.getReader().releaseLock();
        const accepted = consume(ready);
        strictEqual(ready.locked, false);
        await accepted;
        await rejects(consume(ready), invalidState);
    }
    const invalid = stream([{}]);
    throws(() => readableStreamToBytes(invalid as ReadableStream<Uint8Array>), TypeError);
    strictEqual(invalid.locked, false);
    let cancelled = false;
    const closed = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    await closed.cancel();
    strictEqual(cancelled, true);
    await rejects(readableStreamToBytes(closed), invalidState);
    strictEqual(closed.locked, false);

    const shadowed = stream([new Uint8Array([2])]);
    Object.defineProperty(shadowed, 'getReader', { value() { throw new Error('shadowed getReader ran'); } });
    deepStrictEqual([...await readableStreamToBytes(shadowed)], [2]);
    strictEqual(shadowed.locked, false);
});

Deno.test('bun: stream consumers preserve chunk references and source error precedence', async () => {
    const queued = Uint8Array.of(65);
    const snapshot = readableStreamToBytes(stream([queued]));
    const chunks = readableStreamToArray(stream([queued]));
    queued[0] = 66;
    deepStrictEqual([...(await snapshot)], [65]);
    strictEqual((await chunks)[0], queued);
    const detached = new DataView(queued.buffer);
    structuredClone(queued.buffer, { transfer: [queued.buffer] });
    strictEqual(await readableStreamToText(stream([detached, 'ready'])), 'ready');
    strictEqual((await readableStreamToBytes(stream([queued]))).length, 0);
    throws(() => readableStreamToBytes(stream([detached, queued])), { code: 'ERR_INVALID_STATE' });
    for (const consume of [readableStreamToArrayBuffer, readableStreamToText]) {
        const bytes = new Uint8Array([65]);
        let emitted = false;
        const reused = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (!emitted) {
                    emitted = true;
                    controller.enqueue(bytes);
                } else {
                    bytes[0] = 66;
                    controller.close();
                }
            },
        }, { highWaterMark: 0 });
        const result = await consume(reused);
        if (typeof result === 'string') strictEqual(result, 'B');
        else deepStrictEqual([...new Uint8Array(result)], [66]);
        strictEqual(reused.locked, false);

        const failure = new Error('source failure after invalid chunk');
        let stage = 0;
        const broken = new ReadableStream({
            pull(controller) {
                if (stage++ === 0) controller.enqueue({});
                else controller.error(failure);
            },
        }, { highWaterMark: 0 });
        await rejects(consume(broken), error => error === failure);
        strictEqual(broken.locked, false);
    }
});

const encode = (value: string) => new TextEncoder().encode(value);
const entries = (form: FormData) => [...form].map(([key, value]) => [key, typeof value === 'string' ? value : `${value.name}|${value.type}|${value.size}`]);

Deno.test('bun: readableStreamToFormData parses url-encoded bytes split across chunks', async () => {
    const bytes = encode('a=1&b=%E4%BD%A0&a=2+x&&flag&=empty&bad=%ZZ%4&+%2B%252B%ZZ%4=+%2B%252B%ZZ%4');
    const form = await readableStreamToFormData(stream([bytes.subarray(0, 12), bytes.subarray(12, 15), bytes.subarray(15)]));
    deepStrictEqual(entries(form), [['a', '1'], ['b', '你'], ['a', '2 x'], ['flag', ''], ['', 'empty'], ['bad', '%ZZ%4'], [' +%2B%ZZ%4', ' +%2B%ZZ%4']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream(['x=%C3', new Uint8Array([0xa9])]))), [['x', '��']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream([{ toString: () => 'object=value' }]))), [['object', 'value']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream([new SharedArrayBuffer(1)]))), [['\0', '']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream([]))), []);
    deepStrictEqual(entries(await readableStreamToFormData(stream(['x=1']), '')), [['x', '1']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream(['x=1']), new Uint8Array())), [['x', '1']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream([new Uint8Array([97, 61, 0xff])]), undefined)), [['a', '\ufffd']]);
    deepStrictEqual(entries(await readableStreamToFormData(stream(['\ufeffx=%ED%A0%80&%EF%BB%BFx=%EF%BB%BF']))), [
        ['x', '���'], ['\ufeffx', '\ufeff'],
    ]);
});

Deno.test('bun: readableStreamToFormData parses multipart with string and byte boundaries', async () => {
    const body = [
        'preamble\r\n',
        '--XX\r\nContent-Disposition: form-data; name="foo"\r\n\r\nbar\r\n',
        '--XX\r\ncontent-disposition: form-data; name="multi"\r\n\r\nline1\r\n--XX \t\r\nline3\r\n',
        '--XX\r\nContent-Disposition: form-data; name="f%22q"; filename="a%22.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n',
        '--XX\r\nContent-Disposition: form-data; name="bin"; filename="b.bin"\r\n\r\n',
    ].join('');
    const raw = new Uint8Array([...encode(body), 0, 255, 13, 10, ...encode('--XX--\r\nepilogue')]);
    for (const boundary of ['XX', encode('XX'), new DataView(encode('?XX?').buffer, 1, 2)]) {
        const chunks = [raw.subarray(0, 7), raw.subarray(7, 100), raw.subarray(100, raw.length - 3), raw.subarray(raw.length - 3)];
        const form = await readableStreamToFormData(stream(chunks), boundary);
        deepStrictEqual(entries(form), [
            ['foo', 'bar'],
            ['multi', 'line1\r\n--XX \t\r\nline3'],
            ['f%22q', 'a%22.txt|text/plain;charset=utf-8|5'],
            ['bin', 'b.bin|application/octet-stream|2'],
        ]);
        deepStrictEqual([...new Uint8Array(await (form.get('bin') as File).arrayBuffer())], [0, 255]);
        strictEqual((form.get('bin') as File).lastModified, 0);
    }
    deepStrictEqual(entries(await readableStreamToFormData(stream(['--B--\r\n']), 'B')), []);
    deepStrictEqual(entries(await readableStreamToFormData(stream(['--B\r\nContent-Disposition: form-data; name=x\r\n\r\n\r\n--B--']), 'B')), [['x', '']]);
});

Deno.test('bun: readableStreamToFormData matches Bun multipart folded-header handling', async () => {
    const parse = (headers: string) => readableStreamToFormData(stream([
        `--B\r\n${headers}\r\n\r\nx\r\n--B--\r\n`,
    ]), 'B');

    for (const whitespace of [' ', '\t']) {
        await rejects(parse(`Content-Disposition: form-data;\r\n${whitespace}name="x"`), /missing header colon separator/);

        const orphan = await parse(
            `${whitespace}ignored:value\r\nContent-Disposition: form-data; name="x"`,
        );
        deepStrictEqual(entries(orphan), [['x', 'x']]);

        const foldedType = await parse(
            `Content-Disposition: form-data; name="x"; filename="a.txt"\r\n` +
            `Content-Type:\r\n${whitespace}text/custom`,
        );
        deepStrictEqual(entries(foldedType), [['x', 'a.txt|text/plain;charset=utf-8|1']]);
    }
});

Deno.test('bun: multipart honors field order, file metadata and byte-sized boundary limits', async () => {
    const boundary = '界'.repeat(24);
    const part = (headers: string, value: string) => '--' + boundary + '\r\n' + headers + '\r\n\r\n' + value + '\r\n';
    const field = 'Content-Disposition: form-data; name="field"';
    const body = part(field + "; filename*=UTF-8''example.txt", '\ufeffvalue')
        + part(field + '; filename="raw.unknown"\r\nContent-Type: image/png', 'data')
        + part('Content-Type: custom/FILE\r\n' + field + '; filename="文.png"', 'data')
        + part('Content-Disposition: form-data; filename="a;b.txt"; name="foo%0A"', 'text')
        + part('Content-Disposition: form-data;;name=""; filename=".txt"; name="later"', 'text')
        + part(field + '; filename="dir/.EXE"', 'x')
        + part(field + '; filename="dir/.setup.ExE"', 'y')
        + part('Content-Type: application/x-msdownload\r\n' + field + '; filename="copy.exe"', 'y')
        + part(field + '; filename="image.IMG"', 'z')
        + part(field + '; filename="document.XLSX"', 'data')
        + part(field + '; filename=""', '')
        + '--' + boundary + '--';
    const form = await readableStreamToFormData(stream([encode(body)]), boundary);
    deepStrictEqual(entries(form), [
        ['field', 'value'], ['field', 'raw.unknown||4'], ['field', '文.png|custom/FILE|4'],
        ['foo%0A', 'a;b.txt|text/plain;charset=utf-8|4'], ['later', '.txt||4'],
        ['field', 'dir/.EXE||1'], ['field', 'dir/.setup.ExE|application/x-msdownload|1'],
        ['field', 'copy.exe|application/x-msdownload|1'],
        ['field', 'image.IMG|application/octet-stream|1'],
        ['field', 'document.XLSX|application/vnd.openxmlformats-officedocument.spreadsheetml.sheet|4'],
        ['field', 'undefined||0'],
    ]);
    const uploads = form.getAll('field').filter((value): value is File => value instanceof File);
    const inferred = uploads.find(upload => upload.name === 'dir/.setup.ExE')!;
    const explicit = uploads.find(upload => upload.name === 'copy.exe')!;
    strictEqual(inferred.slice().type, 'application/x-msdownload');
    strictEqual(explicit.slice().type, '');
    strictEqual((await readableStreamToBlob(stream([explicit]))).slice().type, '');
    strictEqual((await readableStreamToBlob(stream([inferred]))).slice().type, inferred.type);
    await rejects(readableStreamToFormData(stream([body]), boundary + 'x'), /boundary is too long/);
    const invalid = stream([body]);
    await rejects(readableStreamToFormData(invalid, 7 as never), { code: 'ERR_INVALID_ARG_TYPE' });
    await rejects(readableStreamToArray(invalid), { code: 'ERR_INVALID_STATE' });
    const failure = new Error('invalid chunk');
    const invalidBody = stream([{ toString() { throw failure; } }]);
    await rejects(readableStreamToFormData(invalidBody, 7 as never), error => error === failure);
});

Deno.test('bun: readableStreamToFormData rejects malformed forms and releases the stream', async () => {
    const part = (head: string) => `--B\r\n${head}\r\n\r\nv\r\n--B--\r\n`;
    for (const text of [
        '', 'no boundary here', '--B\r\nContent-Disposition: form-data; name="x"\r\n\r\nv\r\n',
        '--B\r\nContent-Disposition: form-data; name="x"\r\n\r\nv',
        part('Content-Disposition form-data; name="x"'), '--B\r\nContent-Disposition: form-data; name="x"\r\nv\r\n--B--',
    ]) {
        const source = stream([text]);
        await rejects(readableStreamToFormData(source, 'B'), { name: 'Error', message: /while parsing FormData/ }, text);
        strictEqual(source.locked, false);
    }
    for (const header of ['Content-Type: text/plain', 'Content-Disposition: attachment; name="x"', 'Content-Disposition: form-data']) {
        deepStrictEqual(entries(await readableStreamToFormData(stream([part(header)]), 'B')), []);
    }
    deepStrictEqual(entries(await readableStreamToFormData(stream([part('Content-Disposition: form-data; name="x')]), 'B')), [['x', 'v']]);
    await rejects(readableStreamToFormData(stream(['x=1']), 'a\nb'), /missing final boundary/);
    const error = new Error('source failure');
    await rejects(readableStreamToFormData(new ReadableStream({ start(controller) { controller.error(error); } })), value => value === error);
    const locked = stream(['a=1']);
    const reader = locked.getReader();
    await rejects(readableStreamToFormData(locked), TypeError);
    reader.releaseLock();
});
