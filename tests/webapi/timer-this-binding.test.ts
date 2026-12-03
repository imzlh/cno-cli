import { ok, strictEqual } from 'node:assert';
import * as timers from 'node:timers';

// ============================================================================
// Web API — timer receiver ("this") binding
//
// Node applies NO brand check to any timer entry point. Measured against Node
// v24.18.0, every one of these receivers is accepted for setTimeout,
// clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate and
// queueMicrotask, for both the globals and the `node:timers` exports:
//
//   bare/destructured call, method call on a plain object, .call(null),
//   .call(undefined), .call(globalThis), .call(arbitraryObject),
//   .call(timersModule), Reflect.apply(fn, arbitraryObject, args), .call(42)
//
// The reason it cannot be otherwise: in Node the globals and the module exports
// are the *same function objects* (`globalThis.setTimeout ===
// require('node:timers').setTimeout` is true), so `timers.setTimeout(...)` is
// itself a method call whose receiver is the module namespace. Any receiver
// validation would reject Node's own documented calling convention.
//
// This matters in practice because copying the timer functions onto a table and
// calling them as methods is exactly how sinon, @sinonjs/fake-timers and jest's
// useFakeTimers install and restore timers.
// ============================================================================

type AnyFn = (...args: unknown[]) => unknown;
const globalTimers = globalThis as unknown as Pick<typeof timers,
    'setTimeout' | 'setInterval' | 'setImmediate' | 'clearTimeout' | 'clearInterval' | 'clearImmediate'>;

const ARBITRARY = { marker: 'not-the-global' };

/** Every receiver Node accepts, as [name, thisArg] pairs. */
function receivers(): Array<[string, unknown]> {
    return [
        ['null', null],
        ['undefined', undefined],
        ['globalThis', globalThis],
        ['arbitrary object', ARBITRARY],
        ['node:timers namespace', timers],
        ['number 42', 42],
        ['zero', 0],
        ['empty string', ''],
        ['true', true],
        ['false', false],
        ['array', []],
        ['string', 'foo'],
        ['function', () => {}],
    ];
}

/**
 * Call `fn` with each receiver via .call and via Reflect.apply, collecting the
 * receivers that threw. Returns [] when the contract is met.
 */
function rejectedReceivers(fn: AnyFn, args: readonly unknown[], clear?: AnyFn): string[] {
    const failures: string[] = [];
    for (const [name, thisArg] of receivers()) {
        try {
            const handle = fn.call(thisArg, ...args);
            clear?.(handle);
        } catch (e) {
            failures.push(`.call(${name}) -> ${(e as Error).message}`);
        }
        try {
            const handle = Reflect.apply(fn, thisArg, args);
            clear?.(handle);
        } catch (e) {
            failures.push(`Reflect.apply(${name}) -> ${(e as Error).message}`);
        }
    }
    return failures;
}

// --- 1. The fake-timer installer pattern, verbatim -------------------------

Deno.test('timers this-binding: method call on a plain object is accepted (fake-timer pattern)', () => {
    // This is what sinon/@sinonjs/fake-timers/jest do: save the timer functions
    // onto a table, then call them as methods of that table.
    const saved = {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
        setImmediate: globalThis.setImmediate,
        clearImmediate: globalThis.clearImmediate,
    };

    const t = saved.setTimeout(() => {}, 10_000);
    ok(t !== undefined, 'saved.setTimeout must return a handle');
    saved.clearTimeout(t);

    const i = saved.setInterval(() => {}, 10_000);
    ok(i !== undefined, 'saved.setInterval must return a handle');
    saved.clearInterval(i);

    const im = saved.setImmediate(() => {});
    ok(im !== undefined, 'saved.setImmediate must return a handle');
    saved.clearImmediate(im);
});

// --- 2. Receiver matrix for both timer facades ------------------------------

for (const [name, facade] of [['global', globalTimers], ['node:timers', timers]] as const) {
    Deno.test(`timers this-binding: ${name} exports accept every receiver`, () => {
        for (const [schedule, cancel, args] of [
            ['setTimeout', 'clearTimeout', [() => {}, 10_000]],
            ['setInterval', 'clearInterval', [() => {}, 10_000]],
            ['setImmediate', 'clearImmediate', [() => {}]],
        ] as const) {
            const failures = rejectedReceivers(
                facade[schedule] as unknown as AnyFn,
                args,
                facade[cancel] as unknown as AnyFn,
            );
            strictEqual(failures.length, 0, `${schedule} rejected receivers: ${failures.join('; ')}`);
            const clearFailures = rejectedReceivers(facade[cancel] as unknown as AnyFn, [undefined]);
            strictEqual(clearFailures.length, 0, `${cancel} rejected receivers: ${clearFailures.join('; ')}`);
        }
    });
}

Deno.test('timers this-binding: queueMicrotask accepts every receiver', () => {
    const failures = rejectedReceivers(globalThis.queueMicrotask as unknown as AnyFn, [() => {}]);
    strictEqual(failures.length, 0, `queueMicrotask rejected receivers: ${failures.join('; ')}`);
});

Deno.test('timers this-binding: global Immediate callback receives its handle', async () => {
    let handle: unknown;
    const receiver = await new Promise<unknown>((resolve) => {
        handle = globalThis.setImmediate(function(this: unknown) {
            resolve(this);
        });
    });
    strictEqual(receiver, handle);
});

// --- 4. Destructuring keeps working ---------------------------------------

Deno.test('timers this-binding: destructured globals work with an undefined receiver', () => {
    const { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci } = globalThis;
    const t = st(() => {}, 10_000);
    ct(t);
    const i = si(() => {}, 10_000);
    ci(i);
});

// --- 5. Explicit receivers preserve timer delivery ------------------------

Deno.test('timers this-binding: timers fire through explicit and method receivers', async () => {
    const table = { setTimeout: globalTimers.setTimeout };
    for (const receiver of [null, globalThis, table]) {
        let handle: ReturnType<typeof globalTimers.setTimeout> | undefined;
        let deadline: ReturnType<typeof globalTimers.setTimeout> | undefined;
        try {
            const fired = await new Promise<boolean>((resolve) => {
                deadline = globalTimers.setTimeout(() => resolve(false), 2000);
                const callback = () => resolve(true);
                handle = receiver === table
                    ? table.setTimeout(callback, 1)
                    : globalTimers.setTimeout.call(receiver, callback, 1);
            });
            strictEqual(fired, true, 'timer scheduled through an explicit receiver never fired');
        } finally {
            globalTimers.clearTimeout(handle);
            globalTimers.clearTimeout(deadline);
        }
    }
});
