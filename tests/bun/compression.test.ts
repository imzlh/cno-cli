import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { runInNewContext } from 'node:vm';
import {
    deflateSync,
    gunzipSync,
    gzipSync,
    inflateSync,
    zstdCompress,
    zstdCompressSync,
    zstdDecompress,
    zstdDecompressSync,
} from 'bun';

const decoder = new TextDecoder();

Deno.test('bun: deflateSync uses raw DEFLATE and gzip output is deterministic', () => {
    const deflated = deflateSync('hello');
    strictEqual(Buffer.from(deflated).toString('hex'), 'cb48cdc9c90700');
    const gzip = gzipSync('hello');
    deepStrictEqual(gzip, gzipSync('hello'));
    strictEqual(Buffer.from(gzip.subarray(0, 9)).toString('hex'), '1f8b08000000000000');
    strictEqual(gzip[9], { linux: 3, darwin: 19, windows: 10 }[Deno.build.os]);
    strictEqual(Buffer.from(gzip.subarray(10)).toString('hex'), 'cb48cdc9c9070086a6103605000000');
    strictEqual(
        Buffer.from(gzipSync('hello', { library: 'libdeflate' })).toString('hex'),
        '1f8b08000000000000ffcb48cdc9c9070086a6103605000000',
    );
});

Deno.test('bun: compression consumes only the selected ArrayBufferView bytes', () => {
    const text = new TextEncoder().encode('view-offset-payload');
    const backing = new Uint8Array(text.byteLength + 12);
    backing.fill(0xee);
    backing.set(text, 5);

    const bytes = backing.subarray(5, 5 + text.byteLength);
    const dataView = new DataView(backing.buffer, 5, text.byteLength);
    const words = new Uint16Array(backing.buffer, 6, 4);

    strictEqual(decoder.decode(gunzipSync(gzipSync(bytes))), 'view-offset-payload');
    strictEqual(decoder.decode(gunzipSync(gzipSync(dataView as unknown as Uint8Array))), 'view-offset-payload');
    deepStrictEqual(
        Array.from(inflateSync(deflateSync(words as unknown as Uint8Array))),
        Array.from(new Uint8Array(words.buffer, words.byteOffset, words.byteLength)),
    );

    const packed = gzipSync(bytes);
    const packedBacking = new Uint8Array(packed.byteLength + 9);
    packedBacking.fill(0xcc);
    packedBacking.set(packed, 4);
    strictEqual(
        decoder.decode(gunzipSync(new DataView(packedBacking.buffer, 4, packed.byteLength) as unknown as Uint8Array)),
        'view-offset-payload',
    );

    const shadowed = new Uint8Array(backing.buffer, 5, text.byteLength);
    Object.defineProperties(shadowed, {
        buffer: { value: new Uint8Array([98, 97, 100]).buffer },
        byteOffset: { value: 0 },
        byteLength: { value: 3 },
    });
    strictEqual(decoder.decode(gunzipSync(gzipSync(shadowed))), 'view-offset-payload');
});

Deno.test('bun: compression accepts shared buffers and rejects forged buffer shapes', () => {
    const rawShared = new SharedArrayBuffer(5);
    new Uint8Array(rawShared).set([104, 101, 108, 108, 111]);
    const shared = new SharedArrayBuffer(9);
    new Uint8Array(shared).set([0xee, 0xee, 104, 101, 108, 108, 111, 0xee, 0xee]);
    strictEqual(decoder.decode(gunzipSync(gzipSync(rawShared as unknown as ArrayBuffer))), 'hello');
    strictEqual(decoder.decode(gunzipSync(gzipSync(new Uint8Array(shared, 2, 5)))), 'hello');
    strictEqual(
        decoder.decode(gunzipSync(gzipSync(new DataView(shared, 2, 5) as unknown as Uint8Array))),
        'hello',
    );

    for (const fake of [
        { [Symbol.toStringTag]: 'ArrayBuffer' },
        { [Symbol.toStringTag]: 'SharedArrayBuffer' },
        { buffer: new ArrayBuffer(1), byteOffset: 0, byteLength: 1 },
    ]) {
        throws(() => gzipSync(fake as never), (error: Error & { code?: string }) =>
            error.name === 'TypeError' && error.code === 'ERR_INVALID_ARG_TYPE');
    }
});

