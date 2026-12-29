import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { JSON5 } from '../../cno/src/bun/utils/json5.ts';
import { shadowBufferGetters } from '../_helpers/bun-parser';

Deno.test('bun: JSON5 parses JSON5 syntax and raw byte views', () => {
    const source = `/* comment */ {unquoted: 'hello\\\nworld', hex: -0x10, numbers: [+1, .5, 1., Infinity, -Infinity, NaN,], escaped: '\\x41\\u0042\\v', // comment
    nested: {true: null,},}`;
    const expected = { unquoted: 'helloworld', hex: -16, numbers: [1, .5, 1, Infinity, -Infinity, NaN], escaped: 'AB\v', nested: { true: null } };
    deepStrictEqual(JSON5.parse(source), expected);
    const bytes = new TextEncoder().encode(`xx${source}yy`);
    deepStrictEqual(JSON5.parse(bytes.subarray(2, -2)), expected);
    deepStrictEqual(JSON5.parse('{\\u0061: 1, __proto__: 2}'), JSON.parse('{"a":1,"__proto__":2}'));
    strictEqual(JSON5.parse(42), 42);
    strictEqual(JSON5.parse(true), true);
});

Deno.test('bun: JSON5 rejects invalid syntax and nullish input', () => {
    for (const source of ['', '01', '[1,,2]', '{x:}', '/*', '"\\8"', '1 garbage', "'line\nbreak'"]) {
        throws(() => JSON5.parse(source), SyntaxError, source);
    }
    throws(() => JSON5.parse(null), TypeError);
    throws(() => JSON5.parse(undefined), TypeError);
    throws(() => JSON5.parse(Symbol()), TypeError);
});

Deno.test('bun: JSON5 distinguishes identifiers, 64-bit hexadecimal literals, and malformed tokens', () => {
    deepStrictEqual(JSON5.parse('{a\\u0031: \\u0049nfinity, \\u0062: N\\u0061N, c: -0x0}'), {
        a1: Infinity, b: NaN, c: -0,
    });
    deepStrictEqual(JSON5.parse('["\ud800", "\\ud800"]'), ['\ufffd', '\ud800']);
    strictEqual(JSON5.parse('0x0000ffffffffffffffff'), Number(0xffffffffffffffffn));
    for (const [source, message] of [
        ['0x10000000000000000', 'Invalid hex number'], ['1e+', 'Invalid number'],
        ['{\\u0031:0}', 'Invalid identifier start character'], ['[1 2]', "Expected ','"],
        ['{x 2}', "Expected ':' after object key"], ['{x:2', 'Unterminated object'],
        ['/*', 'Unterminated multi-line comment'], ['"\\xZZ"', 'Invalid hex escape'],
    ]) {
        throws(() => JSON5.parse(source), { name: 'SyntaxError', message: 'JSON5 Parse error: ' + message });
    }
});

Deno.test('bun: JSON5.stringify uses JSON5 formatting and ignores toJSON', () => {
    const value = { foo: 'a', 'a-b': "x'y", numbers: [undefined, NaN, Infinity], missing: undefined };
    strictEqual(JSON5.stringify(value), "{foo:'a','a-b':'x\\'y',numbers:[null,NaN,Infinity]}");
    strictEqual(JSON5.stringify({ a: 1 }, null, 2), '{\n  a: 1,\n}');
    strictEqual(JSON5.stringify([1], null, 'abcdefghijk'), '[\nabcdefghij1,\n]');
    strictEqual(JSON5.stringify({ toJSON() { return 1; } }), '{}');
    strictEqual(JSON5.stringify('\0\v\x01\u2028'), "'\\0\\v\\x01\\u2028'");
    for (const omitted of [undefined, Symbol('value'), () => 1]) {
        strictEqual(JSON5.stringify(omitted, () => 1), undefined);
    }
    throws(() => JSON5.stringify(1, () => 1), /does not support the replacer/);
    throws(() => JSON5.stringify(1n), /cannot serialize BigInt/);
    const circular: any = {}; circular.self = circular;
    throws(() => JSON5.stringify(circular), /circular structure to JSON5/);
});

Deno.test('bun: JSON5 snapshots array length before getters and serializes repeated references separately', () => {
    const shorter = [1, 2, 3];
    const longer = [1, 2];
    Object.defineProperty(shorter, '0', { get() { shorter.length = 1; return 1; } });
    Object.defineProperty(longer, '0', { get() { longer.push(3); return 1; } });
    strictEqual(JSON5.stringify([shorter, longer, shorter]), '[[1,null,null],[1,2],[1]]');
});

Deno.test('bun: JSON5 traverses deeply nested configuration values without recursive stack growth', () => {
    const depth = 6000;
    const source = '[{x:'.repeat(depth) + "'value'" + '}]'.repeat(depth);
    strictEqual(JSON5.stringify(JSON5.parse(source)), source);
});

