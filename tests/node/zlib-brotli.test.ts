import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { once } from 'node:events';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { collectOutput } from '../_helpers/node-stream';
import { withTimeout } from '../_helpers/timeout';

const available = !!import.meta.use('brotli');
const compress = promisify(zlib.brotliCompress);
const decompress = promisify(zlib.brotliDecompress);

Deno.test({
    name: 'Brotli: one-shot info preserves consumed bytes and engine lifecycle',
    ignore: !available,
}, async () => {
    const input = Buffer.from('Brotli info payload '.repeat(50));
    const compressed = zlib.brotliCompressSync(input, { info: true });
    ok(compressed.engine instanceof zlib.BrotliCompress);
    strictEqual(compressed.engine.bytesWritten, input.length);
    strictEqual(Reflect.get(compressed.engine, '_handle'), null);
    strictEqual(compressed.engine.closed, false);
    strictEqual(compressed.engine.destroyed, false);
    const withTrailing = Buffer.concat([compressed.buffer, Buffer.from('trailing')]);
    const decoded = zlib.brotliDecompressSync(withTrailing, { info: true });
    deepStrictEqual(decoded.buffer, input);
    strictEqual(decoded.engine.bytesWritten, compressed.buffer.length);
    strictEqual(Reflect.get(decoded.engine, '_handle'), null);
    for (const [operation, source, expected, Constructor, consumed] of [
        [compress, input, compressed.buffer, zlib.BrotliCompress, input.length],
        [decompress, compressed.buffer, input, zlib.BrotliDecompress, compressed.buffer.length],
    ] as const) {
        const result = await operation(source, { info: true });
        deepStrictEqual(result.buffer, expected);
        ok(result.engine instanceof Constructor);
        strictEqual(result.engine.bytesWritten, consumed);
        strictEqual(Reflect.get(result.engine, '_handle'), null);
        strictEqual(result.engine.closed, true);
        strictEqual(result.engine.destroyed, true);
        strictEqual(result.engine.readableEnded, true);
        strictEqual(result.engine.writableFinished, true);
    }
});

Deno.test({
    name: 'Brotli: trailing-data rejection and output limits apply to sync, callbacks, and split writes',
    ignore: !available,
}, async () => {
    const input = Buffer.alloc(256 * 1024, 0x61);
    const compressed = zlib.brotliCompressSync(input);
    const rejected = { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' };
    const limited = { code: 'ERR_BUFFER_TOO_LARGE' };
    for (const trailing of [Buffer.from('junk'), Buffer.from([0]), compressed]) {
        const bytes = Buffer.concat([compressed, trailing]);
        deepStrictEqual(zlib.brotliDecompressSync(bytes), input);
        throws(() => zlib.brotliDecompressSync(bytes, { rejectGarbageAfterEnd: true }), rejected);
        await rejects(decompress(bytes, { rejectGarbageAfterEnd: true }), rejected);
    }
    throws(() => zlib.brotliDecompressSync(compressed, { maxOutputLength: 128 }), limited);
    await rejects(decompress(compressed, { maxOutputLength: 128, chunkSize: 64 }), limited);
    deepStrictEqual(await decompress(compressed, { maxOutputLength: input.length, chunkSize: 64 }), input);
    const stream = zlib.createBrotliDecompress({ maxOutputLength: 128, chunkSize: 64 });
    const streamed = collectOutput(stream);
    stream.end(compressed);
    deepStrictEqual(await streamed, input);
    const decoder = zlib.createBrotliDecompress({ rejectGarbageAfterEnd: true, chunkSize: 4096 });
    const done = collectOutput(decoder);
    decoder.write(compressed, () => decoder.end('later garbage'));
    await rejects(withTimeout(done), rejected);
    strictEqual(Reflect.get(decoder, '_handle'), null);
    throws(() => zlib.createBrotliCompress({ params: { 1: 4, '01': 3 } }), { code: 'ERR_BROTLI_INVALID_PARAM' });
    deepStrictEqual(zlib.brotliCompressSync('sentinel', { params: { 1: -1, '01': 3 } }),
        zlib.brotliCompressSync('sentinel', { params: { 1: 3 } }));
});

Deno.test({
    name: 'Brotli: queued flushes preserve order and metadata does not become application data',
    ignore: !available,
}, async () => {
    const encoder = zlib.createBrotliCompress({ chunkSize: 64 });
    const output = collectOutput(encoder);
    const writes: string[] = [];
    encoder.cork();
    encoder.write('first', () => writes.push('first'));
    encoder.flush(1, () => writes.push('flush'));
    encoder.write('-second', () => writes.push('second'));
    encoder.uncork();
    await withTimeout(new Promise<void>(resolve => encoder.flush(3, resolve)));
    encoder.end('-third');
    deepStrictEqual(writes, ['first', 'flush', 'second']);
    strictEqual(zlib.brotliDecompressSync(await output).toString(), 'first-second-third');
    const metadata = zlib.brotliCompressSync('payload', { finishFlush: 3 });
    strictEqual(metadata.toString('hex'), '6b19007061796c6f6164');
    strictEqual(zlib.brotliDecompressSync(metadata, { finishFlush: 0 }).length, 0);
    const partial = await compress('payload', { finishFlush: 1 });
    strictEqual(zlib.brotliDecompressSync(partial, { finishFlush: 0 }).toString(), 'payload');
    throws(() => zlib.brotliDecompressSync(partial), { code: 'Z_BUF_ERROR' });
});

Deno.test({
    name: 'Brotli: bounded decompression pauses native output and releases pending input on close',
    ignore: !available,
}, async () => {
    const input = Buffer.alloc(1024 * 1024, 0x62);
    const compressed = zlib.brotliCompressSync(input);
    for (const closeEarly of [false, true]) {
        const decoder = zlib.createBrotliDecompress({ chunkSize: 4096, readableHighWaterMark: 4096 });
        const readable = once(decoder, 'readable');
        decoder.end(compressed);
        try {
            await withTimeout(readable);
            ok(decoder.readableLength <= 8192, 'decompression must stop at the readable high-water mark');
            ok(Reflect.get(Reflect.get(decoder, '_handle'), 'hasPending'));
            if (closeEarly) {
                const error = await withTimeout(new Promise<Error | null | undefined>(resolve => decoder.close(resolve)));
                strictEqual(error?.code, 'ERR_STREAM_PREMATURE_CLOSE');
                strictEqual(Reflect.get(decoder, '_handle'), null);
            } else {
                const output = collectOutput(decoder);
                decoder.resume();
                deepStrictEqual(await withTimeout(output), input);
                strictEqual(decoder.bytesWritten, compressed.length);
                strictEqual(Reflect.get(decoder, '_handle'), null);
            }
        } finally {
            decoder.destroy();
        }
    }
});
