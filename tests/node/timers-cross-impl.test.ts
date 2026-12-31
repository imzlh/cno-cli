import { deepStrictEqual, notStrictEqual, strictEqual, throws } from 'node:assert';
import * as timers from 'node:timers';
import * as timerPromises from 'node:timers/promises';
import { withTimeout } from '../_helpers/timeout';

const nativeTimers = import.meta.use('timers');

const globalTimers = globalThis as unknown as Pick<typeof timers,
    'setTimeout' | 'setInterval' | 'setImmediate' | 'clearTimeout' | 'clearInterval' | 'clearImmediate'>;
const facades = [['global', globalTimers], ['module', timers]] as const;

Deno.test('timers cross-impl: clearing native timer ids removes the matching native handle', () => {
    for (const [, facade] of facades) {
        for (const schedule of [nativeTimers.setTimeout, nativeTimers.setInterval]) {
            for (const clear of [facade.clearTimeout, facade.clearInterval]) {
                for (const numeric of [true, false]) {
                    const id = schedule(() => {}, 60_000);
                    try {
                        strictEqual(nativeTimers.hasRef(id), true);
                        clear(numeric ? id : String(id));
                        throws(() => nativeTimers.hasRef(id), /timer not found/);
                    } finally {
                        nativeTimers.clearTimeout(id);
                    }
                }
            }
        }
        const id = nativeTimers.setImmediate(() => {});
        try {
            strictEqual(nativeTimers.hasRefImmediate(id), true);
            facade.clearImmediate(id as never);
            throws(() => nativeTimers.hasRefImmediate(id), /timer not found/);
        } finally {
            nativeTimers.clearImmediate(id);
        }
    }
});

for (const [from, create] of facades) {
    for (const [via, cancel] of facades) {
        Deno.test('timers cross-impl: ' + from + ' timers cannot refresh after ' + via + ' cancellation', async () => {
            for (const kind of ['timeout', 'interval', 'completed']) {
                const schedule = kind === 'interval' ? create.setInterval : create.setTimeout;
                for (const clear of [cancel.clearTimeout, cancel.clearInterval]) {
                    for (const numeric of [true, false]) {
                        const fired = Promise.withResolvers<void>();
                        const timer = schedule(fired.resolve, 1);
                        try {
                            if (kind === 'completed') await withTimeout(fired.promise);
                            else strictEqual(nativeTimers.hasRef(Number(timer)), true);
                            if (numeric) timer.unref();
                            clear(numeric ? Number(timer) : timer);
                            throws(() => nativeTimers.hasRef(Number(timer)), /timer not found/, kind);
                            strictEqual(timer.hasRef(), !numeric);
                            strictEqual(timer.unref().hasRef(), false);
                            strictEqual(timer.ref().hasRef(), true);
                            strictEqual(timer.refresh(), timer);
                            throws(() => nativeTimers.hasRef(Number(timer)), /timer not found/, kind);
                        } finally {
                            nativeTimers.clearTimeout(Number(timer));
                        }
                    }
                }
            }
        });

        Deno.test('timers cross-impl: ' + via + ' can cancel ' + from + ' immediates without mixing timer kinds', async () => {
            for (const numeric of [true, false]) {
                const handle = create.setImmediate(() => {});
                try {
                    strictEqual(handle._destroyed, false);
                    strictEqual(handle.hasRef(), true);
                    strictEqual(handle.unref(), handle);
                    strictEqual(handle.hasRef(), false);
                    strictEqual(handle.ref().hasRef(), true);
                    cancel.clearImmediate(numeric ? Number(handle) as never : handle);
                    throws(() => nativeTimers.hasRefImmediate(Number(handle)), /timer not found/);
                    strictEqual(handle._destroyed, true);
                    strictEqual(handle.ref(), handle);
                    strictEqual(handle.hasRef(), false);
                    strictEqual(handle.unref(), handle);
                    handle[Symbol.dispose]();
                } finally {
                    nativeTimers.clearImmediate(Number(handle));
                }
            }

            const tick = Promise.withResolvers<void>();
            const check = Promise.withResolvers<void>();
            const timeout = create.setTimeout(tick.resolve, 1);
            const immediate = create.setImmediate(check.resolve);
            notStrictEqual(Number(timeout), Number(immediate));
            cancel.clearImmediate(timeout as never);
            cancel.clearTimeout(immediate as never);
            await withTimeout(Promise.all([tick.promise, check.promise]));
            strictEqual(immediate.hasRef(), false);
            strictEqual(immediate.close(), immediate);
        });
    }
}

Deno.test('timers cross-impl: refresh preserves ref preferences and ignores stale numeric ids', async () => {
    for (const [, create] of facades) {
        for (const refed of [true, false]) {
            const first = Promise.withResolvers<void>();
            const second = Promise.withResolvers<void>();
            const states: boolean[] = [];
            const timer = create.setTimeout(() => {
                states.push(timer.hasRef());
                if (states.length === 1) {
                    states.push(timer.unref().hasRef(), timer.ref().hasRef());
                    if (!refed) timer.unref();
                    first.resolve();
                } else second.resolve();
            }, 1);
            try {
                strictEqual(timer.hasRef(), true);
                if (!refed) timer.unref();
                await withTimeout(first.promise);
                deepStrictEqual(states, [refed, false, true]);
                const completed = Number(timer);
                timer.refresh();
                strictEqual(timer.hasRef(), refed);
                notStrictEqual(Number(timer), completed);
                globalTimers.clearTimeout(completed);
                await withTimeout(second.promise);
                deepStrictEqual(states, [refed, false, true, refed]);
                if (refed) timer.unref();
                else timer.ref();
                timer.refresh();
                strictEqual(timer.hasRef(), !refed);
            } finally {
                timers.clearTimeout(timer);
            }
        }
    }
});

Deno.test('timers cross-impl: both promises exports share a working unref timeout', async () => {
    strictEqual(timerPromises.setTimeout, timers.promises.setTimeout);
    strictEqual(await withTimeout(timerPromises.setTimeout(1, 'tick', { ref: false })), 'tick');
});
