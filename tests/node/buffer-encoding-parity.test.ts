import { strictEqual, throws, deepStrictEqual } from 'node:assert';
import { Buffer, isUtf8 } from 'node:buffer';

Deno.test('buffer: base64 and hex decode low bytes, skipping garbage or stopping at padding', () => {
    for (const [encoding, input, expected] of [
        ['base64', 'SGVs\ud83dbG8=', '48656c'],
        ['base64', 'SGVs㰽bG8=', '48656c'],
        ['base64', 'a\ud83dz', ''],
        ['base64', 'YWJj\ud83dZGVm', '616263'],
        ['base64url', 'SGVs\ud83dbG8=', '48656c'],
        ['hex', 'aabلb', 'aabd'],
        ['hex', 'لaabb', 'daab'],
        ['hex', 'ᝡaabb', 'aaab'],
        ['base64', 'QUJ*D', '414243'],
        ['base64', 'Q UJD', '414243'],
        ['base64', 'Q\nUJD', '414243'],
        ['base64', 'QU=JD', '41'],
        ['base64', '=QQ', ''],
        ['base64', 'QUJD=', '414243'],
        ['hex', '00gg', '00'],
        ['hex', 'deadBEEF', 'deadbeef'],
    ] as const) strictEqual(Buffer.from(input, encoding).toString('hex'), expected, encoding + ': ' + JSON.stringify(input));
    strictEqual(Buffer.byteLength('QUJD㰽', 'base64'), 3);
});

Deno.test('buffer: toString clamps negative and excessive byte offsets', () => {
    const buffer = Buffer.from('abcdef');
    const cases: [number, number, string][] = [
        [-1, 6, 'abcdef'], [0, 100, 'abcdef'], [100, 101, ''],
        [0, -1, ''], [-Infinity, Infinity, 'abcdef'], [Infinity, Infinity, ''],
        [1.9, 4.9, 'bcd'], [NaN, 3, 'abc'], [1, NaN, ''],
        [0, 2 ** 32 + 1, 'abcdef'], [2 ** 32, Infinity, ''],
    ];
    for (const [start, end, expected] of cases) {
        strictEqual(buffer.toString('utf8', start, end), expected, `${start}:${end}`);
    }
});

Deno.test('buffer: UTF-8 replacement handles invalid prefixes and preserves valid boundaries', () => {
    const cases: [number[], string][] = [
        [[0xff], '\ufffd'],
        [[0x80, 0x81, 0xbf], '\ufffd\ufffd\ufffd'],
        [[0xc0, 0x80], '\ufffd\ufffd'],
        [[0xe4, 0xbd], '\ufffd'],
        [[0xf0, 0x9f, 0x98], '\ufffd'],
        [[0x41, 0xe4, 0xbd, 0x42], 'A\ufffdB'],
        [[0xe0, 0x80, 0x80], '\ufffd\ufffd\ufffd'],
        [[0xe0, 0x9f, 0xbf], '\ufffd\ufffd\ufffd'],
        [[0xf0, 0x80, 0x80, 0x80], '\ufffd\ufffd\ufffd\ufffd'],
        [[0xf0, 0x8f, 0xbf, 0xbf], '\ufffd\ufffd\ufffd\ufffd'],
        [[0xe0, 0x80, 0x41], '\ufffd\ufffdA'],
        [[0xed, 0xa0, 0x80], '\ufffd\ufffd\ufffd'],
        [[0xf4, 0x90, 0x80, 0x80], '\ufffd\ufffd\ufffd\ufffd'],
        [[0xe0, 0xa0], '\ufffd'],
        [[0xf0, 0x90, 0x80], '\ufffd'],
        [[0xe4, 0xbd, 0x41], '\ufffdA'],
        [[0xe0, 0xa0, 0x80], '\u0800'],
        [[0xf0, 0x90, 0x80, 0x80], '\u{10000}'],
    ];
    for (const [bytes, expected] of cases) {
        const buffer = Buffer.from(bytes);
        strictEqual(buffer.toString('utf8'), expected, bytes.join(','));
        strictEqual(buffer.toString(), expected, bytes.join(','));
        strictEqual(Buffer.from([0x41, ...bytes, 0x42]).toString(), `A${expected}B`, bytes.join(','));
    }
});

Deno.test('buffer: writes clamp to capacity and preserve complete characters', () => {
    const cases: Array<[number, (buffer: Buffer) => number, number, string]> = [
        [12, buffer => buffer.write('ab', 0, 3, 'utf16le'), 2, '610055555555555555555555'],
        [12, buffer => buffer.write('abcd', 0, 7, 'utf16le'), 6, '610062006300555555555555'],
        [8, buffer => buffer.write('abc', 0, 5, 'ucs2'), 4, '6100620055555555'],
        [1, buffer => buffer.write('a', 'utf16le'), 0, '55'],
        [3, buffer => buffer.write('ab', 0, 'utf16le'), 2, '610055'],
        [2, buffer => buffer.write('a', 1, 'utf16le'), 0, '5555'],
        [10, buffer => buffer.write('你好', 0, 4, 'utf8'), 3, 'e4bda055555555555555'],
        [10, buffer => buffer.write('你好', 0, 2, 'utf8'), 0, '55555555555555555555'],
        [8, buffer => buffer.write('aabbcc', 0, 2, 'hex'), 2, 'aabb555555555555'],
    ];
    for (const [capacity, write, written, hex] of cases) {
        const buffer = Buffer.alloc(capacity, 0x55);
        strictEqual(write(buffer), written);
        strictEqual(buffer.toString('hex'), hex);
    }
});

