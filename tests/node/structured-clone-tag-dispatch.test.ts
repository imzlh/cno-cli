// Node v24.18.0 fidelity: dispatch must use internal slots, without reading
// user-defined tags or valueOf. Tags and prototypes cannot establish a brand,
// especially across realms or after prototype surgery.
// Check both live source and the global's bundled copy; the latter needs a rebuild.
import { strictEqual, deepStrictEqual, ok, throws } from 'node:assert';
import { structuredCloneWithTransfer } from '../../cno/src/node/_internal/structured-clone.ts';

type CloneFn = <T>(value: T) => T;

const ENTRIES: ReadonlyArray<readonly [string, CloneFn]> = [
    ['source', structuredCloneWithTransfer],
    ['global', structuredClone],
];

const tagOf = (v: unknown): string => Object.prototype.toString.call(v);

// --- 1. @@toStringTag spoof --------------------------------------------------

Deno.test('structuredClone: @@toStringTag spoof does not fabricate a Map', () => {
    for (const [name, clone] of ENTRIES) {
        const spoof = { [Symbol.toStringTag]: 'Map', real: 1 };
        const out = clone(spoof) as Record<string, unknown> & { get?: unknown };
        strictEqual(out instanceof Map, false, `${name}: must not become a real Map`);
        strictEqual(typeof out.get, 'undefined', `${name}: must not gain Map.get`);
        strictEqual(out.real, 1, `${name}: own data must survive`);
        // Symbol keys, including the spoofed tag, are not cloned.
        strictEqual(tagOf(out), '[object Object]', `${name}: the spoofed tag must not be copied`);
        strictEqual(
            Object.getOwnPropertySymbols(out).length,
            0,
            `${name}: no symbol keys may survive the clone`,
        );
    }
});

Deno.test('structuredClone: @@toStringTag spoof does not fabricate a boxed Number or a view', () => {
    const spoofs: ReadonlyArray<readonly [string, number]> = [
        ['Number', 2],
        ['Uint8Array', 3],
        ['ArrayBuffer', 4],
    ];
    for (const [name, clone] of ENTRIES) {
        for (const [tag, real] of spoofs) {
            deepStrictEqual(clone({ [Symbol.toStringTag]: tag, real }), { real }, `${name}: ${tag} spoof stays plain`);
        }
    }
});

Deno.test('structuredClone: a REAL Map tagged as Object is still cloned as a Map', () => {
    for (const [name, clone] of ENTRIES) {
        const map = new Map<string, string>([['k', 'v']]);
        Object.defineProperty(map, Symbol.toStringTag, { value: 'Object', configurable: true });
        const out = clone(map);
        ok(out instanceof Map, `${name}: must remain a real Map`);
        strictEqual(out.size, 1, `${name}: entries must survive`);
        strictEqual(out.get('k'), 'v', `${name}: the entry must be intact`);
    }
});

Deno.test('structuredClone: a REAL Date tagged as Object keeps its time value', () => {
    for (const [name, clone] of ENTRIES) {
        const date = new Date(5000);
        Object.defineProperty(date, Symbol.toStringTag, { value: 'Object', configurable: true });
        const out = clone(date);
        ok(out instanceof Date, `${name}: must remain a real Date`);
        strictEqual(out.getTime(), 5000, `${name}: the time value must survive`);
    }
});

Deno.test('structuredClone: a @@toStringTag getter is never invoked, and never rethrown', () => {
    // Brand checks must not read @@toStringTag, even when its getter throws.
    for (const [name, clone] of ENTRIES) {
        let hits = 0;
        const counted: Record<string, unknown> = { real: 5 };
        Object.defineProperty(counted, Symbol.toStringTag, {
            get() { hits++; return 'Map'; },
            configurable: true,
        });
        const out = clone(counted) as Record<string, unknown>;
        strictEqual(hits, 0, `${name}: the @@toStringTag getter must not be invoked (node: 0)`);
        strictEqual(out.real, 5, `${name}: own data must survive`);

        const boom: Record<string, unknown> = { real: 6 };
        Object.defineProperty(boom, Symbol.toStringTag, {
            get() { throw new Error('tag getter must never run'); },
            configurable: true,
        });
        const survived = clone(boom) as Record<string, unknown>;
        strictEqual(survived.real, 6, `${name}: a throwing tag getter must not surface (node: no throw)`);
    }
});

