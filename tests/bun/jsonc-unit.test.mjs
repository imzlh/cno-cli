import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bundleTest } from '../_helpers/bundle.mjs';

const bundled = await bundleTest('cno/src/bun/utils/jsonc.ts');
const { JSONC, parseJSONC } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));

test('JSONC parses standard JSON values using JSON semantics', () => {
    assert.throws(() => Reflect.construct(parseJSONC, ['1']), TypeError);
    assert.equal(parseJSONC.call({ ignored: true }, '1'), 1);
    for (const source of ['null', 'true', 'false', '-1.25e+3', '"text"', '[]', '{}']) {
        assert.deepEqual(JSONC.parse(source), JSON.parse(source));
    }
    const result = JSONC.parse('{"__proto__":{"polluted":true},"duplicate":1,"duplicate":2}');
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    assert.equal(Object.hasOwn(result, '__proto__'), true);
    assert.equal(result.duplicate, 2);
    assert.equal(Object.prototype.polluted, undefined);
});

test('JSONC.parse follows Bun ToString coercion without decoding binary views', () => {
    for (const [input, expected] of [
        [true, true], [12.5, 12.5], [1n, 1], [[1], 1],
        [new String('[1,]'), [1]], [new Uint8Array([49]), 49], [new Uint16Array([12345]), 12345],
    ]) {
        assert.deepEqual(JSONC.parse(input), expected);
    }

    const hints = [];
    assert.equal(JSONC.parse({ [Symbol.toPrimitive](hint) { hints.push(hint); return '2'; } }), 2);
    assert.deepEqual(hints, ['string']);
    assert.deepEqual(JSONC.parse(Buffer.from('[1,]')), [1]);

    assert.equal(JSONC.parse(new Uint8Array([91, 49, 93])), 91);
    for (const input of [new DataView(new ArrayBuffer(1)), new ArrayBuffer(1)]) {
        assert.throws(() => JSONC.parse(input), SyntaxError);
    }
    for (const input of [undefined, null]) {
        assert.throws(() => JSONC.parse(input), { name: 'TypeError', message: 'input must be a string' });
    }
    assert.throws(() => JSONC.parse(), { name: 'TypeError', message: 'input must be a string' });
    assert.throws(() => JSONC.parse(Symbol('input')), TypeError);
    assert.throws(() => JSONC.parse({ toString() { throw new RangeError('coerce'); } }), {
        name: 'RangeError', message: 'coerce',
    });
});

test('JSONC accepts comments and trailing commas in nested containers', () => {
    assert.deepEqual(JSONC.parse(`// configuration\r\n{
        /* multiline\n comment */ "list": [1, /* next */ 2, // last\n],
        "nested": { "enabled": true, /* trailing */ },
    } // end`), { list: [1, 2], nested: { enabled: true } });
    assert.deepEqual(JSONC.parse('[/**/\n]'), []);
    assert.deepEqual(JSONC.parse('{/**/}'), {});
    assert.equal(JSONC.parse('/* start */ 42 // end'), 42);
    assert.deepEqual(JSONC.parse('[1,\r// comment\r]'), [1]);
    assert.deepEqual(JSONC.parse('[1// line separator\u2028,2// paragraph separator\u2029,]'), [1, 2]);
    assert.deepEqual(JSONC.parse('\ufeff[1,/* before close */]'), [1]);
});

test('JSONC accepts Bun ECMAScript whitespace outside strings', () => {
    const whitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006'
        + '\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    assert.deepEqual(JSONC.parse(`${whitespace}[${whitespace}1${whitespace},${whitespace}]${whitespace}`), [1]);

    const stringValue = `before${whitespace}after`;
    assert.equal(JSONC.parse(JSON.stringify(stringValue)), stringValue);
    assert.throws(() => JSONC.parse('[1// vertical whitespace does not end the comment\v\f,2]'), SyntaxError);
});

test('JSONC preserves comment markers, delimiters, and escaped quotes inside strings', () => {
    const value = ['https://example.test/a/*b*/', '\\"//not a comment', '\\\\', ',}', ',]', '/*', '*/'];
    assert.deepEqual(JSONC.parse(`/* before */ ${JSON.stringify(value)} // after`), value);
    assert.deepEqual(JSONC.parse('{"escaped\\\"/*key*/":"value,]",}'), { 'escaped"/*key*/': 'value,]' });
});

test('JSONC accepts Bun configuration literals while keeping object keys quoted', () => {
    const source = "{'paths': ['//server', '/*literal*/', '\\x61\\v'], "
        + "'values': [0x1f, 0b1010, 0o17, 010, 08, .5, 1., 1_200.0_5e+1, - /* sign */ 0x2], 'n': -0,}";
    assert.deepEqual(JSONC.parse(source), {
        paths: ['//server', '/*literal*/', 'a\v'],
        values: [31, 10, 15, 8, 8, 0.5, 1, 12000.5, -2],
        n: -0,
    });
    assert.deepEqual(JSONC.parse('["\ud800", "\\ud800"]'), ['\ufffd', '\ud800']);
    assert.throws(() => JSONC.parse('{unquoted:1}'), {
        name: 'SyntaxError', message: 'JSONC Parse error: Expected string but found "unquoted"',
    });
});

test('JSONC returns the first top-level value but still validates comments', () => {
    assert.deepEqual(JSONC.parse('{"a":1} {"b":2}'), { a: 1 });
    assert.equal(JSONC.parse('1/* gap */2'), 1);
    assert.deepEqual(JSONC.parse('[1,]\u0085'), [1]);
    assert.throws(() => JSONC.parse('1 2 /*'), /terminate multi-line comment/);
});

test('JSONC rejects invalid configuration syntax and JSON5-only constructs', () => {
    const invalid = [
        '', '// comment only', '{} /* unterminated',
        '[,]', '{,}', '[1,,]', '{"x":1,,}', '[1,/* gap */,]',
        '[1 2]', '[1/* gap */2]', 'tr/* gap */ue',
        '{"x":,}', '{"x",}', '{"x":true, "y":}',
        '{unquoted:1}', '[undefined]', '[NaN]', '[Infinity]',
        '[0x]', '[+1]', '[01.2]', '[0_1]', '[1__2]', '[1e+]', '"unterminated', '"raw\nnewline"',
        '"\\0"', '"\\a"', '"raw\ttab"', '\u00851', '\u180e1', '/* nested /* */ */ {}',
    ];
    for (const source of invalid) {
        assert.throws(() => JSONC.parse(source), error => {
            assert.equal(error?.constructor, SyntaxError, source);
            assert.match(error.message, /^JSONC Parse error:/, source);
            return true;
        });
    }
    assert.throws(() => JSONC.parse('/* unterminated'), {
        name: 'SyntaxError',
        message: 'JSONC Parse error: Expected "*/" to terminate multi-line comment',
    });
});
