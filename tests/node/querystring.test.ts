import { strictEqual, deepStrictEqual, throws } from 'node:assert';
import * as querystring from 'node:querystring';

Deno.test('querystring: stringify handles values and custom separators', () => {
    strictEqual(querystring.stringify({ a: '1', b: '2' }), 'a=1&b=2');
    strictEqual(querystring.stringify({ a: '1', b: '2' }, ';', ':'), 'a:1;b:2');
    strictEqual(querystring.stringify({ q: 'hello world', n: '42' }), 'q=hello%20world&n=42');
    strictEqual(querystring.stringify({ a: ['1', '2'] }), 'a=1&a=2');
    strictEqual(querystring.stringify({ n: 1, t: true, f: false }), 'n=1&t=true&f=false');
    strictEqual(querystring.stringify({ a: undefined, b: null, c: '' }), 'a=&b=&c=');
    strictEqual(querystring.stringify({ a: [1, null, undefined, ''] }), 'a=1&a=&a=&a=');
    strictEqual(querystring.stringify({ a: NaN, b: Infinity, c: -Infinity }), 'a=&b=&c=');
    strictEqual(querystring.stringify(null as unknown as Record<string, unknown>), '');
    strictEqual(querystring.stringify(undefined), '');
    strictEqual(querystring.stringify('abc' as unknown as Record<string, unknown>), '');
});

Deno.test('querystring: parse preserves repeated, empty and bare keys in a null-prototype object', () => {
    for (const [input, expected] of [
        ['a=1&b=2', [['a', '1'], ['b', '2']]],
        ['q=hello%20world&n=42', [['q', 'hello world'], ['n', '42']]],
        ['a=1&a=2', [['a', ['1', '2']]]],
        ['a=&b=2', [['a', ''], ['b', '2']]],
        ['a&b=', [['a', ''], ['b', '']]],
        ['a=1&&b=2&c', [['a', '1'], ['b', '2'], ['c', '']]],
        ['=x', [['', 'x']]],
    ] as const) {
        const parsed = querystring.parse(input);
        strictEqual(Object.getPrototypeOf(parsed), null);
        deepStrictEqual(Object.entries(parsed), expected, input);
    }
});

Deno.test('querystring: parse with custom sep and eq', () => {
    const o = querystring.parse('a:1;b:2', ';', ':');
    strictEqual(o.a, '1');
    strictEqual(o.b, '2');
});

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

Deno.test('querystring: parse maxKeys limits keys and zero allows all keys', () => {
    deepStrictEqual(Object.entries(querystring.parse('a=1&b=2&c=3', '&', '=', { maxKeys: 2 })), [['a', '1'], ['b', '2']]);
    deepStrictEqual(Object.entries(querystring.parse('a=1&b=2&c=3', '&', '=', { maxKeys: 0 })), [['a', '1'], ['b', '2'], ['c', '3']]);
});

Deno.test('querystring: stringify and parse falsy separators use defaults', () => {
    strictEqual(querystring.stringify({ a: 1, b: 2 }, '', ''), 'a=1&b=2');
    const parsed = querystring.parse('a=1&b=2', '', '');
    deepStrictEqual(Object.entries(parsed), [['a', '1'], ['b', '2']]);
});

Deno.test('querystring: escape and unescape round-trip punctuation and UTF-8 code points', () => {
    for (const [input, expected] of [
        ['a=b&c', 'a%3Db%26c'],
        ['hello world & friends=you', 'hello%20world%20%26%20friends%3Dyou'],
        ["~!'()*", "~!'()*"],
        ['😀', '%F0%9F%98%80'],
        ['a😀b', 'a%F0%9F%98%80b'],
    ]) {
        const escaped = querystring.escape(input);
        strictEqual(escaped, expected, input);
        strictEqual(querystring.unescape(escaped), input, input);
    }

    for (const [input, expected] of [
        ['\ud800A', '%F0%90%81%81'],
        ['\udc00A', '%F0%90%81%81'],
        ['a\ud800b', 'a%F0%90%81%A2'],
    ] as const) {
        strictEqual(querystring.escape(input), expected, input);
    }
    for (const input of ['\ud800', '\udc00', 'a\udfff']) {
        throws(() => querystring.escape(input), { name: 'URIError', code: 'ERR_INVALID_URI' });
    }

    const originalIsWellFormed = String.prototype.isWellFormed;
    try {
        String.prototype.isWellFormed = () => {
            throw new Error('isWellFormed must not be called');
        };
        strictEqual(querystring.escape('plain'), 'plain');
    } finally {
        String.prototype.isWellFormed = originalIsWellFormed;
    }

    for (const reason of [new Error('coercion failed'), new URIError('coercion failed')]) {
        let coercions = 0;
        const value = {
            toString() {
                coercions++;
                throw reason;
            },
        };
        let caught = false;
        throws(() => querystring.escape(value as unknown as string), error => {
            caught = true;
            return error === reason;
        });
        strictEqual(caught, true);
        strictEqual(coercions, 1);
    }
});