Deno.test('bun: compression accepts cross-realm buffers and view windows', () => {
    const foreign = runInNewContext(`(() => {
        const buffer = new ArrayBuffer(7);
        new Uint8Array(buffer).set([0, 104, 101, 108, 108, 111, 0]);
        return { buffer, typed: new Uint8Array(buffer, 1, 5), data: new DataView(buffer, 1, 5) };
    })()`);
    strictEqual(decoder.decode(gunzipSync(gzipSync(foreign.typed))), 'hello');
    strictEqual(decoder.decode(gunzipSync(gzipSync(foreign.data as never))), 'hello');
    strictEqual(gunzipSync(gzipSync(foreign.buffer)).byteLength, 7);
});

Deno.test('bun: compression captures binary input after option coercion', () => {
    const backing = new ArrayBuffer(5);
    new Uint8Array(backing).set([104, 101, 108, 108, 111]);
    const compressed = gzipSync(new DataView(backing) as unknown as Uint8Array, {
        get level() {
            structuredClone(backing, { transfer: [backing] });
            return 6;
        },
    });
    strictEqual(gunzipSync(compressed).byteLength, 0);

    const shared = new SharedArrayBuffer(5);
    new Uint8Array(shared).set([104, 101, 108, 108, 111]);
    const changed = gzipSync(shared as unknown as ArrayBuffer, {
        get level() {
            new Uint8Array(shared).set([119, 111, 114, 108, 100]);
            return 6;
        },
    });
    strictEqual(decoder.decode(gunzipSync(changed)), 'world');
});

Deno.test('bun: compression levels, memory level, and strategy reach zlib', () => {
    const input = 'compressible '.repeat(200);
    const bytes = new TextEncoder().encode(input);
    const stored = gzipSync(bytes, { level: 0 });
    const compressed = gzipSync(bytes, { level: 9, memLevel: 9, strategy: 0 });

    ok(stored.byteLength > compressed.byteLength);
    strictEqual(decoder.decode(gunzipSync(stored)), input);
    strictEqual(decoder.decode(gunzipSync(compressed)), input);
    strictEqual(decoder.decode(inflateSync(deflateSync(bytes))), input);
    // Bun truncates level rather than applying the strict integer validation
    // used for memLevel and strategy.
    deepStrictEqual(gzipSync(input, { level: 1.9 }), gzipSync(input, { level: 1 }));
    strictEqual(decoder.decode(inflateSync(deflateSync(input, { library: 'libdeflate', level: 12 }))), input);
});

