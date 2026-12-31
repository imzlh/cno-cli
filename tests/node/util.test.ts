import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import process from 'node:process';
import {
    MIMEParams,
    MIMEType,
    aborted,
    callbackify,
    getSystemErrorMap,
    getSystemErrorMessage,
    getSystemErrorName,
    inherits,
    inspect,
    isDeepStrictEqual,
    parseArgs,
    parseEnv,
    promisify,
    stripVTControlCharacters,
    styleText,
    toUSVString,
} from 'node:util';

Deno.test('util: cno inspect defaults preserve known option property lookups', () => {
    const defaults = inspect.defaultOptions;
    const depth = Object.getOwnPropertyDescriptor(defaults, 'depth')!;
    const prototype = Object.getPrototypeOf(defaults);
    const output: string[] = [];
    let unrelatedReads = 0;
    try {
        Object.defineProperty(defaults, 'depth', { ...depth, value: null, enumerable: false });
        output.push(inspect({ a: { b: { c: 1 } } }));
        Reflect.deleteProperty(defaults, 'depth');
        Object.setPrototypeOf(defaults, { depth: null });
        output.push(inspect({ a: { b: { c: 1 } } }));
        Object.defineProperty(defaults, 'unrelatedDefault', {
            configurable: true,
            enumerable: true,
            get() { unrelatedReads++; return true; },
        });
        output.push(inspect(1));
    } finally {
        Reflect.deleteProperty(defaults, 'unrelatedDefault');
        Object.setPrototypeOf(defaults, prototype);
        Object.defineProperty(defaults, 'depth', depth);
    }
    deepStrictEqual(output, ['{ a: { b: { c: 1 } } }', '{ a: { b: { c: 1 } } }', '1']);
    strictEqual(unrelatedReads, 0);
});

Deno.test('util: terminal helpers normalize control sequences and text styles', () => {
    strictEqual(stripVTControlCharacters('\x1B[31mred\x1B[0m'), 'red');
    strictEqual(styleText('red', 'x', { validateStream: false }), '\x1B[31mx\x1B[39m');
    // Opens are emitted in array order and closes unwind in reverse.
    // Verified against Node v24.18.
    strictEqual(styleText(['bold', 'underline'], 'x', { validateStream: false }), '\x1B[1m\x1B[4mx\x1B[24m\x1B[22m');
    strictEqual(styleText(['red', 'green'], 'error', { validateStream: false }), '\x1B[31m\x1B[32merror\x1B[39m\x1B[39m');
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
        for (const format of [name, ['bold', name]]) {
            throws(() => styleText(format, 'x', { validateStream: false }), { code: 'ERR_INVALID_ARG_VALUE' });
        }
    }
});

Deno.test('util: toUSVString replaces unpaired surrogates', () => {
    strictEqual(toUSVString('a\uD800b'), 'a\uFFFDb');
    strictEqual(toUSVString('a\uD83D\uDE00b'), 'a\uD83D\uDE00b');
    strictEqual(toUSVString('\uDC00'), '\uFFFD');
    strictEqual(toUSVString('\uD800ok\uDC00'), '\uFFFDok\uFFFD');
});