Deno.test('buffer: BigInt writers reject other types without writing', () => {
    for (const method of ['writeBigUInt64LE', 'writeBigUInt64BE',
                          'writeBigInt64LE', 'writeBigInt64BE'] as const) {
        const b = Buffer.alloc(16);
        for (const [value, expected, label] of [
            ['1', { name: 'TypeError', message: 'Cannot mix BigInt and other types, use explicit conversions' }, 'string'],
            [1, { name: 'TypeError' }, 'number'],
        ] as const) {
            throws(() => (b[method] as (v: unknown, o: number) => number)(value, 0), expected,
                `${method} must reject a ${label}`);
        }
        strictEqual(b.toString('hex'), '0'.repeat(32), `${method} must not write`);
    }
});

Deno.test('buffer: BigInt writers validate the offset before the value type', () => {
    const b = Buffer.alloc(16);
    throws(() => (b.writeBigUInt64LE as (v: unknown, o: unknown) => number)('1', null), {
        code: 'ERR_INVALID_ARG_TYPE',
    });
    throws(() => b.writeBigUInt64LE(18446744073709551616n, 0), {
        code: 'ERR_OUT_OF_RANGE',
        message: 'The value of "value" is out of range. It must be >= 0n and < 2n ** 64n. Received 18_446_744_073_709_551_616n',
    });
    throws(() => b.writeBigUInt64LE(-4294967297n, 0), {
        code: 'ERR_OUT_OF_RANGE',
        message: 'The value of "value" is out of range. It must be >= 0n and < 2n ** 64n. Received -4_294_967_297n',
    });
    strictEqual(b.writeBigUInt64LE(1n, 0), 8);
    strictEqual(b.readBigUInt64LE(0), 1n);
});

Deno.test('buffer: integer writers preserve offset/value validation order', () => {
    const b = Buffer.alloc(8);
    const cases: Array<[string, number, string, string]> = [
        ['writeUInt8', 256, 'ERR_INVALID_ARG_TYPE', 'offset type wins'],
        ['writeInt8', 255, 'ERR_INVALID_ARG_TYPE', 'offset type wins'],
        ['writeUInt16LE', 65536, 'ERR_OUT_OF_RANGE', 'value range wins'],
        ['writeUInt32LE', 4294967296, 'ERR_OUT_OF_RANGE', 'value range wins'],
        ['writeInt16BE', 32768, 'ERR_OUT_OF_RANGE', 'value range wins'],
    ];
    for (const [method, value, code, precedence] of cases) {
        throws(() => (b[method as keyof Buffer] as (v: number, o: unknown) => number)(value, null),
            { code }, `${method}: ${precedence}`);
    }
    throws(() => b.writeUInt8(256, 0), { code: 'ERR_OUT_OF_RANGE' });
});

Deno.test('buffer: variable-width reads — undefined offset outranks a bad byteLength', () => {
    const b = Buffer.alloc(8);
    const cases: Array<[unknown, number, string, string]> = [
        [undefined, 0, 'ERR_INVALID_ARG_TYPE', 'undefined offset wins'],
        [null, 0, 'ERR_OUT_OF_RANGE', 'null offset loses to byteLength'],
        [{}, 7, 'ERR_OUT_OF_RANGE', 'object offset loses to byteLength'],
        [null, 3, 'ERR_INVALID_ARG_TYPE', 'null offset with valid byteLength'],
    ];
    for (const method of ['readUIntLE', 'readUIntBE', 'readIntLE', 'readIntBE'] as const) {
        for (const [offset, byteLength, code, precedence] of cases) {
            throws(() => (b[method] as (o: unknown, bl: number) => number)(offset, byteLength),
                { code }, `${method}: ${precedence}`);
        }
    }
});

Deno.test('buffer: isUtf8 rejects a non-buffer with ERR_INVALID_ARG_TYPE', () => {
    throws(() => (isUtf8 as (i: unknown) => boolean)('abc'), {
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_TYPE',
    });
});

Deno.test('buffer: lone surrogates in a JS string encode as U+FFFD', () => {
    strictEqual(Buffer.from('\ud83d', 'utf8').toString('hex'), 'efbfbd');
    strictEqual(Buffer.from('a\ud83db', 'utf8').toString('hex'), '61efbfbd62');
    strictEqual(Buffer.from('\u{1f600}', 'utf8').toString('hex'), 'f09f9880');
});

Deno.test('buffer: small allocations do not alias each other', () => {
    const buffers = Array.from({ length: 200 }, (_, index) => Buffer.allocUnsafe(8).fill(index));
    for (const [index, buffer] of buffers.entries()) {
        strictEqual(buffer.every(byte => byte === index), true, 'overlap at buffer ' + index);
    }
    strictEqual(Buffer.allocUnsafe(8).subarray(0, 999).length, 8);
});

Deno.test('buffer: overlapping copy has memmove semantics', () => {
    const a = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
    a.copy(a, 2, 0, 6);
    deepStrictEqual(Array.from(a), [0, 1, 0, 1, 2, 3, 4, 5], 'forward overlap');
    const b = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
    b.copy(b, 0, 2, 8);
    deepStrictEqual(Array.from(b), [2, 3, 4, 5, 6, 7, 6, 7], 'backward overlap');
});
