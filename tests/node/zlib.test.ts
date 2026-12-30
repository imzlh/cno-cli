import { strictEqual, ok, rejects, throws } from 'node:assert';
import { Readable, pipeline } from 'node:stream';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';
import { collectOutput } from '../_helpers/node-stream';

const gzipAsync = promisify(zlib.gzip);

Deno.test('zlib: inflateSync info reports consumed bytes before trailing data', () => {
    const compressed = zlib.deflateSync(Buffer.from('payload'));
    const input = Buffer.concat([compressed, Buffer.from('trailing')]);
    const result = zlib.inflateSync(input, { info: true });
    strictEqual(result.buffer.toString(), 'payload');
    strictEqual(result.engine.bytesWritten, compressed.byteLength);
});

Deno.test('zlib: empty and large buffers round-trip', () => {
    for (const size of [0, 1_000_000]) {
        const input = new Uint8Array(size);
        for (let index = 0; index < input.length; index++) input[index] = index & 0xff;
        const compressed = zlib.gzipSync(input);
        if (size > 0) ok(compressed.length < input.length, 'compressed should be smaller than random-ish data');
        const output = zlib.gunzipSync(compressed);
        strictEqual(output.length, size);
        ok(output.equals(input));
    }
});

const BROTLI_AVAILABLE = !!import.meta.use('brotli');

Deno.test('zlib: optional codecs report actual capabilities without disabling gzip', async () => {
    const versions = import.meta.use('engine').versions;
    const codecs = [
        ['brotli', zlib.brotliCompressSync, zlib.brotliDecompressSync, zlib.brotliCompress, zlib.brotliDecompress,
            zlib.createBrotliCompress, zlib.createBrotliDecompress],
        ['zstd', zlib.zstdCompressSync, zlib.zstdDecompressSync, zlib.zstdCompress, zlib.zstdDecompress,
            zlib.createZstdCompress, zlib.createZstdDecompress],
    ] as const;
    for (const [name, compress, decompress, encode, decode, encoder, decoder] of codecs) {
        strictEqual(process.versions[name], versions[name]);
        strictEqual(Object.hasOwn(process.versions, name), !!import.meta.use(name));
        if (import.meta.use(name)) continue;
        const unavailable = { code: 'ERR_METHOD_NOT_IMPLEMENTED', message: /not supported/i };
        throws(() => compress('input'), unavailable);
        throws(() => decompress(Buffer.alloc(0)), unavailable);
        throws(() => encoder(), unavailable);
        throws(() => decoder(), unavailable);
        await rejects(promisify(encode)('input'), unavailable);
        await rejects(promisify(decode)(Buffer.alloc(0)), unavailable);
    }
    strictEqual(zlib.gunzipSync(await gzipAsync('still available')).toString(), 'still available');
});

Deno.test({
    name: 'zlib: brotli compress then decompress round-trips',
    ignore: !BROTLI_AVAILABLE,
}, () => {
    const s = 'brotli payload ' + 'x'.repeat(200);
    const c = zlib.brotliCompressSync(encodeUtf8(s));
    ok(Buffer.isBuffer(c));
    ok(c.length > 0);
    ok(c.length < encodeUtf8(s).length + 64);
    const back = zlib.brotliDecompressSync(c);
    strictEqual(decodeUtf8(back), s);
    // empty + empty-ish edges
    strictEqual(zlib.brotliDecompressSync(zlib.brotliCompressSync(new Uint8Array(0))).length, 0);
});

for (const [name, useFactory] of [
    ['BrotliCompress and BrotliDecompress classes stream data', false],
    ['Brotli streams preserve state across input chunks', true],
] as const) {
    Deno.test({
        name: `zlib upstream: ${name}`,
        ignore: !BROTLI_AVAILABLE,
    }, async () => {
        const compress = useFactory
            ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
            : new zlib.BrotliCompress();
        const decompress = useFactory ? zlib.createBrotliDecompress() : new zlib.BrotliDecompress();
        const done = collectOutput(decompress, compress);
        compress.pipe(decompress);
        compress.write('hello');
        if (useFactory) {
            compress.write(' ');
            compress.end('world');
        } else {
            compress.end();
        }
        strictEqual((await done).toString(), useFactory ? 'hello world' : 'hello');
    });
}

Deno.test('zlib: gzip is byte-different from deflate (header/footer)', () => {
    const data = encodeUtf8('sample data for header check');
    const gz = zlib.gzipSync(data);
    const df = zlib.deflateSync(data);
    ok(gz[0] === 0x1f && gz[1] === 0x8b, 'gzip must start with magic 1f 8b');
    ok(!(df[0] === 0x1f && df[1] === 0x8b), 'deflate must NOT have gzip magic');
});

