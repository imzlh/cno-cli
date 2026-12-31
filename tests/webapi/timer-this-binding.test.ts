import { deepStrictEqual, strictEqual } from 'node:assert';
import * as timers from 'node:timers';
import { withTimeout } from '../_helpers/timeout.ts';

const globalTimers = globalThis as unknown as Pick<typeof timers,
    'setTimeout' | 'setInterval' | 'setImmediate' | 'clearTimeout' | 'clearInterval' | 'clearImmediate'>;

// Timer entry points accept arbitrary receivers, including fake-timer tables.
const receivers: unknown[] = [null, undefined, globalThis, {}, timers, 42, 0, '', true, false, [], 'foo', () => {}, Object.prototype];

for (const [name, facade] of [['global', globalTimers], ['node:timers', timers]] as const) {
    Deno.test(`timers this-binding: ${name} exports accept every receiver`, () => {
        for (const [schedule, cancel, args] of [
            ['setTimeout', 'clearTimeout', [() => {}, 10_000]],
            ['setInterval', 'clearInterval', [() => {}, 10_000]],
            ['setImmediate', 'clearImmediate', [() => {}]],
        ] as const) {
            for (const receiver of receivers) {
                const handle = Reflect.apply(facade[schedule], receiver, args);
                try {
                    Reflect.apply(facade[cancel], receiver, [handle]);
                    Reflect.apply(facade[cancel], receiver, [undefined]);
                } finally {
                    Reflect.apply(facade[cancel], undefined, [handle]);
                }
            }
        }
    });
}

Deno.test('timers this-binding: queueMicrotask runs once per arbitrary receiver', async () => {
    const seen: unknown[] = [];
    for (const receiver of receivers) Reflect.apply(globalThis.queueMicrotask, receiver, [() => seen.push(receiver)]);
    await Promise.resolve();
    deepStrictEqual(seen, receivers);
});

Deno.test('timers this-binding: global Immediate callback receives its handle', async () => {
    const fired = Promise.withResolvers<unknown>();
    const handle = globalTimers.setImmediate(function(this: unknown) { fired.resolve(this); });
    try {
        strictEqual(await withTimeout(fired.promise), handle);
    } finally {
        globalTimers.clearImmediate(handle);
    }
});

Deno.test('timers this-binding: timers fire through explicit and method receivers', async () => {
    const table = { setTimeout: globalTimers.setTimeout };
    for (const receiver of [null, undefined, globalThis, table]) {
        const fired = Promise.withResolvers<void>();
        const handle = receiver === table
            ? table.setTimeout(fired.resolve, 1)
            : globalTimers.setTimeout.call(receiver, fired.resolve, 1);
        try {
            await withTimeout(fired.promise, 2000, 'explicit receiver timeout');
        } finally {
            globalTimers.clearTimeout(handle);
        }
    }
});