Deno.test('querystring: parse passes plus signs as percent spaces to custom decoder', () => {
    const calls: string[] = [];
    const o = querystring.parse('a+b=c+d&%41+%42=中%zz', '&', '=', {
        decodeURIComponent: (value) => {
            calls.push(value);
            return `decoded:${value}`;
        },
    });

    strictEqual(o['decoded:a%20b'], 'decoded:c%20d');
    strictEqual(o['decoded:%41%20%42'], 'decoded:中%zz');
    deepStrictEqual(calls, ['a%20b', 'c%20d', '%41%20%42', '中%zz']);
});

Deno.test('querystring: parse tolerates malformed escapes and falls back when a custom decoder throws', () => {
    const input = 'a=%E0%A4%A&b=ok';
    const expected = [['a', '\uFFFD%A'], ['b', 'ok']];
    deepStrictEqual(Object.entries(querystring.parse(input)), expected);
    const parsed = querystring.parse(input, '&', '=', {
        decodeURIComponent: () => {
            throw new Error('bad decoder');
        },
    });

    deepStrictEqual(Object.entries(parsed), expected);
});

Deno.test('querystring: parse non-strings as empty null-prototype object', () => {
    const parsed = querystring.parse(123 as unknown as string);
    strictEqual(Object.getPrototypeOf(parsed), null);
    strictEqual(Object.keys(parsed).length, 0);
});

// Node's unescape fallback is unescapeBuffer(s).toString(): every UTF-16 code
// unit is truncated to one byte and joins the SAME byte stream as the
// percent-decoded bytes before a single UTF-8 decode. So a literal U+4E2D
// becomes the byte 0x2D ('-'), and a surrogate pair becomes 0x3D 0x00.
Deno.test('querystring: unescape byte-truncates literals on the fallback path', () => {
    strictEqual(querystring.unescape('%E0%A4%A'), '\uFFFD%A');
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

    for (const [input, expected] of [
        ['%41%42=中%zz', [['AB', '中%zz']]],
        ['%41x%42=😀%zz', [['AxB', '😀%zz']]],
        ['%41x%42=a+中%zz', [['AxB', 'a 中%zz']]],
        ['%41%42%43=ÿ%', [['ABC', 'ÿ%']]],
        ['%41%42=中', [['AB', '中']]],
        ['%41+%42=中%zz', [['A B', '中%zz']]],
        ['%41%42=%43中%zz', [['AB', 'C-%zz']]],
    ] as const) {
        for (const maxKeys of [undefined, 0, 1]) {
            deepStrictEqual(Object.entries(querystring.parse(input, '&', '=', { maxKeys })), expected, input);
        }
    }
    deepStrictEqual(Object.entries(querystring.parse('%41%42=中%zz&plain=中%zz')), [['AB', '中%zz'], ['plain', '中%zz']]);
    deepStrictEqual(Object.entries(querystring.parse('%41%42::中%zz||plain::中%zz', '||', '::')), [['AB', '中%zz'], ['plain', '中%zz']]);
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

Deno.test('querystring: aliases preserve function identity', () => {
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

    const decode = (querystring as typeof querystring & {
        unescapeBuffer(str: string, decodeSpaces?: boolean): Uint8Array;
    }).unescapeBuffer;
    const literal = String.fromCharCode(0x100, 0x1ff, 0x4e2d, 0xd800, 0x78, 0xdc00, 0xd83d, 0xde42);
    const expected = [0x00, 0xff, 0x2d, 0x00, 0x78, 0x00, 0x3d, 0x42];
    const first = decode(literal);
    const second = decode(literal, true);
    deepStrictEqual([...first], expected);
    deepStrictEqual([...second], expected);
    strictEqual(first === second, false);
    first.fill(0);
    deepStrictEqual([...second], expected);
    second.fill(1);
    deepStrictEqual([...decode(literal)], expected);

    let coercions = 0;
    const value = { toString() { coercions++; return literal; } };
    deepStrictEqual([...decode(value as unknown as string)], expected);
    strictEqual(coercions, 1);
    const reason = Object.freeze({ coercion: true });
    const failing = { toString() { coercions++; throw reason; } };
    throws(() => decode(failing as unknown as string), error => error === reason);
    strictEqual(coercions, 2);
});