Deno.test('bun: compression validates options with Bun-compatible errors', () => {
    throws(() => gzipSync('x', null as never), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
    throws(() => gzipSync('x', { memLevel: 0 } as never), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
    throws(() => gzipSync('x', { memLevel: 1.5 } as never), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
    throws(() => gzipSync('x', { strategy: 1n } as never), {
        name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
        message: 'The "ZlibCompressionOptions.strategy" property must be of type number. Received type bigint (1n)',
    });
    throws(() => deflateSync('x', { strategy: 5 } as never), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
    throws(
        () => gzipSync('x', { library: 'libdeflate', memLevel: 0 } as never),
        { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' },
    );
    throws(() => gzipSync('x', { library: 'unknown' } as never), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
    deepStrictEqual(gzipSync('x', { library: new String('zlib') } as never), gzipSync('x'));
    deepStrictEqual(gzipSync(new String('x') as never), gzipSync('x'));
    throws(() => gzipSync('x', { level: 10 } as never), /Zlib error: Invalid argument/);
    throws(
        () => gzipSync('x', { library: 'libdeflate', level: 13 } as never),
        /Compression level must be between 0 and 12/,
    );
    throws(() => gzipSync('x', { windowBits: Symbol('bits') } as never), /convert symbol to number/i);
    throws(() => gunzipSync(gzipSync('x'), { strategy: Symbol('strategy') } as never), /convert symbol to number/i);
});

Deno.test('bun: decompression helpers read and convert options in declaration order', () => {
    const decompressionEvents: string[] = [];
    const numeric = (name: string, value: number) => ({
        valueOf() { decompressionEvents.push(`coerce ${name}`); return value; },
    });
    gunzipSync(gzipSync('x'), {
        get windowBits() { decompressionEvents.push('get windowBits'); return numeric('windowBits', 31) as never; },
        get level() { decompressionEvents.push('get level'); return numeric('level', 1) as never; },
        get memLevel() { decompressionEvents.push('get memLevel'); return numeric('memLevel', 1) as never; },
        get strategy() { decompressionEvents.push('get strategy'); return numeric('strategy', 1) as never; },
        get library() { decompressionEvents.push('get library'); return 'zlib'; },
    });
    deepStrictEqual(decompressionEvents, [
        'get windowBits', 'coerce windowBits', 'get level', 'coerce level',
        'get memLevel', 'coerce memLevel', 'get strategy', 'coerce strategy',
        'get library',
    ]);

    const abruptEvents: string[] = [];
    throws(() => gunzipSync(gzipSync('x'), {
        get level() {
            abruptEvents.push('get level');
            return { valueOf() { abruptEvents.push('coerce level'); throw new Error('level conversion'); } } as never;
        },
        get memLevel() { abruptEvents.push('get memLevel'); return 1; },
    }), /level conversion/);
    deepStrictEqual(abruptEvents, ['get level', 'coerce level']);
});

Deno.test('bun: compression option conversion uses captured numeric intrinsics', () => {
    const OriginalNumber = Number;
    const OriginalString = String;
    const numberIsNaN = Number.isNaN;
    const numberIsInteger = Number.isInteger;
    const mathTrunc = Math.trunc;
    const mathMax = Math.max;
    const mathMin = Math.min;
    const objectIs = Object.is;
    const packed = gzipSync('x');
    const zstdAvailable = !!import.meta.use('zstd');
    let compressionWindowCalls = 0;
    let levelCalls = 0;
    let decompressionWindowCalls = 0;
    const events: string[] = [];
    try {
        globalThis.Number = (() => { throw new Error('replacement Number called'); }) as unknown as NumberConstructor;
        globalThis.String = (() => { throw new Error('replacement String called'); }) as unknown as StringConstructor;
        OriginalNumber.isNaN = () => { throw new Error('replacement Number.isNaN called'); };
        OriginalNumber.isInteger = () => { throw new Error('replacement Number.isInteger called'); };
        Math.trunc = () => { throw new Error('replacement Math.trunc called'); };
        Math.max = () => { throw new Error('replacement Math.max called'); };
        Math.min = () => { throw new Error('replacement Math.min called'); };
        Object.is = () => { throw new Error('replacement Object.is called'); };

        const compressed = gzipSync('x', {
            get windowBits() {
                events.push('get windowBits');
                return { valueOf() { compressionWindowCalls++; events.push('coerce windowBits'); return 15; } } as never;
            },
            get library() { events.push('get library'); return 'libdeflate'; },
            get level() {
                events.push('get level');
                return { valueOf() { levelCalls++; events.push('coerce level'); return 12; } } as never;
            },
            get memLevel() { events.push('get memLevel'); return 8; },
            get strategy() { events.push('get strategy'); return 0; },
        });
        if (decoder.decode(gunzipSync(compressed)) !== 'x') throw new Error('compressed result mismatch');
        if (zstdAvailable && decoder.decode(zstdDecompressSync(zstdCompressSync('x', { level: 3.9 }))) !== 'x') {
            throw new Error('zstd result mismatch');
        }
        if (decoder.decode(gunzipSync(packed, {
            windowBits: { valueOf() { decompressionWindowCalls++; return 31.9; } } as never,
        })) !== 'x') throw new Error('decompressed result mismatch');
        const expectedEvents = [
            'get windowBits', 'coerce windowBits', 'get library', 'get level',
            'coerce level', 'get memLevel', 'get strategy',
        ];
        if (events.length !== expectedEvents.length || events.some((event, index) => event !== expectedEvents[index])) {
            throw new Error(`option order mismatch: ${events.join(',')}`);
        }
        if (compressionWindowCalls !== 1 || levelCalls !== 1 || decompressionWindowCalls !== 1) {
            throw new Error('option coercion count mismatch');
        }
        throws(
            () => gzipSync('x', { memLevel: false } as never),
            (error: Error & { code?: string }) => error.name === 'TypeError'
                && error.message === 'The "ZlibCompressionOptions.memLevel" property must be of type number. Received type boolean (false)'
                && error.code === 'ERR_INVALID_ARG_TYPE',
        );
        throws(
            () => gzipSync('x', { memLevel: -0 } as never),
            (error: Error & { code?: string }) => error.name === 'RangeError'
                && error.message === 'The value of "ZlibCompressionOptions.memLevel" is out of range. It must be >= 1 && <= 9. Received -0'
                && error.code === 'ERR_OUT_OF_RANGE',
        );
    } finally {
        OriginalNumber.isNaN = numberIsNaN;
        OriginalNumber.isInteger = numberIsInteger;
        Math.trunc = mathTrunc;
        Math.max = mathMax;
        Math.min = mathMin;
        Object.is = objectIs;
        globalThis.Number = OriginalNumber;
        globalThis.String = OriginalString;
    }
});

Deno.test('bun: compression rejects invalid input and incomplete streams', () => {
    throws(() => gzipSync(undefined as never), {
        name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
        message: 'data must be a string, ArrayBuffer or ArrayBufferView',
    });

    for (const [compress, decompress] of [[gzipSync, gunzipSync], [deflateSync, inflateSync]] as const) {
        const packed = compress('must have a complete trailer');
        for (const input of [new Uint8Array(), packed.subarray(0, -1)]) {
            throws(() => decompress(input), /Zlib returned an error/);
        }
    }
});

Deno.test('bun: decompression stops after the first stream and ignores trailing bytes', () => {
    for (const [compress, decompress] of [[gzipSync, gunzipSync], [deflateSync, inflateSync]] as const) {
        const first = compress('first');
        const second = compress('second');
        const joined = new Uint8Array(first.length + second.length + 3);
        joined.set(first);
        joined.set(second, first.length);
        joined.set([1, 2, 3], first.length + second.length);
        strictEqual(decoder.decode(decompress(joined)), 'first');
    }
});

Deno.test('bun: zstd validates input and level before starting asynchronous work', () => {
    const invalid = { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' };
    for (const operation of [zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync]) {
        throws(() => operation({} as never), {
            ...invalid, message: 'data must be a string, ArrayBuffer or ArrayBufferView',
        });
    }
    for (const compress of [zstdCompressSync, zstdCompress]) {
        throws(() => compress('text', null as never), {
            ...invalid, message: 'ZstdCompressionOptions must be an object',
        });
        for (const level of [0, 23, NaN, Infinity, 2 ** 32 + 1]) {
            throws(() => compress('text', { level }), {
                ...invalid, message: 'Compression level must be between 1 and 22',
            });
        }
        throws(() => compress('text', { level: Object(Symbol('invalid')) }), {
            name: 'TypeError', message: 'Cannot convert a symbol to a number',
        });
        const failure = new Error('option getter');
        throws(() => compress('text', { get level(): number { throw failure; } }), error => error === failure);
    }
});

Deno.test('bun: zstd sync and async APIs interoperate across frame and view boundaries', async () => {
    if (!import.meta.use('zstd')) {
        const unavailable = { code: 'ERR_ZSTD', message: /not supported/i };
        for (const input of ['abc', new Uint8Array()]) {
            throws(() => zstdCompressSync(input), unavailable);
            throws(() => zstdDecompressSync(input), unavailable);
            await rejects(zstdCompress(input), unavailable);
            await rejects(zstdDecompress(input), unavailable);
        }
        return;
    }
    const backing = Buffer.from('!xyz?');
    const view = new DataView(backing.buffer, backing.byteOffset + 1, 3);
    const first = zstdCompressSync(view as never, {
        get level() {
            backing.write('abc', 1);
            return 22.9;
        },
    });
    ok(Buffer.isBuffer(first));
    strictEqual(first.toString('hex'), '28b52ffd2003190000616263');
    strictEqual((await zstdCompress('')).toString('hex'), '28b52ffd2000010000');
    strictEqual(zstdDecompressSync('').length, 0);
    strictEqual((await zstdDecompress(new ArrayBuffer(0))).length, 0);

    const payload = '跨界🌐'.repeat(32768) + Array.from({ length: 512 }, (_, index) => index * index % 251).join('/');
    const boxed = Object.assign(new String('unused'), { toString: () => payload });
    const second = await zstdCompress(boxed as never, { level: '3' as never });
    ok(Buffer.isBuffer(second));
    deepStrictEqual(second, zstdCompressSync(payload));
    ok(!second.equals(zstdCompressSync(payload, { level: 1 })));
    const skipped = Buffer.from('502a4d1803000000aabbcc', 'hex');
    const frames = Buffer.concat([first, skipped, second]);
    const decoded = await zstdDecompress(frames);
    ok(Buffer.isBuffer(decoded));
    strictEqual(decoded.toString(), 'abc' + payload);
    deepStrictEqual(zstdDecompressSync(frames), decoded);

    const malformed = { name: 'Error', code: 'ERR_ZSTD', message: 'Decompression failed: InvalidZstdData' };
    for (const input of [frames.subarray(0, -1), Buffer.concat([first, Buffer.of(0)]), 'bad']) {
        throws(() => zstdDecompressSync(input), malformed);
        await rejects(zstdDecompress(input), malformed);
    }
});