Deno.test('zlib: unzipSync auto-detects gzip and deflate payloads', () => {
    const data = encodeUtf8('hello');
    strictEqual(decodeUtf8(zlib.unzipSync(zlib.gzipSync(data))), 'hello');
    strictEqual(decodeUtf8(zlib.unzipSync(zlib.deflateSync(data))), 'hello');
});

Deno.test('zlib: sync APIs accept string and DataView inputs', () => {
    strictEqual(decodeUtf8(zlib.gunzipSync(zlib.gzipSync('hello'))), 'hello');
    const view = new DataView(encodeUtf8('view-input').buffer);
    strictEqual(decodeUtf8(zlib.inflateSync(zlib.deflateSync(view))), 'view-input');
});

Deno.test('zlib upstream: crc32 supports seeds and large repeated empty input', () => {
    strictEqual(zlib.crc32('hello world'), 222957957);
    let checksum = zlib.crc32(Buffer.from('H4sIAAAAAAAACg==', 'base64'), 0);
    checksum = zlib.crc32('aaa', checksum);
    strictEqual(checksum, 1466848669);

    let repeated = 0xffffffff;
    for (let i = 0; i < 2 ** 16; i++) repeated = zlib.crc32('', repeated);
    strictEqual(repeated, 0xffffffff);
    throws(() => zlib.crc32({} as unknown as string), TypeError);
});

Deno.test('zlib upstream: invalid flush option and maxOutputLength throw', () => {
    throws(() => zlib.createDeflate({ flush: '' as unknown as number }), TypeError);
    throws(
        () => zlib.deflateSync(Buffer.alloc(1024), { maxOutputLength: 1 }),
        /Cannot create a Buffer larger than 1 bytes/,
    );
});

Deno.test('zlib upstream: createDeflate accepts an empty dictionary and closes cleanly', async () => {
    const deflate = zlib.createDeflate({ dictionary: Buffer.alloc(0) });
    const closed = new Promise<void>((resolve, reject) => {
        deflate.on('close', resolve);
        deflate.on('error', reject);
    });
    deflate.end();
    deflate.destroy();
    await closed;
});

Deno.test('zlib: gzip callback and sync APIs round-trip Buffer and ArrayBuffer inputs', async () => {
    for (const input of [Buffer.from('hello'), new Uint8Array(encodeUtf8('hello')).buffer]) {
        for (const compressed of [await gzipAsync(input), zlib.gzipSync(input)]) {
            ok(Buffer.isBuffer(compressed));
            strictEqual(decodeUtf8(zlib.gunzipSync(compressed)), 'hello');
        }
    }
});

Deno.test('zlib: streaming gunzip pipeline finishes split gzip payload', async () => {
    const compressed = zlib.gzipSync('streamed-ok');
    const source = new Readable({ read() {} });
    const gunzip = zlib.createGunzip();
    const chunks: Buffer[] = [];

    gunzip.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    const done = new Promise<void>((resolve, reject) => {
        pipeline(source, gunzip, (err) => err ? reject(err) : resolve());
    });

    source.push(compressed.subarray(0, 10));
    source.push(compressed.subarray(10));
    source.push(null);

    await done;
    strictEqual(Buffer.concat(chunks).toString('utf8'), 'streamed-ok');
});

Deno.test({
    name: 'zlib upstream: BrotliDecompress accepts a split compressed frame',
    ignore: !BROTLI_AVAILABLE,
}, async () => {
    const compressed = zlib.brotliCompressSync('split-brotli-payload');
    const decompress = zlib.createBrotliDecompress();
    const output = collectOutput(decompress);
    decompress.write(compressed.subarray(0, 2));
    decompress.write(compressed.subarray(2, 7));
    decompress.end(compressed.subarray(7));
    strictEqual((await output).toString(), 'split-brotli-payload');
});

Deno.test('zlib upstream: flush, reset, params and close retain completed output', async () => {
    const input = Buffer.alloc(131072);
    let state = 42;
    for (let index = 0; index < input.length; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        input[index] = state >>> 24;
    }
    const expected = Buffer.from(input);
    const deflate = zlib.createDeflate();
    const compressed = collectOutput(deflate);
    const retained: Array<{ chunk: Buffer; snapshot: Buffer }> = [];
    deflate.on('data', (chunk: Buffer) => retained.push({ chunk, snapshot: Buffer.from(chunk) }));
    deflate.write(input.subarray(0, 65536));
    await new Promise<void>(resolve => deflate.flush(zlib.constants.Z_SYNC_FLUSH, resolve));
    ok(retained.length > 0);
    await new Promise<void>(resolve => deflate.params(1, zlib.constants.Z_DEFAULT_STRATEGY, resolve));
    deflate.end(input.subarray(65536));
    const output = await compressed;
    input.fill(0);
    deflate.close();
    ok(zlib.inflateSync(output).equals(expected));
    ok(retained.length > 1);
    for (const { chunk, snapshot } of retained) ok(chunk.equals(snapshot));

    const reusable = zlib.createDeflate();
    const discarded = reusable._processChunk(expected, zlib.constants.Z_SYNC_FLUSH);
    const beforeReset = Buffer.from(discarded);
    reusable.reset();
    const head = reusable._processChunk(expected.subarray(0, 65536), zlib.constants.Z_SYNC_FLUSH);
    const beforeFinish = Buffer.from(head);
    const tail = reusable._processChunk(expected.subarray(65536), zlib.constants.Z_FINISH);
    reusable.reset();
    reusable.close();
    ok(discarded.length > 0 && head.length > 0 && tail.length > 0);
    ok(discarded.equals(beforeReset));
    ok(head.equals(beforeFinish));
    ok(zlib.inflateSync(Buffer.concat([head, tail])).equals(expected));
});

