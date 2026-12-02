import { strictEqual } from 'node:assert';
import { StringDecoder } from 'node:string_decoder';

Deno.test('string_decoder: write decodes supported encodings and defaults to utf8', () => {
    const cases: Array<[BufferEncoding | undefined, Buffer, string]> = [
        ['utf8', Buffer.from('hello'), 'hello'],
        [undefined, Buffer.from('hi'), 'hi'],
        ['utf8', Buffer.from([0xEF, 0xBB, 0xBF, 0x68, 0x69]), '\uFEFFhi'],
        ['latin1', Buffer.from([0xE9]), 'é'],
        ['hex', Buffer.from('68656c6c6f', 'hex'), '68656c6c6f'],
        ['ascii', Buffer.from('abc'), 'abc'],
    ];
    for (const [encoding, input, expected] of cases) {
        strictEqual(new StringDecoder(encoding).write(input), expected, `${encoding ?? 'default'} ${input.toString('hex')}`);
    }
});

// --- 2. end flushes remaining bytes ----------------------------------------

Deno.test('string_decoder: end flushes', () => {
    const d = new StringDecoder('utf8');
    d.write(Buffer.from('hel'));
    const out = d.end(Buffer.from('lo'));
    strictEqual(out, 'lo');
});

// --- 3. multi-byte utf8 split across writes is reassembled -----------------

Deno.test('string_decoder: split multi-byte utf8 reassembled', () => {
    const d = new StringDecoder('utf8');
    // 'é' = 0xC3 0xA9; split across two writes
    const b1 = Buffer.from([0xc3]);
    const b2 = Buffer.from([0xa9]);
    const partial = d.write(b1);
    strictEqual(partial, '', 'incomplete multibyte must not emit');
    const rest = d.write(b2);
    strictEqual(rest, 'é');
});

// --- 9. multiple writes then end ------------------------------------------

Deno.test('string_decoder: multiple writes then end', () => {
    const d = new StringDecoder('utf8');
    let s = '';
    s += d.write(Buffer.from('a'));
    s += d.write(Buffer.from('b'));
    s += d.write(Buffer.from('c'));
    s += d.end();
    strictEqual(s, 'abc');
});

// --- 12. decoder can be reused after end -----------------------------------

Deno.test('string_decoder: write works again after end resets decoder state', () => {
    const d = new StringDecoder('utf8');
    d.write(Buffer.from('a'));
    strictEqual(d.end(), '');
    strictEqual(d.write(Buffer.from('b')), 'b');
});

// --- 13. hex end with final buffer returns hex text -------------------------

Deno.test('string_decoder: hex end with buffer encodes final bytes as hex', () => {
    const d = new StringDecoder('hex');
    strictEqual(d.end(Buffer.from('ab')), '6162');
});

Deno.test('string_decoder: base64 emits only complete triplets across writes', () => {
    const d = new StringDecoder('base64');
    strictEqual(d.write(Buffer.from('f')), '');
    strictEqual(d.write(Buffer.from('oo')), 'Zm9v');
    strictEqual(d.write(Buffer.from('ba')), '');
    strictEqual(d.write(Buffer.from('r')), 'YmFy');
    strictEqual(d.end(), '');
});

Deno.test('string_decoder upstream: incomplete byte sequences match Node output', () => {
    const cases: Array<[encoding: BufferEncoding, chunks: Array<[expected: string, input: Buffer]>, end: string]> = [
        ['utf8', [['', Buffer.from('E1', 'hex')]], '\ufffd'],
        ['utf8', [['', Buffer.from('E18B', 'hex')]], '\ufffd'],
        ['utf8', [['\ufffd', Buffer.from('\ufffd')]], ''],
        ['utf8', [['\ufffd', Buffer.from('EFBFBDE2', 'hex')]], '\ufffd'],
        ['utf8', [['', Buffer.from('F1', 'hex')], ['\ufffdA', Buffer.from('41F2', 'hex')]], '\ufffd'],
        ['base64', [['', Buffer.from('hi')]], 'aGk='],
        ['base64', [['', Buffer.from('E18B', 'hex')]], '4Ys='],
        ['base64', [['77+9', Buffer.from('EFBFBDE2', 'hex')]], '4g=='],
        ['hex', [['efbfbde2', Buffer.from('EFBFBDE2', 'hex')]], ''],
        ['base64url', [['', Buffer.from('E1', 'hex')]], '4Q'],
        ['base64url', [['77-9', Buffer.from('\ufffd')]], ''],
        ['base64url', [['77-9', Buffer.from('EFBFBDE2', 'hex')]], '4g'],
        ['base64url', [['', Buffer.from('F1', 'hex')], ['8UHy', Buffer.from('41F2', 'hex')]], ''],
    ];

    for (const [encoding, chunks, end] of cases) {
        const decoder = new StringDecoder(encoding);
        for (const [expected, chunk] of chunks) {
            strictEqual(decoder.write(chunk), expected);
        }
        strictEqual(decoder.end(), end);
    }
});

Deno.test('string_decoder: utf16le split code units are reassembled across writes', () => {
    const d = new StringDecoder('utf16le');
    const bytes = Buffer.from('A🙂B', 'utf16le');
    strictEqual(d.write(bytes.subarray(0, 3)), 'A');
    strictEqual(d.write(bytes.subarray(3, 7)), '🙂');
    strictEqual(d.end(bytes.subarray(7)), 'B');
});

Deno.test('string_decoder: constructor can initialize subclass-style instances', () => {
    function LegacyDecoder(this: any) {
        StringDecoder.call(this, 'utf8');
    }
    LegacyDecoder.prototype = Object.create(StringDecoder.prototype);
    LegacyDecoder.prototype.constructor = LegacyDecoder;

    const decoder = new (LegacyDecoder as any)() as StringDecoder;
    strictEqual(decoder.write(Buffer.from([0xe4, 0xb8])), '');
    strictEqual(decoder.end(Buffer.from([0xad])), '中');
});
