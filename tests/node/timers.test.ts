import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { getEventListeners } from 'node:events';
import * as timers from 'node:timers';
import * as timersP from 'node:timers/promises';
import { assertInvalidArgInspection } from '../_helpers/invalid-arg-inspection';
import { withTimeout } from '../_helpers/timeout';

const globalTimers = globalThis as unknown as typeof timers;

Deno.test('timers: Immediate callbacks receive their completed handle and extra arguments', async () => {
    for (const schedule of [globalTimers.setImmediate, timers.setImmediate]) {
        const fired = Promise.withResolvers<unknown[]>();
        const handle = schedule(function(this: NodeJS.Immediate, ...args: string[]) {
            fired.resolve([this, Reflect.get(this, '_destroyed'), this.hasRef(), ...args]);
        }, 'left', 'right');
        const [receiver, ...state] = await withTimeout(fired.promise);
        strictEqual(receiver, handle);
        deepStrictEqual(state, [true, false, 'left', 'right']);
        strictEqual(handle.ref(), handle);
        strictEqual(handle.unref(), handle);
        strictEqual(handle.hasRef(), false);
    }
});

Deno.test('timers: callbacks, promises and scheduler.yield run after queued microtasks', async () => {
    const order: string[] = [];
    const callback = Promise.withResolvers<void>();
    timers.setImmediate(() => {
        order.push('callback');
        callback.resolve();
    });
    const immediate = timersP.setImmediate('immediate', { ref: false }).then(value => order.push(value));
    const yielded = timersP.scheduler.yield().then(() => order.push('yield'));
    queueMicrotask(() => order.push('microtask'));
    await withTimeout(Promise.all([callback.promise, immediate, yielded]));
    strictEqual(order[0], 'microtask');
    deepStrictEqual(order.slice(1).sort(), ['callback', 'immediate', 'yield']);
});

Deno.test('timers: refresh moves a pending callback behind its original peers', async () => {
    const order: string[] = [];
    const fired = Promise.withResolvers<void>();
    const timer = timers.setTimeout(() => {
        order.push('refreshed');
        fired.resolve();
    }, 1);
    timers.setTimeout(() => order.push('peer'), 1);
    strictEqual(timer.refresh(), timer);
    await withTimeout(fired.promise);
    deepStrictEqual(order, ['peer', 'refreshed']);
});

Deno.test('timers.promises: breaking a repeating interval stops it and releases its listener', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const interval = timersP.setInterval(1, 'tick', { signal });
    const results: string[] = [];
    for await (const value of interval) {
        results.push(value);
        if (results.length === 3) break;
    }
    deepStrictEqual(results, ['tick', 'tick', 'tick']);
    strictEqual(getEventListeners(signal, 'abort').length, 0);
    deepStrictEqual(await interval.next(), { value: undefined, done: true });
});

Deno.test('timers.promises: throws for invalid delay and options arguments', () => {
    throws(() => timersP.setTimeout('1' as unknown as number),
        error => error instanceof TypeError && Reflect.get(error, 'code') === 'ERR_INVALID_ARG_TYPE');
    throws(() => timersP.setTimeout(null as unknown as number), TypeError);
    throws(() => timersP.setTimeout(1, 'x', 'bad' as unknown as Parameters<typeof timersP.setTimeout>[2]), TypeError);
    throws(() => timersP.setImmediate('x', null as unknown as Parameters<typeof timersP.setImmediate>[1]), TypeError);
    throws(() => timersP.setInterval('1' as unknown as number), TypeError);
    throws(() => timersP.scheduler.wait('1' as unknown as number), TypeError);
    throws(() => timersP.scheduler.wait(1, 'bad' as unknown as Parameters<typeof timersP.scheduler.wait>[1]), TypeError);
});