Deno.test('util: isDeepStrictEqual compares nested built-in values', () => {
    strictEqual(isDeepStrictEqual({ a: [1, { b: true }] }, { a: [1, { b: true }] }), true);
    strictEqual(isDeepStrictEqual({ a: 1 }, { a: 2 }), false);
    strictEqual(isDeepStrictEqual(new Set([1, 2]), new Set([2, 1])), true);
    strictEqual(isDeepStrictEqual(new Map([[1, 'a']]), new Map([[1, 'b']])), false);

    const firstKey = { id: 1 };
    const secondKey = { id: 1 };
    strictEqual(isDeepStrictEqual(
        new Map([[firstKey, 'one'], [secondKey, 'two']]),
        new Map([[firstKey, 'two'], [secondKey, 'one']]),
    ), true);

    for (const collection of [
        (values: object[]) => new Set(values),
        (values: object[]) => new Map(values.map(value => [value, true])),
    ]) {
        const actualValues = [{ value: 1 }, { value: 2 }];
        const expectedValues = [{ value: 2 }, { value: 1 }];
        const actual = collection(actualValues);
        const expected = collection(expectedValues);
        strictEqual(isDeepStrictEqual(actual, expected), true);
        deepStrictEqual([...actual.keys()], actualValues);
        deepStrictEqual([...expected.keys()], expectedValues);
        strictEqual([...actual.keys()][0], actualValues[0]);
        strictEqual([...expected.keys()][0], expectedValues[0]);

        const retained = { value: 1 };
        const mutated = collection([retained]);
        const mutating = Object.defineProperty({}, 'value', {
            enumerable: true,
            get() { mutated.clear(); return 1; },
        });
        strictEqual(isDeepStrictEqual(collection([mutating]), mutated), true);
        strictEqual(mutated.size, 0);

        const reason = Object.freeze({ collectionGetter: true });
        const throwing = Object.defineProperty({}, 'value', { enumerable: true, get() { throw reason; } });
        throws(() => isDeepStrictEqual(collection([throwing]), collection([{ value: 1 }])), error => error === reason);
    }

    for (const createValue of [() => ({}), () => new Uint8Array([1, 2])]) {
        const symbol = Symbol('enumerable key');
        const actual = Object.assign(createValue(), { first: 1, [symbol]: { value: 2 }, last: 3 });
        const expected = Object.assign(createValue(), { last: 3, [symbol]: { value: 2 }, first: 1 });
        strictEqual(isDeepStrictEqual(actual, expected), true);
        expected[symbol].value = 4;
        strictEqual(isDeepStrictEqual(actual, expected), false);
        Reflect.deleteProperty(expected, symbol);
        Object.defineProperty(expected, Symbol('enumerable key'), { value: { value: 2 }, enumerable: true });
        strictEqual(isDeepStrictEqual(actual, expected), false);

        const reads: string[] = [];
        const left = createValue();
        const right = createValue();
        Object.defineProperties(left, {
            first: { enumerable: true, get() { reads.push('left.first'); Reflect.deleteProperty(right, 'last'); return 1; } },
            last: { enumerable: true, get() { reads.push('left.last'); return undefined; } },
        });
        Object.defineProperties(right, {
            first: { enumerable: true, get() { reads.push('right.first'); return 1; } },
            last: { configurable: true, enumerable: true, get() { reads.push('right.last'); return undefined; } },
        });
        strictEqual(isDeepStrictEqual(left, right), true);
        deepStrictEqual(reads, ['left.first', 'right.first', 'left.last']);

        const sentinel = new Error('property read failed');
        const throwing = Object.defineProperty(createValue(), 'value', { enumerable: true, get() { throw sentinel; } });
        throws(() => isDeepStrictEqual(throwing, Object.assign(createValue(), { value: 1 })), error => error === sentinel);
    }

    const actualCycle: Record<string, unknown> = {};
    const expectedCycle: Record<string, unknown> = {};
    actualCycle.self = actualCycle;
    expectedCycle.self = expectedCycle;
    strictEqual(isDeepStrictEqual(actualCycle, expectedCycle), true);
    expectedCycle.self = { self: expectedCycle };
    strictEqual(isDeepStrictEqual(actualCycle, expectedCycle), false);

    const entries = Array.from({ length: 2048 }, (_, index) => [`key_${index}`, { value: index }] as const);
    const reversed = entries.toReversed().map(([key, value]): [string, { value: number }] => [key, { ...value }]);
    const actualMap = new Map(entries);
    const expectedMap = new Map(reversed);
    const actualWide = Object.fromEntries(entries);
    const expectedWide = Object.fromEntries(reversed);
    strictEqual(isDeepStrictEqual(actualMap, expectedMap), true);
    strictEqual(isDeepStrictEqual(actualWide, expectedWide), true);
    expectedWide.key_2047.value = -1;
    strictEqual(isDeepStrictEqual(actualMap, expectedMap), false);
    strictEqual(isDeepStrictEqual(actualWide, expectedWide), false);

    const dataViewA = new DataView(new ArrayBuffer(2));
    const dataViewB = new DataView(new ArrayBuffer(2));
    Object.defineProperty(dataViewA, '4294967295', { value: 1, enumerable: true });
    strictEqual(isDeepStrictEqual(dataViewA, dataViewB), false);
    Object.defineProperty(dataViewB, '4294967295', { value: 1, enumerable: true });
    strictEqual(isDeepStrictEqual(dataViewA, dataViewB), true);
});