// --- 2. boxed primitives -----------------------------------------------------

Deno.test('structuredClone: boxed primitives keep their type and value', () => {
    for (const [name, clone] of ENTRIES) {
        const num = clone(new Number(42));
        strictEqual(tagOf(num), '[object Number]', `${name}: boxed Number tag`);
        strictEqual(num.valueOf(), 42, `${name}: boxed Number value`);
        strictEqual(typeof num, 'object', `${name}: must NOT be unboxed to a primitive`);

        const str = clone(new String('hi'));
        strictEqual(typeof str, 'object', `${name}: String must remain boxed`);
        strictEqual(tagOf(str), '[object String]', `${name}: boxed String tag`);
        strictEqual(str.valueOf(), 'hi', `${name}: boxed String value`);
        strictEqual(str.length, 2, `${name}: boxed String length`);

        const bool = clone(new Boolean(true));
        strictEqual(typeof bool, 'object', `${name}: Boolean must remain boxed`);
        strictEqual(tagOf(bool), '[object Boolean]', `${name}: boxed Boolean tag`);
        strictEqual(bool.valueOf(), true, `${name}: boxed Boolean value`);

        const big = clone(Object(7n));
        strictEqual(tagOf(big), '[object BigInt]', `${name}: boxed BigInt tag`);
        strictEqual(big.valueOf(), 7n, `${name}: boxed BigInt value`);
    }
});

Deno.test('structuredClone: a boxed Number reprototyped to Object.prototype is still boxed', () => {
    // Only [[NumberData]] identifies the value after prototype surgery.
    for (const [name, clone] of ENTRIES) {
        const boxed = new Number(11);
        Object.setPrototypeOf(boxed, Object.prototype);
        const out = clone(boxed);
        strictEqual(tagOf(out), '[object Number]', `${name}: must still be recognised as boxed`);
        strictEqual(Number.prototype.valueOf.call(out), 11, `${name}: value must survive`);
    }
});

// --- 3. Map with object keys -------------------------------------------------

Deno.test('structuredClone: Map with object keys clones keys and values deeply', () => {
    for (const [name, clone] of ENTRIES) {
        const key = { id: 1 };
        const source = new Map<unknown, unknown>([[key, { v: 2 }], ['s', 3]]);
        const out = clone(source);

        ok(out instanceof Map, `${name}: must be a Map`);
        strictEqual(out.size, 2, `${name}: size`);
        strictEqual(out.get('s'), 3, `${name}: string key`);

        const clonedKey = [...out.keys()].find((k) => typeof k === 'object') as { id: number };
        ok(clonedKey, `${name}: the object key must be present`);
        ok(clonedKey !== key, `${name}: the object key must be a CLONE, not the original`);
        strictEqual(clonedKey.id, 1, `${name}: key contents`);
        deepStrictEqual(out.get(clonedKey), { v: 2 }, `${name}: the value must be keyed by the clone`);
    }
});

Deno.test('structuredClone: Map/Set preserve identity of a shared member', () => {
    for (const [name, clone] of ENTRIES) {
        const shared = { s: 1 };
        const out = clone({ m: new Map([['a', shared]]), s: new Set([shared]), direct: shared });
        const viaMap = (out.m as Map<string, unknown>).get('a');
        const viaSet = [...(out.s as Set<unknown>)][0];
        strictEqual(viaMap, viaSet, `${name}: Map and Set members must be the same clone`);
        strictEqual(viaMap, out.direct, `${name}: and the same as the direct reference`);
        ok(viaMap !== shared, `${name}: but detached from the input`);
    }
});

Deno.test('structuredClone: a self-referential Map survives', () => {
    for (const [name, clone] of ENTRIES) {
        const map = new Map<string, unknown>();
        map.set('self', map);
        const out = clone(map);
        ok(out instanceof Map, `${name}: must be a Map`);
        strictEqual(out.get('self'), out, `${name}: the cycle must point at the clone`);
    }
});

