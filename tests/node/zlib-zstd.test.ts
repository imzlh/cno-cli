import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import {
    constants, createZstdCompress, createZstdDecompress, zstdCompress, zstdCompressSync,
    zstdDecompress, zstdDecompressSync, ZstdCompress, ZstdDecompress,
} from 'node:zlib';
import { collectOutput } from '../_helpers/node-stream';
import { withTimeout } from '../_helpers/timeout.ts';

const available = !!import.meta.use('zstd');
const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

Deno.test({
    name: 'zstd: one-shot engines preserve sync and async ownership and output limits',
    ignore: !available,
}, async () => {
    const input = Buffer.from('bounded native compression '.repeat(8192));
    const sync = zstdCompressSync(input, { info: true, chunkSize: 64 });
    const async = await compress(input, { info: true, chunkSize: 64 });
    deepStrictEqual(async.buffer, sync.buffer);
    for (const [result, ended] of [[sync, false], [async, true]] as const) {
        ok(result.engine instanceof ZstdCompress);
        strictEqual(result.engine.bytesWritten, input.length);
        strictEqual(result.engine._handle, null);
        strictEqual(result.engine.destroyed, ended);
        strictEqual(result.engine.closed, ended);
        strictEqual(result.engine.readableEnded, ended);
        strictEqual(result.engine.writableFinished, ended);
    }
    const decoded = await decompress(async.buffer, { info: true, maxOutputLength: input.length });
    ok(decoded.engine instanceof ZstdDecompress);
    strictEqual(decoded.engine.bytesWritten, async.buffer.length);
    deepStrictEqual(decoded.buffer, input);
    const tooLarge = { code: 'ERR_BUFFER_TOO_LARGE' };
    throws(() => zstdDecompressSync(sync.buffer, { maxOutputLength: input.length - 1 }), tooLarge);
    await rejects(decompress(sync.buffer, { chunkSize: 4096, maxOutputLength: input.length - 1 }), tooLarge);
    deepStrictEqual(await decompress(sync.buffer, { chunkSize: 4096, maxOutputLength: input.length }), input);
    const stream = createZstdDecompress({ maxOutputLength: input.length - 1, chunkSize: 4096 });
    const streamed = collectOutput(stream);
    stream.end(sync.buffer);
    deepStrictEqual(await streamed, input);
});

Deno.test({
    name: 'zstd: queued flushes retain write order and finish a frame only once',
    ignore: !available,
}, async () => {
    const oneWrite = createZstdCompress({ chunkSize: 64, decodeStrings: false });
    const oneFrame = collectOutput(oneWrite);
    oneWrite.end('hi');
    strictEqual((await withTimeout(oneFrame)).toString('hex'), '28b52ffd00581100006869');
    for (const flush of [constants.ZSTD_e_continue, constants.ZSTD_e_end]) {
        const encoder = createZstdCompress({ flush, chunkSize: 64 });
        const output = collectOutput(encoder);
        encoder.write('hi');
        encoder.flush(constants.ZSTD_e_end);
        encoder.end();
        strictEqual((await withTimeout(output)).toString('hex'), flush === constants.ZSTD_e_end
            ? '28b52ffd20021100006869' : '28b52ffd00581100006869');
    }
    const encoder = createZstdCompress({ chunkSize: 64 });
    const output = collectOutput(encoder);
    encoder.write('first');
    await withTimeout(new Promise<void>(resolve => encoder.flush(constants.ZSTD_e_flush, resolve)));
    encoder.write('-second');
    encoder.flush(constants.ZSTD_e_end);
    encoder.end('-third');
    strictEqual(zstdDecompressSync(await withTimeout(output)).toString(), 'first-second-third');
});

Deno.test({
    name: 'zstd: readable backpressure bounds native output and destroy releases suspended work',
    ignore: !available,
}, async () => {
    const input = Buffer.alloc(1024 * 1024, 42);
    const frame = zstdCompressSync(input);
    for (const cancel of [false, true]) {
        const decoder = createZstdDecompress({ chunkSize: 4096, readableHighWaterMark: 4096 });
        const completion = finished(decoder);
        const readable = once(decoder, 'readable');
        let writes = 0;
        decoder.end(frame, () => { writes++; });
        await withTimeout(readable);
        strictEqual(decoder.readableLength, 4096);
        strictEqual(writes, 0);
        if (cancel) {
            const reason = new Error('consumer stopped');
            decoder.destroy(reason);
            await rejects(withTimeout(completion), error => error === reason);
            strictEqual(decoder._handle, null);
        } else {
            const output = collectOutput(decoder);
            decoder.resume();
            deepStrictEqual(await withTimeout(output), input);
            await withTimeout(completion);
            strictEqual(writes, 1);
        }
    }
});

Deno.test({
    name: 'zstd: streaming writes drain incompressible blocks before completing their callback',
    ignore: !available,
}, async () => {
    const input = Buffer.alloc(131072);
    let state = 42;
    for (let index = 0; index < input.length; index++) {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        input[index] = state >>> 24;
    }
    const encoder = createZstdCompress({ chunkSize: 64 });
    let produced = 0;
    let count = 0;
    encoder.on('data', (chunk: Buffer) => { produced += chunk.length; count++; });
    const output = collectOutput(encoder);
    await withTimeout(new Promise<void>((resolve, reject) => encoder.write(input, error => error ? reject(error) : resolve())), 20000);
    strictEqual(produced, 131081);
    strictEqual(count, 2049);
    encoder.end();
    deepStrictEqual(zstdDecompressSync(await withTimeout(output)), input);
});

Deno.test({
    name: 'zstd: dictionaries, checksums, pledges and trailing input retain Node errors',
    ignore: !available,
}, async () => {
    const dictionary = Buffer.from('native dictionary text repeated '.repeat(64));
    const input = Buffer.from('native dictionary text repeated '.repeat(100));
    const options = { dictionary, params: { [constants.ZSTD_c_checksumFlag]: 1 }, pledgedSrcSize: input.length };
    const frame = zstdCompressSync(input, options);
    deepStrictEqual(await decompress(frame, { dictionary }), input);
    const corrupt = Buffer.from(frame);
    corrupt[corrupt.length - 1] ^= 1;
    throws(() => zstdDecompressSync(corrupt, { dictionary }), { code: 'ZSTD_error_checksum_wrong', errno: 22 });
    const wrongSize = { code: 'ZSTD_error_srcSize_wrong', errno: 72 };
    throws(() => zstdCompressSync(input, { pledgedSrcSize: input.length + 1 }), wrongSize);
    await rejects(compress(input, { pledgedSrcSize: input.length - 1 }), wrongSize);
    const trailing = Buffer.concat([zstdCompressSync(input), Buffer.from('garbage')]);
    deepStrictEqual(zstdDecompressSync(trailing), input);
    await rejects(decompress(trailing, { rejectGarbageAfterEnd: true }), { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' });
    throws(() => createZstdCompress({ params: { 100: 3, '0100': 4 } }), { code: 'ERR_ZSTD_INVALID_PARAM' });
    const encoder = createZstdCompress({ params: { 100: -1, '0100': 4 } });
    const closed = new Promise<Error | null | undefined>(resolve => encoder.close(resolve));
    strictEqual((await withTimeout(closed))?.code, 'ERR_STREAM_PREMATURE_CLOSE');
});