Deno.test('util: inherits wires prototype chain and super_ marker', () => {
    function Base(this: { base?: boolean }) {
        this.base = true;
    }
    Base.prototype.kind = function () {
        return 'base';
    };
    function Child(this: { child?: boolean }) {
        this.child = true;
    }
    inherits(Child, Base);
    const child = new (Child as unknown as new () => { kind(): string })();
    strictEqual(child.kind(), 'base');
    strictEqual((Child as unknown as { super_: Function }).super_, Base);
    throws(() => inherits(Child, null as unknown as Function), TypeError);
});

Deno.test('util: promisify resolves rejects and honors custom implementation', async () => {
    const receiver = {
        value: 37,
        add(this: { value: number }, a: number, b: number, cb: (err: Error | null, value?: number) => void) {
            cb(null, this.value + a + b);
        },
    };
    const add = promisify(receiver.add);
    strictEqual(Reflect.get(add, promisify.custom), add);
    strictEqual(await add.call(receiver, 2, 3), 42);

    const fail = promisify<number>((cb: (err: Error) => void) => cb(new Error('boom')));
    await rejects(fail(), { message: 'boom' });

    const custom = () => {};
    const customImpl = () => Promise.resolve('custom');
    Object.assign(custom, { [promisify.custom]: customImpl });
    strictEqual(promisify(custom), customImpl);
});

Deno.test('util: callbackify forwards fulfillment rejection and falsy rejection', async () => {
    throws(() => Reflect.apply(callbackify, undefined, [undefined]), TypeError);
    const okFn = callbackify(async (value: number) => value * 2);
    let sync = true;
    const result = await new Promise<[boolean, Error | null, number]>((resolve) => {
        okFn(4, (err, value) => resolve([sync, err, value]));
        sync = false;
    });
    deepStrictEqual(result, [false, null, 8]);

    const rejectFn = callbackify(async () => {
        throw new TypeError('bad');
    });
    const error = await new Promise<Error>((resolve) => rejectFn(resolve));
    strictEqual(error.name, 'TypeError');
    strictEqual(error.message, 'bad');

    for (const reason of [null, undefined]) {
        const falsyFn = callbackify(async () => { throw reason; });
        const falsyError = await new Promise<Error & { code?: string; reason?: unknown }>((resolve) => falsyFn(resolve));
        ok(falsyError instanceof Error);
        strictEqual(falsyError.code, 'ERR_FALSY_VALUE_REJECTION');
        strictEqual(falsyError.reason, reason);
    }
});