// --- 4. non-zero byteOffset views -------------------------------------------

Deno.test('structuredClone: TypedArray with a non-zero byteOffset keeps its window', () => {
    for (const [name, clone] of ENTRIES) {
        const buffer = new ArrayBuffer(16);
        const view = new Uint16Array(buffer, 4, 3);
        view[0] = 7;
        view[2] = 9;
        const out = clone(view);

        strictEqual(tagOf(out), '[object Uint16Array]', `${name}: constructor must be preserved`);
        strictEqual(out.byteOffset, 4, `${name}: byteOffset`);
        strictEqual(out.length, 3, `${name}: element length`);
        strictEqual(out.byteLength, 6, `${name}: byteLength`);
        strictEqual(out.buffer.byteLength, 16, `${name}: the whole backing buffer is cloned`);
        strictEqual(out[0], 7, `${name}: the window must address the right bytes`);
        strictEqual(out[2], 9, `${name}: and the last element too`);
    }
});

Deno.test('structuredClone: DataView with a non-zero byteOffset keeps its window', () => {
    for (const [name, clone] of ENTRIES) {
        const dv = new DataView(new ArrayBuffer(16), 4, 8);
        dv.setFloat64(0, 1.5);
        const out = clone(dv);
        strictEqual(tagOf(out), '[object DataView]', `${name}: must remain a DataView`);
        strictEqual(out.byteOffset, 4, `${name}: byteOffset`);
        strictEqual(out.byteLength, 8, `${name}: byteLength`);
        strictEqual(out.getFloat64(0), 1.5, `${name}: contents`);
        strictEqual(out.buffer.byteLength, 16, `${name}: backing buffer size`);
    }
});

Deno.test('structuredClone: two views over one buffer still share one buffer', () => {
    for (const [name, clone] of ENTRIES) {
        const buffer = new ArrayBuffer(8);
        const out = clone({ x: new Uint8Array(buffer, 0, 4), y: new Uint8Array(buffer, 4, 4) });
        strictEqual(out.x.buffer, out.y.buffer, `${name}: the buffer must be cloned ONCE`);
        strictEqual(out.x.buffer.byteLength, 8, `${name}: and kept whole`);
    }
});

Deno.test('structuredClone: a view reprototyped to Object.prototype is still a view', () => {
    // Removing the prototype tag leaves the view's internal slots intact.
    for (const [name, clone] of ENTRIES) {
        const view = new Uint8Array([1, 2]);
        Object.setPrototypeOf(view, Object.prototype);
        const out = clone(view);
        strictEqual(tagOf(out), '[object Uint8Array]', `${name}: must still clone as a view`);
        strictEqual(out.length, 2, `${name}: length`);
        strictEqual(out[0], 1, `${name}: contents`);
    }
});

// --- 5. throwing valueOf ----------------------------------------------------

Deno.test('structuredClone: a non-enumerable valueOf is never invoked', () => {
    for (const [name, clone] of ENTRIES) {
        for (const throwing of [true, false]) {
            let hits = 0;
            const real = throwing ? 10 : 11;
            const value = { real };
            Object.defineProperty(value, 'valueOf', {
                value() {
                    hits++;
                    if (throwing) throw new Error('valueOf must not be called');
                    return 77;
                },
                enumerable: false,
                configurable: true,
            });
            const out = clone(value);
            strictEqual(hits, 0, `${name}: valueOf must not be invoked (node: 0 invocations)`);
            strictEqual(out.real, real, `${name}: own data survives`);
            deepStrictEqual(Object.keys(out), ['real'], `${name}: non-enumerable valueOf is not copied`);
            strictEqual(tagOf(out), '[object Object]', `${name}: stays an ordinary object`);
        }
    }
});

Deno.test('structuredClone: a prototype-side throwing valueOf does not break the clone', () => {
    for (const [name, clone] of ENTRIES) {
        const proto = { valueOf() { throw new Error('proto valueOf must not be called'); } };
        const value = Object.create(proto) as Record<string, unknown>;
        value.real = 12;
        const out = clone(value) as Record<string, unknown>;
        strictEqual(out.real, 12, `${name}: the clone must succeed`);
        deepStrictEqual(Object.keys(out), ['real'], `${name}: only own enumerable keys are copied`);
    }
});