Deno.test('bun: JSON5 handles object keys, byte offsets and control characters', () => {
    const object = JSON5.parse('{__proto__: {polluted: true}, constructor: 1, a: 1, a: 2}');
    strictEqual(Object.getPrototypeOf(object), Object.prototype);
    strictEqual(Object.prototype.hasOwnProperty.call(object, '__proto__'), true);
    strictEqual(({} as any).polluted, undefined);
    strictEqual(object.a, 2);
    const bytes = new TextEncoder().encode('x-0x10x');
    strictEqual(JSON5.parse(new DataView(bytes.buffer, 1, 5)), -16);
    strictEqual(JSON5.stringify('\x7f'), "'\\x7f'");
    strictEqual(JSON5.stringify({ '𝒜': 1, α: 2 }), "{'𝒜':1,α:2}");
    for (const source of ['0x', '1e+', '00', '{a:1,,}', '[,1]', '"\\u123"', '"\\01"']) {
        throws(() => JSON5.parse(source), SyntaxError, source);
    }
});

Deno.test('bun: JSON5 uses binary brands and intrinsic view windows', () => {
    const foreign = runInNewContext(`(() => {
        const buffer = new Uint8Array([120, 120, 52, 50, 121, 121]).buffer;
        return {
            buffer: new Uint8Array([52, 50]).buffer,
            typed: new Uint16Array(buffer, 2, 1),
            data: new DataView(buffer, 2, 2),
        };
    })()`);
    strictEqual(JSON5.parse(foreign.buffer), 42);
    strictEqual(JSON5.parse(foreign.typed), 42);
    strictEqual(JSON5.parse(foreign.data), 42);

    const backing = new Uint8Array([120, 52, 50, 121]);
    for (const view of [new Uint8Array(backing.buffer, 1, 2), new DataView(backing.buffer, 1, 2)]) {
        shadowBufferGetters(view);
        strictEqual(JSON5.parse(view), 42);
    }

    const rawBuffers: ArrayBufferLike[] = [new ArrayBuffer(2)];
    if (typeof SharedArrayBuffer === 'function') rawBuffers.push(new SharedArrayBuffer(2));
    for (const raw of rawBuffers) {
        new Uint8Array(raw).set([52, 50]);
        shadowBufferGetters(raw, ['byteLength']);
        strictEqual(JSON5.parse(raw), 42);
    }

    if (typeof SharedArrayBuffer === 'function') {
        const shared = new SharedArrayBuffer(6);
        new Uint8Array(shared).set([120, 120, 52, 50, 121, 121]);
        strictEqual(JSON5.parse(new Uint16Array(shared, 2, 1)), 42);
        strictEqual(JSON5.parse(new DataView(shared, 2, 2)), 42);
    }
});

Deno.test('bun: JSON5 treats detached binary inputs as empty and distinguishes malformed token bytes from quoted data', () => {
    const arrayBuffer = new ArrayBuffer(2);
    const typed = new Uint8Array(arrayBuffer);
    const data = new DataView(arrayBuffer);
    structuredClone(arrayBuffer, { transfer: [arrayBuffer] });
    for (const input of [arrayBuffer, typed, data]) throws(() => JSON5.parse(input), SyntaxError);

    throws(() => JSON5.parse(new Proxy(new Uint8Array([52, 50]), {})), TypeError);
    for (const bytes of [new Uint8Array([0xff]), new Uint8Array([0xc0, 0xaf])]) {
        throws(() => JSON5.parse(bytes), { name: 'SyntaxError', message: 'JSON5 Parse error: Unexpected token' });
    }
    const raw = new Uint8Array([0x7b, 0xff, 0x3a, 0x22, 0xe2, 0x82, 0x22, 0x2c, 0x78, 0x3a, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x7d]);
    for (const input of [raw, raw.buffer, new DataView(raw.buffer), new Blob([raw])]) {
        deepStrictEqual(JSON5.parse(input), { ÿ: '\ufffd\ufffd', x: '\ud800' });
    }
});

Deno.test('bun: JSON5.stringify identifies boxed values without consulting toStringTag', () => {
    const value = { a: 1, get [Symbol.toStringTag]() { throw new Error('must not be read'); } };
    strictEqual(JSON5.stringify(value), '{a:1}');
    strictEqual(JSON5.stringify({ a: 1, [Symbol.toStringTag]: 'BigInt' }), '{a:1}');
    strictEqual(JSON5.stringify(Object.assign(new String('a'), { valueOf: () => 'b' })), "'a'");
    strictEqual(JSON5.stringify(Object.assign(new Boolean(false), { valueOf: () => true })), 'false');
    strictEqual(JSON5.stringify({ a: 1 }, null, Object.assign(new String('xy'), {
        valueOf() { throw new Error('must not be called'); },
    })), '{\nxya: 1,\n}');
    strictEqual(JSON5.stringify(Object.create(Number.prototype)), '{}');
    throws(() => JSON5.stringify(Object(1n)), /cannot serialize BigInt/);
});