Deno.test('util: parseArgs handles strings booleans defaults negation and tokens', () => {
    for (const [name, value] of [
        ['args', 'argv'],
        ['strict', 'yes'],
        ['allowPositionals', 1],
        ['allowNegative', 1],
        ['tokens', 1],
        ['options', []],
    ] as const) {
        throws(() => parseArgs({ [name]: value } as never), { code: 'ERR_INVALID_ARG_TYPE' });
    }

    let shortReads = 0;
    const changingShort = {
        type: 'boolean' as const,
        get short(): string {
            shortReads++;
            return shortReads === 1 ? 'a' : 'b';
        },
    };
    deepStrictEqual({ ...parseArgs({ args: ['-b'], options: { changingShort }, tokens: true }).values }, { changingShort: true });
    ok(shortReads >= 2);

    const fallback = ['base'];
    const invalidDefault = { type: 'string', default: 42 } as never;
    throws(() => parseArgs({ args: ['--item', 'override'], options: { item: invalidDefault } }),
        { code: 'ERR_INVALID_ARG_TYPE', message: /options\.item\.default/ });
    const invalidMultipleDefault = { type: 'string', multiple: true, default: 'base' } as never;
    throws(() => parseArgs({ options: { item: invalidMultipleDefault } }), {
        code: 'ERR_INVALID_ARG_TYPE', message: /options\.item\.default.*instance of Array/,
    });
    const lazyDefault = { type: 'string', get default(): string { throw new Error('default was read'); } };
    throws(() => parseArgs({ args: ['--item', 'override'], options: { item: lazyDefault } }), { message: 'default was read' });
    let definitionReads = 0;
    const dynamicDefinitions = {};
    Object.defineProperty(dynamicDefinitions, 'enabled', {
        enumerable: true,
        get() {
            return { type: 'boolean', default: ++definitionReads === 1 };
        },
    });
    strictEqual(parseArgs({ options: dynamicDefinitions }).values.enabled, false);
    strictEqual(definitionReads, 2);
    const basic = parseArgs({
        args: ['--name', '-', '--flag'],
        options: {
            name: { type: 'string' }, flag: { type: 'boolean' },
            tag: { type: 'string', multiple: true, default: fallback },
        },
    });
    deepStrictEqual({ ...basic.values }, { name: '-', flag: true, tag: ['base'] });
    strictEqual(basic.values.tag, fallback);
    deepStrictEqual(basic.positionals, []);
    const loose = parseArgs({
        args: ['--name', '-5', '--flag=false', '--no-flag=0', '--no-unknown', '--', '--literal', 'file.txt'],
        options: { name: { type: 'string' }, flag: { type: 'boolean' } },
        strict: false,
        allowNegative: true,
    });
    deepStrictEqual({ ...loose.values }, { name: '-5', flag: 'false', 'no-flag': '0', unknown: false });
    deepStrictEqual(loose.positionals, ['--literal', 'file.txt']);
    const parsed = parseArgs({
        args: ['-n', 'alice', '-v', '--no-color', '--tag=a', '--tag', 'b', '--', 'pos'],
        options: {
            name: { type: 'string', short: 'n' },
            verbose: { type: 'boolean', short: 'v' },
            color: { type: 'boolean', default: true },
            tag: { type: 'string', multiple: true, default: fallback },
        },
        allowNegative: true,
        allowPositionals: true,
        tokens: true,
    });
    deepStrictEqual({ ...parsed.values }, { name: 'alice', verbose: true, color: false, tag: ['a', 'b'] });
    deepStrictEqual(parsed.tokens?.[2], {
        kind: 'option', name: 'color', rawName: '--no-color', index: 3, value: undefined, inlineValue: undefined,
    });
    deepStrictEqual(parsed.positionals, ['pos']);
    strictEqual(parsed.tokens?.at(-1)?.kind, 'positional');
    strictEqual(parsed.values.tag === fallback, false);
    deepStrictEqual(fallback, ['base']);
    const short = parseArgs({
        args: ['-fVALUE', '-a=1', '-vfGROUP'],
        options: {
            file: { type: 'string', short: 'f', multiple: true },
            argument: { type: 'string', short: 'a' },
            verbose: { type: 'boolean', short: 'v' },
        },
        tokens: true,
    });
    deepStrictEqual({ ...short.values }, { file: ['VALUE', 'GROUP'], argument: '=1', verbose: true });
    deepStrictEqual(short.tokens, [
        { kind: 'option', name: 'file', rawName: '-f', index: 0, value: 'VALUE', inlineValue: true },
        { kind: 'option', name: 'argument', rawName: '-a', index: 1, value: '=1', inlineValue: true },
        { kind: 'option', name: 'verbose', rawName: '-v', index: 2, value: undefined, inlineValue: undefined },
        { kind: 'option', name: 'file', rawName: '-f', index: 2, value: 'GROUP', inlineValue: true },
    ]);
    const terminatedShort = parseArgs({
        args: ['-v-f', 'tail'],
        options: {
            verbose: { type: 'boolean', short: 'v' },
            flag: { type: 'boolean', short: 'f' },
        },
        allowPositionals: true,
        tokens: true,
    });
    deepStrictEqual({ ...terminatedShort.values }, { verbose: true });
    deepStrictEqual(terminatedShort.positionals, ['-f', 'tail']);
    deepStrictEqual(terminatedShort.tokens, [
        { kind: 'option', name: 'verbose', rawName: '-v', index: 0, value: undefined, inlineValue: undefined },
        { kind: 'option-terminator', index: 0 },
        { kind: 'positional', index: 1, value: '-f' },
        { kind: 'positional', index: 2, value: 'tail' },
    ]);
    const terminatedStringShort = parseArgs({
        args: ['-v-fg'],
        options: {
            verbose: { type: 'boolean', short: 'v' },
            file: { type: 'string', short: 'f' },
        },
        allowPositionals: true,
        tokens: true,
    });
    deepStrictEqual(terminatedStringShort.positionals, ['-fg']);
    deepStrictEqual(terminatedStringShort.tokens, [
        { kind: 'option', name: 'verbose', rawName: '-v', index: 0, value: undefined, inlineValue: undefined },
        { kind: 'option-terminator', index: 0 },
        { kind: 'positional', index: 1, value: '-fg' },
    ]);
    const terminatedBooleanShort = parseArgs({
        args: ['-v--foo'],
        options: { verbose: { type: 'boolean', short: 'v' } },
        allowPositionals: true,
        tokens: true,
    });
    deepStrictEqual(terminatedBooleanShort.positionals, ['--', '-f', '-o', '-o']);
    const separatedTerminator = parseArgs({
        args: ['-v-x-y'],
        options: { verbose: { type: 'boolean', short: 'v' } },
        allowPositionals: true,
        tokens: true,
    });
    deepStrictEqual(separatedTerminator.positionals, ['-x', '--', '-y']);
    const stringShortSuffix = parseArgs({
        args: ['-n-f'],
        options: { name: { type: 'string', short: 'n' } },
    });
    deepStrictEqual({ ...stringShortSuffix.values }, { name: '-f' });
    const separate = parseArgs({
        args: ['-vo', 'out.txt'],
        options: {
            verbose: { type: 'boolean', short: 'v' },
            output: { type: 'string', short: 'o' },
        },
        tokens: true,
    });
    deepStrictEqual({ ...separate.values }, { verbose: true, output: 'out.txt' });
    deepStrictEqual(separate.positionals, []);
    strictEqual(separate.tokens?.length, 2);
    deepStrictEqual(separate.tokens?.[1], {
        kind: 'option', name: 'output', rawName: '-o', index: 0, value: 'out.txt', inlineValue: false,
    });
    let typeReads = 0;
    const changingType = parseArgs({
        args: ['-vx', 'VALUE'],
        allowPositionals: true,
        options: {
            verbose: {
                short: 'v',
                get type(): 'boolean' | 'string' {
                    return ++typeReads === 1 ? 'boolean' : 'string';
                },
            },
        },
    });
    deepStrictEqual({ ...changingType.values }, { verbose: 'x' });
    deepStrictEqual(changingType.positionals, ['VALUE']);
    throws(() => parseArgs({ args: ['--unknown'], options: {} }), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
    throws(() => parseArgs({
        args: ['--no-flag=false'], allowNegative: true, options: { flag: { type: 'boolean' } },
    }), { code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' });
    throws(() => parseArgs({ args: ['--', 'x'], strict: false, allowPositionals: false }),
        { code: 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' });
    throws(() => parseArgs({ args: ['--name', '-5'], options: { name: { type: 'string' } } }),
        { code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE', message: /ambiguous/ });
    const hiddenOptions = {};
    Object.defineProperty(hiddenOptions, 'hidden', {
        value: { type: 'boolean', default: true }, enumerable: false,
    });
    deepStrictEqual({ ...parseArgs({ options: hiddenOptions }).values }, {});
    deepStrictEqual({ ...parseArgs({ args: ['--hidden'], options: hiddenOptions }).values }, { hidden: true });
});

Deno.test('util: parseArgs defaults to the current script arguments and preserves getter order', () => {
    const reads: string[] = [];
    const config = {
        get args() { reads.push('args'); return undefined; },
        get strict() { reads.push('strict'); return false; },
        get allowPositionals() { reads.push('allowPositionals'); return true; },
        get tokens() { reads.push('tokens'); return false; },
        get allowNegative() { reads.push('allowNegative'); return false; },
        get options() { reads.push('options'); return {}; },
    };
    deepStrictEqual(parseArgs(config).positionals, process.argv.slice(2));
    deepStrictEqual(reads, ['args', 'strict', 'allowPositionals', 'tokens', 'allowNegative', 'options']);
});

Deno.test('util: system error helpers expose errno map and validate arguments', () => {
    const map = getSystemErrorMap();
    const [code, [name, message]] = map.entries().next().value;
    strictEqual(getSystemErrorName(code), name);
    strictEqual(getSystemErrorMessage(code), message);
    map.get(code)![0] = 'changed';
    map.get(code)![1] = 'changed';
    strictEqual(getSystemErrorName(code), name);
    strictEqual(getSystemErrorMessage(code), message);
    deepStrictEqual(getSystemErrorMap().get(code), [name, message]);
    // Unmapped errno values get a synthetic name/message, never undefined.
    // Verified against Node v24.18.
    for (const lookup of [getSystemErrorName, getSystemErrorMessage]) {
        for (const code of [-424242, -0x80000001, -0x100000000]) {
            strictEqual(lookup(code), `Unknown system error ${code}`);
        }
        throws(() => Reflect.apply(lookup, undefined, []), TypeError);
        for (const invalid of [1, NaN, Infinity, -Infinity, -1.5, -Number.MAX_SAFE_INTEGER - 1]) {
            throws(() => lookup(invalid), RangeError);
        }
    }
});

Deno.test('util: MIMEType parses essence params and serializes updates', () => {
    const mime = new MIMEType('Text/HTML; Charset=UTF-8; boundary=abc');
    strictEqual(mime.type, 'text');
    strictEqual(mime.subtype, 'html');
    strictEqual(mime.essence, 'text/html');
    strictEqual(mime.params.get('charset'), 'UTF-8');
    strictEqual(mime.params.has('BOUNDARY'), true);
    mime.params.set('format', 'flowed');
    mime.params.delete('boundary');
    strictEqual(mime.toString(), 'text/html;charset=UTF-8;format=flowed');
});

Deno.test('util: MIMEType validates essence and keeps parseable first parameters', () => {
    throws(() => new MIMEType('text'), TypeError);
    throws(() => new MIMEType('/plain'), TypeError);
    throws(() => new MIMEType('text/'), TypeError);
    throws(() => new MIMEType('te xt/plain'), TypeError);

    const mime = new MIMEType('text/plain; foo="a;b"; foo=second; empty=; bad name=x; line=a\nb');
    strictEqual(mime.params.get('foo'), 'a;b');
    strictEqual(mime.params.get('empty'), null);
    strictEqual(mime.params.get('bad name'), null);
    strictEqual(mime.toString(), 'text/plain;foo="a;b"');

    const quoted = new MIMEType('text/plain;bad name=";a=wrong";a="first"junk;a=second;empty="";empty=x;tail="open\\');
    deepStrictEqual([...quoted.params], [['a', 'first'], ['empty', ''], ['tail', 'open\\']]);
    strictEqual(new MIMEType('text/plain;value= leading\u00a0 ').params.get('value'), ' leading\u00a0');
    strictEqual(new MIMEType('text/plain;\u212a=wrong;k=right').params.get('k'), 'right');
    throws(() => new MIMEType('text/plain\u00a0'), TypeError);
});

Deno.test('util: MIMEParams validates runtime updates and serializes quoted values', () => {
    const params = new MIMEParams();
    params.set('Charset', 'UTF-8');
    params.set('title', 'hello world');
    params.set('semi', 'a;b');

    deepStrictEqual([...params], [
        ['charset', 'UTF-8'],
        ['title', 'hello world'],
        ['semi', 'a;b'],
    ]);
    strictEqual(params.toString(), 'charset=UTF-8;title="hello world";semi="a;b"');

    throws(() => params.set('bad name', 'x'), TypeError);
    for (const value of ['line\nbreak', '\u0000', '\u007f', '\u0100']) {
        throws(() => params.set('ok', value), TypeError);
    }
    throws(() => params.set('\u212a', 'invalid'), TypeError);
    throws(() => Reflect.apply(params.set, params, ['missing-value']), TypeError);
    throws(() => Reflect.apply(params.get, params, []), TypeError);
});

Deno.test('util: aborted resolves for already and later aborted signals', async () => {
    const already = new AbortController();
    already.abort();
    strictEqual((await aborted(already.signal, {})).type, 'abort');

    const later = new AbortController();
    const event = aborted(later.signal, {});
    later.abort();
    strictEqual((await event).type, 'abort');
});

Deno.test('util: parseEnv follows Node dotenv quoting and comment rules', () => {
    const parsed = parseEnv([
        '# comment',
        'A=one#stripped',
        'export B="two\\n${A}"',
        "C='literal # ${A}'",
        'D=`tick # literal` # trailing comment',
        'E="multi',
        '  line" ignored trailing text',
        'IGNORED_WITHOUT_EQUALS',
    ].join('\n'));
    deepStrictEqual(parsed, {
        A: 'one',
        B: 'two\n${A}',
        C: 'literal # ${A}',
        D: 'tick # literal',
        E: 'multi\n  line',
    });
    strictEqual(Object.hasOwn(parseEnv('__proto__=hidden'), '__proto__'), false);
    deepStrictEqual(parseEnv('invalid line without assignment\n'.repeat(4096) + 'NEXT=first\nNEXT=last\n中=文'), {
        NEXT: 'last',
        中: '文',
    });
});