Deno.test('structuredClone: an own ENUMERABLE valueOf still throws, because it is a function', () => {
    // Ignoring valueOf for dispatch must not make enumerable functions cloneable.
    for (const [name, clone] of ENTRIES) {
        throws(
            () => clone({ real: 9, valueOf: () => 123 }),
            { name: 'DataCloneError', code: 25 },
            `${name}: an own enumerable function property must still throw`,
        );
    }
});

// --- 6. the fast path must not swallow the uncloneable ----------------------

Deno.test('structuredClone: uncloneable values still throw DataCloneError', () => {
    const uncloneable: ReadonlyArray<readonly [string, () => unknown]> = [
        ['function', () => function f() {}],
        ['nested function', () => ({ ok: 1, bad: () => {} })],
        ['boxed Symbol', () => Object(Symbol('s'))],
        ['Promise', () => Promise.resolve(1)],
        ['WeakMap', () => new WeakMap()],
        ['WeakSet', () => new WeakSet()],
        ['WeakRef', () => new WeakRef({})],
        ['Proxy', () => new Proxy({ a: 1 }, {})],
    ];
    for (const [name, clone] of ENTRIES) {
        for (const [label, make] of uncloneable) {
            throws(
                () => clone(make()),
                { name: 'DataCloneError', code: 25 },
                `${name}: ${label} must still throw DataCloneError`,
            );
        }
    }
});

Deno.test('structuredClone: a Proxy in the prototype chain cannot run has traps', () => {
    let hits = 0;
    const proxyPrototype = new Proxy({}, {
        has() {
            hits++;
            throw new Error('prototype has trap must not run');
        },
    });
    const source = Object.create(proxyPrototype) as { value: number };
    source.value = 7;
    const clone = structuredCloneWithTransfer(source);
    strictEqual(clone.value, 7);
    strictEqual(hits, 0);
});

Deno.test('structuredClone: platform objects with internal slots still throw', () => {
    // Platform objects may have no tag; ordinary-looking objects can still be uncloneable.
    const cases: ReadonlyArray<readonly [string, () => unknown]> = [
        ['URL', () => new URL('https://e.x/p?q=1')],
        ['URLSearchParams', () => new URLSearchParams()],
        ['Headers', () => new Headers()],
        ['Request', () => new Request('https://e.x/')],
        ['Response', () => new Response('body')],
        ['ReadableStream', () => new ReadableStream()],
        ['WritableStream', () => new WritableStream()],
        ['TransformStream', () => new TransformStream()],
    ];
    for (const [name, clone] of ENTRIES) {
        for (const [label, make] of cases) {
            let instance: unknown;
            try {
                instance = make();
            } catch {
                continue; // constructor unavailable in this build; not this test's subject
            }
            throws(
                () => clone(instance),
                { name: 'DataCloneError', code: 25 },
                `${name}: ${label} must still be rejected`,
            );
        }
    }
});

Deno.test('structuredClone: a subclass of a rejected platform class is still rejected', () => {
    class MyUrl extends URL {}
    for (const [name, clone] of ENTRIES) {
        throws(
            () => clone(new MyUrl('https://e.x/')),
            { name: 'DataCloneError' },
            `${name}: subclass must be rejected too`,
        );
    }
});

// --- 7. cross-realm ---------------------------------------------------------
// Foreign instanceof checks cannot establish the source's brand.

