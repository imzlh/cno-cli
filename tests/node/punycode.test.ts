import { deepStrictEqual, strictEqual, ok } from 'node:assert';

const punycode = require('node:punycode');

// ============================================================================
// punycode — RFC 3492 Bootstring encoding
// ============================================================================

Deno.test('punycode: encode and decode preserve payloads and the ASCII delimiter', () => {
    for (const [input, encoded] of [['hello', 'hello-'], ['中文', 'fiq228c'], ['', '']]) {
        strictEqual(punycode.encode(input), encoded);
        strictEqual(punycode.decode(encoded), input);
    }
    strictEqual(punycode.decode('FIQ228C'), '中文');
});

Deno.test('punycode: ucs2.decode handles surrogate pairs', () => {
    const codes = punycode.ucs2.decode('𝕳');
    ok(codes.length === 1);
    ok(codes[0] > 0xFFFF);
});

Deno.test('punycode: ucs2.encode round-trips ucs2.decode', () => {
    const input = 'hello 𝕳 world';
    const encoded = punycode.ucs2.encode(punycode.ucs2.decode(input));
    strictEqual(encoded, input);
});

Deno.test('punycode: encode/decode round-trip astral code points', () => {
    const input = 'hello 😀 world';
    strictEqual(punycode.decode(punycode.encode(input)), input);
});

Deno.test('punycode: toASCII preserves local parts and normalizes domain labels', () => {
    for (const [input, expected] of [
        ['中文.com', 'xn--fiq228c.com'],
        ['www.中文.com', 'www.xn--fiq228c.com'],
        ['user@中文.com', 'user@xn--fiq228c.com'],
        ['中文。com', 'xn--fiq228c.com'],
        ['mañana.com', 'xn--maana-pta.com'],
        ['xn--maana-pta.com', 'xn--maana-pta.com'],
        ['个\uFFFD\uFFFD.hk', 'xn--ciq6844ba.hk'],
    ]) strictEqual(punycode.toASCII(input), expected, input);
});

Deno.test('punycode: toUnicode decodes lowercase prefixes and preserves other domains', () => {
    for (const [input, expected] of [
        ['xn--fiq228c.com', '中文.com'],
        ['XN--FIQ228C.COM', 'XN--FIQ228C.COM'],
        ['example.com', 'example.com'],
        ['xn--maana-pta.com', 'mañana.com'],
        ['xn--ciq6844ba.hk', '个\uFFFD\uFFFD.hk'],
    ]) strictEqual(punycode.toUnicode(input), expected, input);
});

Deno.test('punycode: ucs2.decode preserves unpaired surrogates as code units', () => {
    deepStrictEqual(punycode.ucs2.decode('a\ud83d'), [0x61, 0xD83D]);
});
