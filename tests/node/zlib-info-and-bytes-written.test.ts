import { ok, rejects, strictEqual, throws } from 'node:assert';
import * as zlib from 'node:zlib';
import { collectOutput } from '../_helpers/node-stream';

const IN = Buffer.from('hello hello hello hello hello hello');

type Info = { buffer: Buffer; engine: { bytesWritten: number; _handle: unknown } };

Deno.test('zlib: info:true returns {buffer, engine} from every one-shot', () => {
    const cases: Array<[string, Buffer, string]> = [
        ['gzipSync', IN, 'Gzip'],
        ['deflateSync', IN, 'Deflate'],
        ['deflateRawSync', IN, 'DeflateRaw'],
        ['gunzipSync', zlib.gzipSync(IN), 'Gunzip'],
        ['inflateSync', zlib.deflateSync(IN), 'Inflate'],
        ['inflateRawSync', zlib.deflateRawSync(IN), 'InflateRaw'],
        ['unzipSync', zlib.gzipSync(IN), 'Unzip'],
    ];
    for (const [fn, input, engineName] of cases) {
        const r = (zlib as unknown as Record<string, (b: Buffer, o: object) => Info>)[fn](input, { info: true });
        ok(Buffer.isBuffer(r.buffer), `${fn}: .buffer must be a Buffer`);
        strictEqual(r.engine.constructor.name, engineName, `${fn}: engine class`);
        // bytesWritten is the INPUT length, not the output length.
        strictEqual(r.engine.bytesWritten, input.length, `${fn}: engine.bytesWritten`);
        // Node releases the native handle on the returned engine.
        strictEqual(r.engine._handle, null, `${fn}: engine._handle must be null`);
        if (fn === 'gzipSync') {
            ok(r.buffer.length > 0 && r.buffer.length < IN.length, `compressed ${r.buffer.length}`);
            const decoded = zlib.gunzipSync(r.buffer, { info: true }) as unknown as Info;
            strictEqual(decoded.buffer.length, IN.length);
            strictEqual(decoded.buffer.toString(), IN.toString());
            strictEqual(decoded.engine.bytesWritten, r.buffer.length);
        }
    }
});

Deno.test('zlib: info absent or false still returns a bare Buffer', () => {
    ok(Buffer.isBuffer(zlib.gzipSync(IN)));
    ok(Buffer.isBuffer(zlib.gzipSync(IN, {})));
    ok(Buffer.isBuffer(zlib.gzipSync(IN, { info: false })));
    ok(Buffer.isBuffer(zlib.gunzipSync(zlib.gzipSync(IN), { info: false })));
});

Deno.test('zlib: info:true propagates through the async callback form', async () => {
    const r = await new Promise<Info>((resolve, reject) => {
        zlib.gzip(IN, { info: true }, (e: Error | null, v: unknown) => (e ? reject(e) : resolve(v as Info)));
    });
    strictEqual(r.engine.bytesWritten, 35);
    strictEqual(zlib.gunzipSync(r.buffer).toString(), IN.toString());
});

async function runStream(z: zlib.Gzip | zlib.Gunzip, chunks: Buffer[]): Promise<{ out: Buffer; written: number }> {
    const output = collectOutput(z);
    for (const chunk of chunks.slice(0, -1)) z.write(chunk);
    z.end(chunks[chunks.length - 1]);
    return { out: await output, written: z.bytesWritten };
}

Deno.test('zlib: stream bytesWritten counts input bytes and starts at 0', async () => {
    const gz = zlib.createGzip();
    strictEqual(gz.bytesWritten, 0, 'fresh stream must report 0, not undefined');
    // 10 + 20 + 5 = 35 bytes in, across three writes.
    const r = await runStream(gz, [Buffer.alloc(10), Buffer.alloc(20), Buffer.alloc(5)]);
    strictEqual(r.written, 35, 'compressor counts UNcompressed input');
    strictEqual(zlib.gunzipSync(r.out).length, 35);
});

Deno.test('zlib: decompressor bytesWritten counts compressed input bytes', async () => {
    const packed = zlib.gzipSync(IN);
    const gun = zlib.createGunzip();
    strictEqual(gun.bytesWritten, 0);
    // Split across a chunk boundary so the counter has to accumulate.
    const r = await runStream(gun, [packed.subarray(0, 10), packed.subarray(10)]);
    strictEqual(r.out.toString(), IN.toString());
    strictEqual(r.written, packed.length, 'decompressor counts COMPRESSED input');
});

const BIG = zlib.gzipSync(Buffer.alloc(100000, 0x61));

Deno.test('zlib: maxOutputLength applies to convenience methods', async () => {
    // Under the limit: fine.
    strictEqual(zlib.gunzipSync(BIG, { maxOutputLength: 100000 }).length, 100000);
    strictEqual(zlib.gunzipSync(BIG, { maxOutputLength: 100001 }).length, 100000);
    // Over the limit: RangeError with node's code and message.
    for (const max of [1, 100, 99999]) {
        throws(() => zlib.gunzipSync(BIG, { maxOutputLength: max }), {
            constructor: RangeError,
            code: 'ERR_BUFFER_TOO_LARGE',
            message: `Cannot create a Buffer larger than ${max} bytes`,
        });
    }
    for (const [encode, decode, decodeAsync] of [
        [zlib.gzipSync, zlib.gunzipSync, zlib.gunzip],
        [zlib.deflateSync, zlib.inflateSync, zlib.inflate],
        [zlib.deflateRawSync, zlib.inflateRawSync, zlib.inflateRaw],
    ] as const) {
        const wire = encode(Buffer.from('payload'));
        strictEqual(decode(wire, { maxOutputLength: NaN }).toString(), 'payload');
        strictEqual(decode(wire, { maxOutputLength: 7.5 }).toString(), 'payload');
        const limited = { code: 'ERR_BUFFER_TOO_LARGE', message: 'Cannot create a Buffer larger than 6.5 bytes' };
        throws(() => decode(wire, { maxOutputLength: 6.5 }), limited);
        await rejects(new Promise((resolve, reject) => {
            decodeAsync(wire, { maxOutputLength: 6.5 }, (error, output) => error ? reject(error) : resolve(output));
        }), limited);
    }
    const members = Buffer.concat([zlib.gzipSync('first'), zlib.gzipSync('second'), zlib.gzipSync('')]);
    for (const [decode, decodeAsync] of [[zlib.gunzipSync, zlib.gunzip], [zlib.unzipSync, zlib.unzip]] as const) {
        const exact = decode(members, { maxOutputLength: 11, info: true });
        strictEqual(exact.buffer.toString(), 'firstsecond');
        strictEqual(exact.engine.bytesWritten, members.byteLength);
        const limited = { code: 'ERR_BUFFER_TOO_LARGE', message: 'Cannot create a Buffer larger than 10 bytes' };
        throws(() => decode(members, { maxOutputLength: 10 }), limited);
        await rejects(new Promise((resolve, reject) => {
            decodeAsync(members, { maxOutputLength: 10 }, (error, output) => error ? reject(error) : resolve(output));
        }), limited);
    }
});