Deno.test('structuredClone: cross-realm values clone by internal slot, not by instanceof', async () => {
    const vm = await import('node:vm');
    const build = (expr: string): unknown => vm.runInNewContext(`(${expr})`);

    for (const [name, clone] of ENTRIES) {
        const plain = clone(build('({a:1})')) as { a: number };
        strictEqual(plain.a, 1, `${name}: cross-realm plain object`);

        const date = clone(build('new Date(777000)')) as Date;
        ok(date instanceof Date, `${name}: cross-realm Date must clone into THIS realm`);
        strictEqual(date.getTime(), 777000, `${name}: cross-realm Date value`);

        const map = clone(build('new Map([["k","v"]])')) as Map<string, string>;
        ok(map instanceof Map, `${name}: cross-realm Map`);
        strictEqual(map.get('k'), 'v', `${name}: cross-realm Map entry`);

        const set = clone(build('new Set([3])')) as Set<number>;
        ok(set instanceof Set, `${name}: cross-realm Set`);
        strictEqual(set.size, 1, `${name}: cross-realm Set size`);

        const boxed = clone(build('new Number(21)'));
        strictEqual(tagOf(boxed), '[object Number]', `${name}: cross-realm boxed Number`);
        strictEqual(Number.prototype.valueOf.call(boxed), 21, `${name}: cross-realm boxed value`);

        const err = clone(build('new TypeError("cr err")')) as Error;
        strictEqual(err.name, 'TypeError', `${name}: cross-realm Error name`);
        strictEqual(err.message, 'cr err', `${name}: cross-realm Error message`);

        const view = clone(build('new Uint8Array([9,8])')) as Uint8Array;
        strictEqual(tagOf(view), '[object Uint8Array]', `${name}: cross-realm typed array`);
        strictEqual(view[0], 9, `${name}: cross-realm typed array contents`);

        const dv = clone(build('new DataView(new ArrayBuffer(8), 2, 4)')) as DataView;
        strictEqual(tagOf(dv), '[object DataView]', `${name}: cross-realm DataView`);
        strictEqual(dv.byteOffset, 2, `${name}: cross-realm DataView offset`);
        strictEqual(dv.byteLength, 4, `${name}: cross-realm DataView length`);
    }
});

// --- 8. the ordinary-object fast path itself --------------------------------

Deno.test('structuredClone: the ordinary-object fast path preserves clone semantics', () => {
    for (const [name, clone] of ENTRIES) {
        // getters are INVOKED and materialised as data properties
        let calls = 0;
        const withGetter = clone({ get g() { calls++; return 5; } }) as Record<string, unknown>;
        strictEqual(calls, 1, `${name}: the getter must be invoked exactly once`);
        strictEqual(withGetter.g, 5, `${name}: the value must be materialised`);
        const descriptor = Object.getOwnPropertyDescriptor(withGetter, 'g');
        ok(descriptor && !descriptor.get, `${name}: the accessor must NOT be copied as an accessor`);
        strictEqual(descriptor!.writable, true, `${name}: and must be a writable data property`);

        const savedReflectGet = Reflect.get;
        const replacements: Array<typeof Reflect.get> = [
            () => 99,
            () => { throw new Error('Reflect.get must not read cloned properties'); },
        ];
        for (const replacement of replacements) {
            const reads: string[] = [];
            const source = {
                get first() {
                    reads.push('first');
                    Reflect.get = replacement;
                    return 1;
                },
                get second() {
                    reads.push('second');
                    return this === source ? 2 : 3;
                },
            };
            let afterGetters: typeof source;
            try {
                afterGetters = clone(source);
            } finally {
                Reflect.get = savedReflectGet;
            }
            deepStrictEqual(reads, ['first', 'second'], `${name}: getters run in key order`);
            deepStrictEqual(afterGetters, { first: 1, second: 2 }, `${name}: getters retain their receiver`);
        }

        // non-enumerable properties are skipped
        const hidden: Record<string, unknown> = {};
        Object.defineProperty(hidden, 'hidden', { value: 1, enumerable: false });
        hidden.shown = 2;
        const afterHidden = clone(hidden) as Record<string, unknown>;
        deepStrictEqual(Object.keys(afterHidden), ['shown'], `${name}: only enumerable keys`);
        strictEqual('hidden' in afterHidden, false, `${name}: the hidden key must be absent`);

        // symbol keys are skipped
        const symbolKeyed = clone({ [Symbol('k')]: 1, n: 2 }) as Record<string, unknown>;
        deepStrictEqual(Object.keys(symbolKeyed), ['n'], `${name}: string keys only`);
        strictEqual(Object.getOwnPropertySymbols(symbolKeyed).length, 0, `${name}: no symbol keys`);

        // Source prototypes are not serialized, including a null prototype.
        const nullProto = Object.create(null) as Record<string, unknown>;
        nullProto.a = 1;
        const afterNull = clone(nullProto) as Record<string, unknown>;
        strictEqual(
            Object.getPrototypeOf(afterNull),
            Object.prototype,
            `${name}: a null-prototype source clones to an ordinary object, as in node`,
        );
        strictEqual(afterNull.a, 1, `${name}: contents preserved`);

        // cycles and shared references
        const shared = { s: 1 };
        const graph = clone({ a: shared, b: shared }) as Record<string, unknown>;
        strictEqual(graph.a, graph.b, `${name}: a shared reference must stay ONE object`);
        ok(graph.a !== shared, `${name}: and be detached from the input`);

        const cyclic: Record<string, unknown> = { n: 1 };
        cyclic.self = cyclic;
        const afterCycle = clone(cyclic) as Record<string, unknown>;
        strictEqual(afterCycle.self, afterCycle, `${name}: the cycle must close on the clone`);

        // arrays keep holes, extra props and array-ness
        const sparse: number[] & { extra?: string } = [1];
        sparse[3] = 4;
        sparse.extra = 'e';
        const afterSparse = clone(sparse) as number[] & { extra?: string };
        ok(Array.isArray(afterSparse), `${name}: must remain an Array`);
        strictEqual(afterSparse.length, 4, `${name}: length preserved`);
        strictEqual(1 in afterSparse, false, `${name}: holes preserved`);
        strictEqual(afterSparse.extra, 'e', `${name}: extra properties preserved`);

        // an own __proto__ key must not pollute
        const polluting = JSON.parse('{"__proto__": {"polluted": true}}');
        const afterProto = clone(polluting) as Record<string, unknown>;
        ok(
            Object.prototype.hasOwnProperty.call(afterProto, '__proto__'),
            `${name}: __proto__ must stay an OWN property`,
        );
        strictEqual(
            (Object.prototype as Record<string, unknown>).polluted,
            undefined,
            `${name}: Object.prototype must not be polluted`,
        );
        strictEqual(Object.getPrototypeOf(afterProto), Object.prototype, `${name}: prototype intact`);
    }
});

