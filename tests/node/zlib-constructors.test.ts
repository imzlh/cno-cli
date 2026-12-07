import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import * as zlib from 'node:zlib';
import { collectOutput } from '../_helpers/node-stream';

const codecs = [
    ['Deflate', zlib.Deflate, zlib.createDeflate],
    ['Inflate', zlib.Inflate, zlib.createInflate],
    ['Gzip', zlib.Gzip, zlib.createGzip],
    ['Gunzip', zlib.Gunzip, zlib.createGunzip],
    ['DeflateRaw', zlib.DeflateRaw, zlib.createDeflateRaw],
    ['InflateRaw', zlib.InflateRaw, zlib.createInflateRaw],
    ['Unzip', zlib.Unzip, zlib.createUnzip],
] as const;

Deno.test('zlib: every constructor supports new, calls, factories and subclasses', async () => {
    for (const [name, Constructor, create] of codecs) {
        class Derived extends Constructor {}
        const receiver = Object.create(Constructor.prototype);
        Reflect.apply(Constructor, receiver, []);
        const derived = new Derived();
        const streams = [new Constructor(), Reflect.apply(Constructor, undefined, []), create(), receiver, derived];
        try {
            for (const stream of streams) {
                ok(stream instanceof Constructor, name);
                strictEqual(stream.bytesWritten, 0, name);
                strictEqual(stream.destroyed, false, name);
            }
            strictEqual(Object.getPrototypeOf(derived), Derived.prototype);
            strictEqual(derived.constructor, Derived);
        } finally {
            await Promise.all(streams.map(stream => new Promise<void>(resolve => stream.close(resolve))));
        }
        for (const stream of streams) strictEqual(stream.destroyed, true, name);
    }
});

Deno.test('zlib: every constructor validates options before initializing a receiver', () => {
    for (const [name, Constructor, create] of codecs) {
        const options = { level: 100 };
        throws(() => new Constructor(options), RangeError, name);
        throws(() => create(options), RangeError, name);
        const receiver = Object.create(Constructor.prototype);
        throws(() => Reflect.apply(Constructor, receiver, [options]), RangeError, name);
        strictEqual(Object.hasOwn(receiver, '_handle'), false, name);
        strictEqual(Object.hasOwn(receiver, '_readableState'), false, name);
    }
});

Deno.test('zlib: codec instances keep independent state and ignore stream output limits', async () => {
    for (const [name, Constructor] of codecs) {
        const compressor = name === 'Deflate' || name === 'Gzip' || name === 'DeflateRaw';
        const plain = Buffer.from('independent codec state '.repeat(100));
        const input = compressor ? plain
            : name === 'Inflate' ? zlib.deflateSync(new Uint8Array(plain))
            : name === 'InflateRaw' ? zlib.deflateRawSync(new Uint8Array(plain))
            : zlib.gzipSync(new Uint8Array(plain));
        ok(Buffer.isBuffer(input), name);
        const idle = new Constructor();
        const active = new Constructor({ maxOutputLength: 1 });
        try {
            const done = collectOutput(active);
            active.write(input.subarray(0, 5));
            active.end(input.subarray(5));
            const output = await done;
            strictEqual(active.bytesWritten, input.byteLength, name);
            strictEqual(idle.bytesWritten, 0, name);
            const decoded = name === 'Deflate' ? zlib.inflateSync(output)
                : name === 'DeflateRaw' ? zlib.inflateRawSync(output)
                : name === 'Gzip' ? zlib.gunzipSync(output) : output;
            deepStrictEqual(decoded, plain, name);
        } finally {
            idle.close();
            active.close();
        }
    }
});
