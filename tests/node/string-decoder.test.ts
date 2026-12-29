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

Deno.test('string_decoder: end flushes final utf8 and hex bytes and resets decoder state', () => {
    const d = new StringDecoder('utf8');
    d.write(Buffer.from('hel'));
    strictEqual(d.end(Buffer.from('lo')), 'lo');
    d.write(Buffer.from('a'));
    strictEqual(d.end(), '');
    strictEqual(d.write(Buffer.from('b')), 'b');
    strictEqual(new StringDecoder('hex').end(Buffer.from('ab')), '6162');
});

Deno.test('string_decoder: incremental writes and incomplete byte sequences match Node output', () => {
    const cases: Array<[encoding: BufferEncoding, chunks: Array<[expected: string, input: Buffer]>, end: string]> = [
        // 'é' = 0xC3 0xA9; split across two writes
        ['utf8', [['', Buffer.from([0xc3])], ['é', Buffer.from([0xa9])]], ''],
        ['base64', [['', Buffer.from('f')], ['Zm9v', Buffer.from('oo')], ['', Buffer.from('ba')], ['YmFy', Buffer.from('r')]], ''],
        ['utf8', [['', Buffer.from('E1', 'hex')]], '\ufffd'],
        ['utf8', [['', Buffer.from('E18B', 'hex')]], '\ufffd'],
        ['utf8', [['\ufffd', Buffer.from('\ufffd')]], ''],
        ['utf8', [['\ufffd', Buffer.from('EFBFBDE2', 'hex')]], '\ufffd'],
        ['utf8', [['', Buffer.from('F1', 'hex')], ['\ufffdA', Buffer.from('41F2', 'hex')]], '\ufffd'],
        ['utf8', [['', Buffer.from('C0', 'hex')], ['\ufffd\ufffd', Buffer.from('80', 'hex')]], ''],
        ['utf8', [['', Buffer.from('EDA0', 'hex')], ['\ufffd\ufffdA', Buffer.from('41', 'hex')]], ''],
        ['utf8', [['', Buffer.from('F5', 'hex')], ['', Buffer.from('8080', 'hex')]], '\ufffd\ufffd\ufffd'],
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

Deno.test('string_decoder: pending bytes survive reuse of the input buffer', () => {
    for (const [encoding, first, prefix, second, suffix] of [
        ['utf8', '41c3', 'A', 'a9', 'é'],
        ['utf16le', '41003dd8', 'A', '42de', '🙂'],
        ['base64', '61626366', 'YWJj', '6f6f', 'Zm9v'],
        ['base64url', '616263fbff', 'YWJj', 'ff', '-___'],
    ] as const) {
        const decoder = new StringDecoder(encoding);
        const chunk = Buffer.from(first, 'hex');
        strictEqual(decoder.write(chunk), prefix, encoding);
        chunk.fill(0);
        strictEqual(decoder.end(Buffer.from(second, 'hex')), suffix, encoding);
    }
});

Deno.test('string_decoder: utf16le split code units are reassembled across writes', () => {
    const decoder = new StringDecoder('utf16le');
    const bytes = Buffer.from('A🙂B', 'utf16le');
    strictEqual(decoder.write(bytes.subarray(0, 3)), 'A');
    strictEqual(decoder.write(bytes.subarray(3, 7)), '🙂');
    strictEqual(decoder.end(bytes.subarray(7)), 'B');

    strictEqual(decoder.write(bytes.subarray(0, 5)), 'A\ud83d');
    strictEqual(decoder.lastTotal, 2);
    strictEqual(decoder.end(bytes.subarray(5)), '\ude42B');

    const pending = decoder.lastChar;
    strictEqual(decoder.write(bytes.subarray(0, 4)), 'A');
    strictEqual(decoder.write(bytes.subarray(4, 5)), '');
    strictEqual(decoder.lastTotal, 4);
    strictEqual(decoder.lastNeed, 1);
    strictEqual(pending.toString('hex', 0, 3), '3dd842');
    strictEqual(decoder.end(bytes.subarray(5)), '🙂B');
});

Deno.test('string_decoder: text resets pending state and honors offsets', () => {
    const decoder = new StringDecoder('utf8');
    decoder.write(Buffer.from([0xc3]));
    strictEqual(decoder.text(Buffer.from([0xa9])), '�');
    strictEqual(decoder.lastNeed, 0);
    strictEqual(decoder.text('abc', 1), 'bc');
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