Deno.test('structuredClone: Errors keep name, message, cause and stack', () => {
    for (const [name, clone] of ENTRIES) {
        const withCause = clone(new Error('outer', { cause: { deep: 1 } }));
        strictEqual(withCause.name, 'Error', `${name}: name`);
        strictEqual(withCause.message, 'outer', `${name}: message`);
        deepStrictEqual(withCause.cause, { deep: 1 }, `${name}: cause is cloned`);
        strictEqual(
            Object.keys(withCause).includes('cause'),
            false,
            `${name}: cause must be non-enumerable, as in node`,
        );

        const typed = clone(new TypeError('boom'));
        strictEqual(typed.name, 'TypeError', `${name}: subclass name preserved`);
        strictEqual(typed.message, 'boom', `${name}: subclass message preserved`);
        ok(typed instanceof Error, `${name}: must be a real Error`);
        strictEqual(typeof typed.stack, 'string', `${name}: stack must be a string`);
    }
});

Deno.test('structuredClone: RegExp keeps source and flags, and resets lastIndex', () => {
    for (const [name, clone] of ENTRIES) {
        const re = /ab(c)/gimsuy;
        re.lastIndex = 2;
        const out = clone(re);
        strictEqual(out.source, 'ab(c)', `${name}: source`);
        strictEqual(out.flags, 'gimsuy', `${name}: flags`);
        strictEqual(out.lastIndex, 0, `${name}: lastIndex resets, as in node`);
    }
});

// --- 10. the tag must not be trusted beyond its slot-derived meaning ---------
// Deleting inherited @@toStringTag can make a real builtin look like an ordinary object.

/** Delete a prototype's @@toStringTag for the duration of `body`, then restore it. */
function withoutToStringTag(proto: object, body: () => void): void {
    const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag);
    try {
        delete (proto as Record<symbol, unknown>)[Symbol.toStringTag];
        body();
    } finally {
        if (descriptor) Object.defineProperty(proto, Symbol.toStringTag, descriptor);
    }
}