Deno.test('bun: JSON5.stringify treats proxy arrays as ordinary objects', () => {
    strictEqual(JSON5.stringify([1, 2]), '[1,2]');
    strictEqual(JSON5.stringify(new Proxy([1, 2], {})), "{'0':1,'1':2}");
    strictEqual(JSON5.stringify({ value: new Proxy([1, 2], {}) }), "{value:{'0':1,'1':2}}");
    strictEqual(
        JSON5.stringify(new Proxy(Object.assign([, 2], { extra: 3 }), {})),
        "{'1':2,extra:3}",
    );

    const events: string[] = [];
    const target = [1, 2];
    Object.defineProperty(target, '0', {
        configurable: true,
        enumerable: true,
        get() {
            events.push('getter:0');
            return 7;
        },
    });
    const value = new Proxy(target, {
        ownKeys(inner) {
            events.push('ownKeys');
            return Reflect.ownKeys(inner);
        },
        getOwnPropertyDescriptor(inner, key) {
            events.push(`gopd:${String(key)}`);
            return Reflect.getOwnPropertyDescriptor(inner, key);
        },
        get(inner, key, receiver) {
            events.push(`get:${String(key)}`);
            return Reflect.get(inner, key, receiver);
        },
    });
    strictEqual(JSON5.stringify(value), "{'0':7,'1':2}");
    deepStrictEqual(events, [
        'ownKeys', 'gopd:0', 'gopd:1', 'gopd:length',
        'get:0', 'getter:0', 'get:1',
    ]);

    const revoked = Proxy.revocable([1, 2], {});
    revoked.revoke();
    throws(() => JSON5.stringify(revoked.proxy), TypeError);

    const cyclicTarget: unknown[] = [];
    const cyclic = new Proxy(cyclicTarget, {});
    cyclicTarget.push(cyclic);
    throws(() => JSON5.stringify(cyclic), /Converting circular structure to JSON5/);
});

Deno.test('bun: JSON5.stringify space uses boxed primitive brands and ordinary coercion', () => {
    const value = { a: 1 };
    strictEqual(JSON5.stringify(value, null, -2), '{a:1}');
    strictEqual(JSON5.stringify(value, null, NaN), '{a:1}');
    strictEqual(JSON5.stringify(value, null, Infinity), '{\n          a: 1,\n}');
    strictEqual(JSON5.stringify(value, null, '1234567890XYZ'), '{\n1234567890a: 1,\n}');

    const foreign = runInNewContext(`({ number: new Number(2), string: new String('xy') })`);
    strictEqual(JSON5.stringify(value, null, foreign.number), '{\n  a: 1,\n}');
    strictEqual(JSON5.stringify(value, null, foreign.string), '{\nxya: 1,\n}');

    for (const space of [Object.create(Number.prototype), Object.create(String.prototype),
        new Proxy(new Number(2), {}), new Proxy(new String('xy'), {})]) {
        strictEqual(JSON5.stringify(value, null, space), '{a:1}');
    }
    throws(() => JSON5.stringify(value, null, Object.setPrototypeOf(new Number(2), null)), TypeError);
    throws(() => JSON5.stringify(value, null, Object.setPrototypeOf(new String('xy'), null)), TypeError);

    let numberCalls = 0;
    const number = new Number(2);
    Object.defineProperty(number, 'valueOf', { value() { numberCalls++; return 3; } });
    strictEqual(JSON5.stringify(value, null, number), '{\n   a: 1,\n}');
    strictEqual(numberCalls, 1);

    let stringCalls = 0;
    const string = new String('xy');
    Object.defineProperty(string, 'toString', { value() { stringCalls++; return 'zz'; } });
    strictEqual(JSON5.stringify(value, null, string), '{\nzza: 1,\n}');
    strictEqual(stringCalls, 1);

    const OriginalNumber = Number;
    const OriginalString = String;
    const numberPrototypeValueOf = Number.prototype.valueOf;
    const stringPrototypeToString = String.prototype.toString;
    try {
        Number.prototype.valueOf = () => { throw new Error('patched Number.valueOf called'); };
        String.prototype.toString = () => { throw new Error('patched String.toString called'); };
        throws(() => JSON5.stringify(value, null, new Number(2)), /patched Number\.valueOf called/);
        throws(() => JSON5.stringify(value, null, new String('xy')), /patched String\.toString called/);

        globalThis.Number = class ReplacementNumber {
            static [Symbol.hasInstance](): boolean { throw new Error('replacement Number instanceof called'); }
        } as unknown as NumberConstructor;
        globalThis.String = class ReplacementString {
            static [Symbol.hasInstance](): boolean { throw new Error('replacement String instanceof called'); }
        } as unknown as StringConstructor;
        const boxedNumber = new OriginalNumber(2);
        const boxedString = new OriginalString('xy');
        Object.defineProperty(boxedNumber, 'valueOf', { value: numberPrototypeValueOf });
        Object.defineProperty(boxedString, 'toString', { value: stringPrototypeToString });
        strictEqual(JSON5.stringify(value, null, boxedNumber), '{\n  a: 1,\n}');
        strictEqual(JSON5.stringify(value, null, boxedString), '{\nxya: 1,\n}');
    } finally {
        OriginalNumber.prototype.valueOf = numberPrototypeValueOf;
        OriginalString.prototype.toString = stringPrototypeToString;
        globalThis.Number = OriginalNumber;
        globalThis.String = OriginalString;
    }
});
