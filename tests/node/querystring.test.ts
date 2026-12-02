import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import * as querystring from 'node:querystring';

// --- 1. stringify basic ---------------------------------------------------

Deno.test('querystring: stringify handles values and custom separators', () => {
    strictEqual(querystring.stringify({ a: '1', b: '2' }), 'a=1&b=2');
    strictEqual(querystring.stringify({ a: '1', b: '2' }, ';', ':'), 'a:1;b:2');
    strictEqual(querystring.stringify({ q: 'hello world' }), 'q=hello%20world');
    strictEqual(querystring.stringify({ a: ['1', '2'] }), 'a=1&a=2');
    strictEqual(querystring.stringify({ a: '' }), 'a=');
    strictEqual(querystring.stringify({ n: 1, t: true, f: false }), 'n=1&t=true&f=false');
    strictEqual(querystring.stringify({ a: undefined, b: null, c: '' }), 'a=&b=&c=');
    strictEqual(querystring.stringify({ a: [1, null, undefined, ''] }), 'a=1&a=&a=&a=');
    strictEqual(querystring.stringify({ a: NaN, b: Infinity, c: -Infinity }), 'a=&b=&c=');
});

// --- 6. parse basic -------------------------------------------------------

Deno.test('querystring: parse preserves repeated and empty values', () => {
    for (const [input, expected] of [
        ['a=1&b=2', [['a', '1'], ['b', '2']]],
        ['a=1&a=2', [['a', ['1', '2']]]],
        ['a=&b=2', [['a', ''], ['b', '2']]],
    ] as const) {
        deepStrictEqual(Object.entries(querystring.parse(input)), expected, input);
    }
});

// --- 8. parse + decode round-trip -----------------------------------------

Deno.test('querystring: stringify then parse round-trips', () => {
    const obj = { q: 'hello world', n: '42' };
    const s = querystring.stringify(obj);
    const back = querystring.parse(s);
    strictEqual(back.q, 'hello world');
    strictEqual(back.n, '42');
});

// --- 10. parse with custom sep and eq -------------------------------------

Deno.test('querystring: parse with custom sep and eq', () => {
    const o = querystring.parse('a:1;b:2', ';', ':');
    strictEqual(o.a, '1');
    strictEqual(o.b, '2');
});

// --- 12. escape / unescape ------------------------------------------------

Deno.test('querystring: escape/unescape round-trips', () => {
    const s = 'hello world & friends=you';
    const escaped = querystring.escape(s);
    ok(!escaped.includes(' '));
    strictEqual(querystring.unescape(escaped), s);
});

// --- 13. unescape does NOT decode + as space ------------------------------

// Verified against real Node v24.18.0: qsUnescape is decodeURIComponent with a
// Buffer fallback and never maps '+'. Only parse() rewrites '+' before decoding.
// The decodeSpaces flag applies solely on the fallback path, so it is invisible
// unless decodeURIComponent actually throws.
Deno.test('querystring: unescape leaves + alone but parse decodes it', () => {
    strictEqual(querystring.unescape('a+b'), 'a+b');
    strictEqual(querystring.unescape('a+b', true), 'a+b');
    strictEqual(querystring.unescape('a%20b'), 'a b');
    // decodeURIComponent throws here, so decodeSpaces reaches the fallback.
    strictEqual(querystring.unescape('a+b%zz'), 'a+b%zz');
    strictEqual(querystring.unescape('a+b%zz', true), 'a b%zz');
    // parse() does map '+', in both keys and values.
    deepStrictEqual(Object.entries(querystring.parse('a+b=c+d')), [['a b', 'c d']]);
});

// --- 14. stringify with encodeURIComponent option -------------------------