Deno.test('structuredClone: a SharedArrayBuffer survives even with its prototype tag deleted', () => {
    if (typeof SharedArrayBuffer !== 'function') return; // not built with SAB support
    for (const [name, clone] of ENTRIES) {
        withoutToStringTag(SharedArrayBuffer.prototype, () => {
            const sab = new SharedArrayBuffer(8);
            new Uint8Array(sab)[0] = 9;
            // Precondition: the tag really is gone, so the value now LOOKS ordinary.
            strictEqual(tagOf(sab), '[object Object]', `${name}: precondition, tag is deleted`);

            const out = clone(sab) as SharedArrayBuffer;
            strictEqual(
                out.byteLength,
                8,
                `${name}: the payload must survive. byteLength === undefined here means the ` +
                `SharedArrayBuffer was mistaken for a plain object and its bytes were dropped.`,
            );
            strictEqual(new Uint8Array(out)[0], 9, `${name}: contents must survive`);
        });
    }
});

Deno.test('structuredClone: Promise and WeakMap still throw with their prototype tags deleted', () => {
    const cases: ReadonlyArray<readonly [string, object, () => unknown]> = [
        ['Promise', Promise.prototype, () => Promise.resolve(1)],
        ['WeakMap', WeakMap.prototype, () => new WeakMap()],
    ];
    for (const [name, clone] of ENTRIES) {
        for (const [label, prototype, make] of cases) {
            withoutToStringTag(prototype, () => {
                const value = make();
                strictEqual(tagOf(value), '[object Object]', `${name}: precondition, ${label} tag deleted`);
                throws(
                    () => clone(value),
                    { name: 'DataCloneError' },
                    `${name}: ${label} must still be rejected`,
                );
            });
        }
    }
});

Deno.test('structuredClone: Map and TypedArray survive with their prototype tags deleted', () => {
    for (const [name, clone] of ENTRIES) {
        withoutToStringTag(Map.prototype, () => {
            const map = new Map([['k', 'v']]);
            strictEqual(tagOf(map), '[object Object]', `${name}: precondition, Map tag deleted`);
            const out = clone(map);
            ok(out instanceof Map, `${name}: must still clone as a Map`);
            strictEqual(out.get('k'), 'v', `${name}: entries must survive`);
        });
        // Typed arrays share one tag, on %TypedArray%.prototype.
        withoutToStringTag(Object.getPrototypeOf(Uint8Array.prototype) as object, () => {
            const view = new Uint8Array([1, 2]);
            strictEqual(tagOf(view), '[object Object]', `${name}: precondition, TypedArray tag deleted`);
            const out = clone(view);
            strictEqual(out.length, 2, `${name}: length must survive`);
            strictEqual(out[0], 1, `${name}: contents must survive`);
        });
    }
});

Deno.test('structuredClone: boxed BigInt and Symbol survive their prototype tags being deleted', () => {
    // Tags can change after import; load-time integrity checks are insufficient.
    for (const [name, clone] of ENTRIES) {
        withoutToStringTag(BigInt.prototype, () => {
            const boxed = Object(7n);
            strictEqual(tagOf(boxed), '[object Object]', `${name}: precondition, BigInt tag deleted`);
            const out = clone(boxed);
            strictEqual(
                BigInt.prototype.valueOf.call(out),
                7n,
                `${name}: the BigInt value must survive`,
            );
        });
        withoutToStringTag(Symbol.prototype, () => {
            const boxed = Object(Symbol('x'));
            strictEqual(tagOf(boxed), '[object Object]', `${name}: precondition, Symbol tag deleted`);
            throws(
                () => clone(boxed),
                { name: 'DataCloneError' },
                `${name}: a Symbol object must still throw`,
            );
        });
    }
});

Deno.test('structuredClone: cloning 2000 plain objects preserves data and identity', () => {
    const input: Array<{ x: number }> = [];
    for (let i = 0; i < 2000; i++) input.push({ x: i });

    const out = structuredCloneWithTransfer(input);
    strictEqual(out.length, 2000, 'every element must be cloned');
    strictEqual(out[0].x, 0, 'first element');
    strictEqual(out[1999].x, 1999, 'last element');
    ok(out[0] !== input[0], 'elements must be clones, not the originals');
});