Deno.test('zlib upstream: callback is required, validates options synchronously and fires asynchronously', async () => {
    throws(() => Reflect.apply(zlib.gzip, undefined, [Buffer.from('x')]), TypeError);
    throws(() => zlib.gzip('x', { level: 100 }, () => {}), RangeError);
    let synchronous = true;
    await new Promise<void>((resolve, reject) => {
        zlib.gzip('x', (error) => {
            if (error) return reject(error);
            strictEqual(synchronous, false);
            resolve();
        });
        synchronous = false;
    });
});

Deno.test('zlib upstream: presets survive split input, reject incorrect dictionaries and respect window sizes', async () => {
    const payload = Buffer.from('strategy-check '.repeat(100));
    const filtered = zlib.deflateSync(payload, {
        level: 4,
        strategy: zlib.constants.Z_FILTERED,
        memLevel: 4,
    });
    strictEqual(zlib.inflateSync(filtered).toString(), payload.toString());
    const dictionary = Buffer.from('!strategy-check ?').subarray(1, -1);
    const options = { dictionary, windowBits: 12 };
    const compressed = zlib.deflateSync(payload, options);
    strictEqual(compressed[0] >> 4, 4);
    ok(compressed[1] & 0x20);
    throws(() => zlib.inflateSync(compressed), { code: 'Z_NEED_DICT', errno: 2, message: 'Missing dictionary' });
    throws(() => zlib.inflateSync(compressed, { dictionary: Buffer.from('other') }), { code: 'Z_NEED_DICT', message: 'Bad dictionary' });
    throws(() => zlib.inflateSync(compressed, { dictionary, windowBits: 11 }), { code: 'Z_DATA_ERROR' });
    throws(() => zlib.createGzip({ windowBits: 8 }), { code: 'ERR_OUT_OF_RANGE' });
    const decoder = zlib.createUnzip({ dictionary, windowBits: 0 });
    const output = collectOutput(decoder);
    decoder.write(compressed.subarray(0, 4));
    decoder.end(compressed.subarray(4));
    ok((await output).equals(payload));
    const raw = zlib.deflateRawSync(payload, options);
    ok(zlib.inflateRawSync(raw, options).equals(payload));
});

Deno.test({
    name: 'zlib upstream: Brotli validates operations and passes large-window params',
    ignore: !BROTLI_AVAILABLE,
}, () => {
    throws(() => zlib.createBrotliCompress({ flush: zlib.constants.BROTLI_OPERATION_EMIT_METADATA + 1 }), RangeError);
    throws(() => zlib.brotliCompressSync('x', { finishFlush: 9 }), RangeError);

    const compressed = zlib.brotliCompressSync('large-window', {
        params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
            [zlib.constants.BROTLI_PARAM_LGWIN]: 25,
            [zlib.constants.BROTLI_PARAM_LARGE_WINDOW]: 1,
        },
    });
    const decompressed = zlib.brotliDecompressSync(compressed, {
        params: { [zlib.constants.BROTLI_DECODER_PARAM_LARGE_WINDOW]: 1 },
    });
    strictEqual(decompressed.toString(), 'large-window');
    throws(() => zlib.brotliCompressSync('invalid', { params: {
        [zlib.constants.BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING]: 2,
    } }), { code: 'ERR_ZLIB_INITIALIZATION_FAILED' });
    if (import.meta.use('brotli')?.sharedDictionary) {
        const dictionary = Buffer.from('This is a very long dictionary.'.repeat(10));
        const encoded = zlib.brotliCompressSync(dictionary, { dictionary });
        throws(() => zlib.brotliDecompressSync(encoded), { code: 'ERR__ERROR_FORMAT_DICTIONARY' });
        ok(zlib.brotliDecompressSync(encoded, { dictionary }).equals(dictionary));
    }
});