Deno.test('querystring: stringify with custom encodeURIComponent', () => {
    const s = querystring.stringify({ q: 'a/b' }, '&', '=', {
        encodeURIComponent: (x) => x.replace(/\//g, '%2F'),
    });
    ok(s.includes('%2F'));
});

// --- 15. parse with decodeURIComponent option -----------------------------

Deno.test('querystring: parse with custom decodeURIComponent', () => {
    const o = querystring.parse('q=a%2Fb', '&', '=', {
        decodeURIComponent: (x) => x.replace(/%2F/g, '/'),
    });
    strictEqual(o.q, 'a/b');
});

// --- 16. parse keeps bare keys and skips empty segments --------------------

Deno.test('querystring: parse preserves bare keys and ignores empty segments', () => {
    deepStrictEqual(Object.entries(querystring.parse('a&b=')), [['a', ''], ['b', '']]);
    const o = querystring.parse('a=1&&b=2&c');
    deepStrictEqual(Object.entries(o), [['a', '1'], ['b', '2'], ['c', '']]);
    ok(!('' in o), 'empty separator segment must not create an empty key');
});

Deno.test('querystring: parse maxKeys limits keys and zero allows all keys', () => {
    deepStrictEqual(Object.entries(querystring.parse('a=1&b=2&c=3', '&', '=', { maxKeys: 2 })), [['a', '1'], ['b', '2']]);
    deepStrictEqual(Object.entries(querystring.parse('a=1&b=2&c=3', '&', '=', { maxKeys: 0 })), [['a', '1'], ['b', '2'], ['c', '3']]);
});

Deno.test('querystring: stringify non-objects as empty string', () => {
    strictEqual(querystring.stringify(null as unknown as Record<string, unknown>), '');
    strictEqual(querystring.stringify(undefined as unknown as Record<string, unknown>), '');
    strictEqual(querystring.stringify('abc' as unknown as Record<string, unknown>), '');
});

Deno.test('querystring: stringify falsy separators use defaults', () => {
    strictEqual(
        querystring.stringify({ a: 1, b: 2 }, '' as unknown as string, '' as unknown as string),
        'a=1&b=2',
    );
});

// --- 23. escape keeps extra RFC 2396 punctuation unescaped -----------------

Deno.test('querystring: escape handles punctuation and UTF-8 code points', () => {
    for (const [input, expected] of [
        ["!'()*", "!'()*"],
        ['hello world', 'hello%20world'],
        ['a=b&c', 'a%3Db%26c'],
        ["~!'()*", "~!'()*"],
        ['😀', '%F0%9F%98%80'],
        ['a😀b', 'a%F0%9F%98%80b'],
    ]) strictEqual(querystring.escape(input), expected, input);
});

Deno.test('querystring: parse preserves empty key before equals sign', () => {
    const o = querystring.parse('=x');
    strictEqual(o[''], 'x');
});

Deno.test('querystring: parse passes plus signs as percent spaces to custom decoder', () => {
    const calls: string[] = [];
    const o = querystring.parse('a+b=c+d', '&', '=', {
        decodeURIComponent: (value) => {
            calls.push(value);
            return `decoded:${value}`;
        },
    });

    strictEqual(o['decoded:a%20b'], 'decoded:c%20d');
    deepStrictEqual(calls, ['a%20b', 'c%20d']);
});

Deno.test('querystring: parse tolerates malformed percent escapes', () => {
    const o = querystring.parse('a=%E0%A4%A');
    strictEqual(o.a, '\uFFFD%A');
});

Deno.test('querystring: parse falls back when a custom decoder throws', () => {
    const o = querystring.parse('a=%E0%A4%A&b=ok', '&', '=', {
        decodeURIComponent: () => {
            throw new Error('bad decoder');
        },
    });

    strictEqual(o.a, '\uFFFD%A');
    strictEqual(o.b, 'ok');
});

Deno.test('querystring: unescape tolerates malformed percent escapes', () => {
    strictEqual(querystring.unescape('%E0%A4%A'), '\uFFFD%A');
});

Deno.test('querystring: parse returns null-prototype object', () => {
    strictEqual(Object.getPrototypeOf(querystring.parse('a=1')), null);
});

Deno.test('querystring: parse non-strings as empty null-prototype object', () => {
    const parsed = querystring.parse(123 as unknown as string);
    strictEqual(Object.getPrototypeOf(parsed), null);
    strictEqual(Object.keys(parsed).length, 0);
});

Deno.test('querystring: parse falsy separators use defaults', () => {
    const parsed = querystring.parse(
        'a=1&b=2',
        '' as unknown as string,
        '' as unknown as string,
    );
    strictEqual(parsed.a, '1');
    strictEqual(parsed.b, '2');
});

// --- regressions: measured against real Node v24.18.0 ----------------------

// Node's unescape fallback is unescapeBuffer(s).toString(): every UTF-16 code
// unit is truncated to one byte and joins the SAME byte stream as the
// percent-decoded bytes before a single UTF-8 decode. So a literal U+4E2D
// becomes the byte 0x2D ('-'), and a surrogate pair becomes 0x3D 0x00.
Deno.test('querystring: unescape byte-truncates literals on the fallback path', () => {
    strictEqual(querystring.unescape('%zz中'), '%zz-');
    strictEqual(querystring.unescape('中%zz'), '-%zz');
    strictEqual(querystring.unescape('%zz中A'), '%zz-A');
    strictEqual(querystring.unescape('%zz\u{1F600}'), '%zz=\u0000');
    strictEqual(querystring.unescape('%zzÿ'), '%zz\uFFFD');
    strictEqual(querystring.unescape('%zzĀ'), '%zz\u0000');
    // The truncated byte participates in the same UTF-8 decode: %E4 %B8 is an
    // incomplete sequence (one U+FFFD), then 0x2D from the literal.
    strictEqual(querystring.unescape('%E4%B8中'), '\uFFFD-');
    // No fallback when decodeURIComponent succeeds, so the literal survives.
    strictEqual(querystring.unescape('中'), '中');
});

// Node's parse only calls the decoder once it has seen a plausible %XX
// (keyEncoded/valEncoded). Decoding unconditionally is observably wrong: with no
// valid escape the literal is preserved, but one valid escape arms the gate and
// the fallback then truncates.
Deno.test('querystring: parse only decodes segments holding a valid escape', () => {
    deepStrictEqual(Object.entries(querystring.parse('k=a+中%zz')), [['k', 'a 中%zz']]);
    deepStrictEqual(Object.entries(querystring.parse('a+中%zz')), [['a 中%zz', '']]);
    // %41 arms the gate, decodeURIComponent then throws on %zz -> truncation.
    deepStrictEqual(Object.entries(querystring.parse('k=%41中%zz')), [['k', 'A-%zz']]);
    deepStrictEqual(Object.entries(querystring.parse('%41中%zz=v')), [['A-%zz', 'v']]);
    // Incomplete escapes never arm the gate.
    deepStrictEqual(Object.entries(querystring.parse('k=%4')), [['k', '%4']]);
    deepStrictEqual(Object.entries(querystring.parse('k=%G1')), [['k', '%G1']]);
});

// Node matches sep and eq in one pass, with the eq test in the ELSE branch of
// the sep match. A char that advances the sep prefix is therefore never tested
// as eq, which split()+indexOf() cannot reproduce.
Deno.test('querystring: parse gives separator matching priority over equals', () => {
    deepStrictEqual(Object.entries(querystring.parse('k%ad', 'ab', 'a')), [['k%ad', '']]);
    deepStrictEqual(Object.entries(querystring.parse('xay', 'ab', 'a')), [['xay', '']]);
    // On a failed sep-prefix advance, sepIdx resets and the SAME char is then
    // tested as eq (it is not re-tested as a fresh sep start), so the second 'a'
    // here becomes the separator between key and value.
    deepStrictEqual(Object.entries(querystring.parse('xaay', 'ab', 'a')), [['xa', 'y']]);
    // A self-overlapping separator also differs from String.split.
    deepStrictEqual(Object.entries(querystring.parse('aab=1', 'ab', '=')), [['aab', '1']]);
    // Trailing text after a completed separator becomes a fresh empty-valued key.
    deepStrictEqual(Object.entries(querystring.parse('k=vaba', 'ab', '=')), [['k', 'v'], ['a', '']]);
    deepStrictEqual(Object.entries(querystring.parse('k=va', 'ab', '=')), [['k', 'va']]);
});

// Node exports qsEscape/qsUnescape under the escape/unescape names because both
// are JS globals, and parse/stringify both declare four parameters.
Deno.test('querystring: function names and arities match Node', () => {
    strictEqual(querystring.escape.name, 'qsEscape');
    strictEqual(querystring.unescape.name, 'qsUnescape');
    strictEqual(querystring.parse.length, 4);
    strictEqual(querystring.stringify.length, 4);
    strictEqual(querystring.escape.length, 1);
    strictEqual(querystring.unescape.length, 2);
    strictEqual(querystring.decode, querystring.parse);
    strictEqual(querystring.encode, querystring.stringify);
});

Deno.test('querystring: unescapeBuffer truncates and honours decodeSpaces', () => {
    deepStrictEqual([...querystring.unescapeBuffer('a+b')], [0x61, 0x2b, 0x62]);
    deepStrictEqual([...querystring.unescapeBuffer('a+b', true)], [0x61, 0x20, 0x62]);
    deepStrictEqual([...querystring.unescapeBuffer('%E4%B8%AD')], [0xe4, 0xb8, 0xad]);
    // A malformed escape emits a literal '%' and rescans from the next char.
    deepStrictEqual([...querystring.unescapeBuffer('%4z')], [0x25, 0x34, 0x7a]);
    deepStrictEqual([...querystring.unescapeBuffer('%zz')], [0x25, 0x7a, 0x7a]);
    // A trailing '%' with fewer than two chars after it stays literal.
    deepStrictEqual([...querystring.unescapeBuffer('a%')], [0x61, 0x25]);
    deepStrictEqual([...querystring.unescapeBuffer('%2')], [0x25, 0x32]);
    // Literals above U+00FF are truncated to their low byte.
    deepStrictEqual([...querystring.unescapeBuffer('中')], [0x2d]);
});
