import { strictEqual } from 'node:assert';
import * as timers from 'node:timers';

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

Deno.test('timers this-binding: queueMicrotask accepts every receiver', () => {
    for (const receiver of receivers) Reflect.apply(globalThis.queueMicrotask, receiver, [() => {}]);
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

Deno.test('timers this-binding: timers fire through explicit and method receivers', async () => {
    const table = { setTimeout: globalTimers.setTimeout };
    for (const receiver of [null, undefined, globalThis, table]) {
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