Deno.test('timers: handles expose timeout and repeat state before and after cancellation', () => {
    for (const [make, delay, repeat] of [
        [timers.setTimeout, undefined, null],
        [timers.setTimeout, '30' as unknown as number, null],
        [timers.setInterval, 25, 25],
    ] as const) {
        const timer = make(() => {}, delay);
        try {
            strictEqual(timer._idleTimeout, Number(delay ?? 1));
            strictEqual(timer._repeat, repeat);
            strictEqual(timer._destroyed, false);
        } finally {
            timers.clearTimeout(timer);
        }
        strictEqual(timer._destroyed, true);
        strictEqual(timer._idleTimeout, -1);
        strictEqual(timer._repeat, repeat);
    }
});

Deno.test('timers: out-of-range delays warn and fire with a 1ms timeout', async () => {
    const delays = [0, -1, NaN, 2 ** 31, 2 ** 32 + 5, Infinity, 1e21];
    const warnings = new Set<string>();
    const onWarning = (warning: Error) => warnings.add(warning.name);
    process.on('warning', onWarning);
    try {
        const pending = delays.map(delay => new Promise<number>(resolve => {
            const timer = timers.setTimeout(() => resolve(timer._idleTimeout), delay);
        }));
        deepStrictEqual(await withTimeout(Promise.all(pending)), delays.map(() => 1));
        for (const name of ['TimeoutNegativeWarning', 'TimeoutNaNWarning', 'TimeoutOverflowWarning']) {
            ok(warnings.has(name), name);
        }
    } finally {
        process.off('warning', onWarning);
    }
});

Deno.test('timers upstream: callback validation uses ERR_INVALID_ARG_TYPE', () => {
    for (const method of ['setTimeout', 'setInterval', 'setImmediate'] as const) {
        const validate = (value: unknown) => timers[method](value as () => void);
        for (const bad of [1, null, undefined, {}]) {
            throws(() => validate(bad), { code: 'ERR_INVALID_ARG_TYPE' }, method);
        }

        assertInvalidArgInspection(method, validate);
    }
});

Deno.test('timers: clear functions ignore undefined and foreign Immediate handles', () => {
    for (const facade of [globalTimers, timers]) {
        facade.clearTimeout(undefined);
        facade.clearInterval(undefined);
        facade.clearImmediate(undefined);
        facade.clearImmediate({} as NodeJS.Immediate);
        facade.clearImmediate(123 as never);
    }
});

Deno.test('timers: one-shot handles can refresh during a callback or after completion', async () => {
    for (const inside of [false, true]) {
        const first = Promise.withResolvers<void>();
        const second = Promise.withResolvers<void>();
        const states: boolean[][] = [];
        const timer = timers.setTimeout(() => {
            states.push([timer._destroyed, timer.hasRef()]);
            if (states.length === 1) {
                if (inside) timer.refresh();
                first.resolve();
            } else second.resolve();
        }, 1);
        try {
            await withTimeout(first.promise);
            strictEqual(timer._destroyed, !inside);
            strictEqual(timer.hasRef(), true);
            if (!inside) timer.refresh();
            strictEqual(timer._destroyed, false);
            await withTimeout(second.promise);
            deepStrictEqual(states, [[false, true], [false, true]]);
            strictEqual(timer._destroyed, true);
            strictEqual(timer.unref(), timer);
            strictEqual(timer.hasRef(), false);
            strictEqual(timer.ref(), timer);
            strictEqual(timer.hasRef(), true);
        } finally {
            timers.clearTimeout(timer);
        }
    }
});

Deno.test('timers: interval stays live across ticks until cleared', async () => {
    const states: boolean[] = [];
    const done = Promise.withResolvers<void>();
    const interval = timers.setInterval(() => {
        states.push(interval._destroyed);
        if (states.length === 2) {
            timers.clearInterval(interval);
            done.resolve();
        }
    }, 1);
    try {
        await withTimeout(done.promise);
        deepStrictEqual(states, [false, false]);
        strictEqual(interval._destroyed, true);
    } finally {
        timers.clearInterval(interval);
    }
});
