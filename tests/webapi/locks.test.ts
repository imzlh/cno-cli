import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import process from 'node:process';

function isHeld(name: string): Promise<boolean> {
    return navigator.locks.request(name, { ifAvailable: true }, lock => lock === null);
}

Deno.test('webapi: cancellation before grant skips the lock callback, including during name conversion', async () => {
    const controller = new AbortController();
    const name = { toString() { controller.abort(); return 'test-lock-coercion'; } };
    let calls = 0;
    const callback = () => { calls++; };
    await rejects(navigator.locks.request('test-lock-aborted', { signal: AbortSignal.abort() }, callback), { name: 'AbortError' });
    await rejects(navigator.locks.request(name as unknown as string, { signal: controller.signal }, callback), { name: 'AbortError' });
    await rejects(navigator.locks.request('test-lock-invalid', { signal: { throwIfAborted() {} } as AbortSignal }, callback), TypeError);
    strictEqual(calls, 0);
});

Deno.test('webapi: throwing callbacks and thenables reject once and release the lock', async () => {
    const name = 'test-lock-throw';
    const reason = new Error('rejected');
    const fail = (): never => { throw reason; };
    const unhandled: unknown[] = [];
    const onLeak = (error: unknown) => { unhandled.push(error); };
    process.on('unhandledRejection', onLeak);
    try {
        const gate = Promise.withResolvers<void>();
        const holder = navigator.locks.request(name, () => gate.promise);
        const queued = Array.from({ length: 512 }, () => navigator.locks.request(name, function (this: unknown) {
            strictEqual(this, undefined);
            throw reason;
        }));
        const results = Promise.allSettled(queued);
        gate.resolve();
        await holder;
        for (const result of await results) {
            strictEqual(result.status === 'rejected' && result.reason, reason);
        }
        for (const callback of [fail, async () => fail(), () => ({ get then() { return fail(); } }), () => ({ then: fail })]) {
            await rejects(navigator.locks.request<unknown>(name, callback), error => error === reason);
            strictEqual(await isHeld(name), false);
        }
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        deepStrictEqual(unhandled, []);
    } finally {
        process.removeListener('unhandledRejection', onLeak);
    }
});

Deno.test('webapi: callable thenables keep their lock until they settle', async () => {
    const name = 'test-lock-callable-thenable';
    const gate = Promise.withResolvers<string>();
    const thenable = Object.assign(() => {}, { then: gate.promise.then.bind(gate.promise) });
    const holder = navigator.locks.request(name, () => thenable);
    try {
        strictEqual(await isHeld(name), true);
    } finally {
        gate.resolve('done');
        strictEqual(await holder, 'done');
    }
    strictEqual(await isHeld(name), false);
});

Deno.test('webapi: releasing one shared holder keeps the others registered', async () => {
    const name = 'test-lock-shared-lifetime';
    const gate = Promise.withResolvers<void>();
    const holder = navigator.locks.request(name, { mode: 'shared' }, () => gate.promise);
    try {
        await navigator.locks.request(name, { mode: 'shared' }, async () => {
            const state = await navigator.locks.query();
            strictEqual(state.held?.filter(lock => lock.name === name).length, 2);
        });
        strictEqual(await isHeld(name), true, 'an exclusive request must still be blocked');
        const state = await navigator.locks.query();
        deepStrictEqual(state.held?.filter(lock => lock.name === name).map(lock => lock.mode), ['shared']);
    } finally {
        gate.resolve();
        await holder;
    }
    strictEqual(await isHeld(name), false);
});

Deno.test('webapi: granting a queued lock excludes reentrant requests and ignores later aborts', async () => {
    const name = 'test-lock-grant';
    const controller = new AbortController();
    const { signal } = controller;
    const target: EventTarget = signal;
    const remove = target.removeEventListener.bind(target);
    let blocked: Promise<boolean> | undefined;
    target.removeEventListener = (...args) => {
        blocked = isHeld(name);
        remove(...args);
    };
    const gate = Promise.withResolvers<void>();
    const holder = navigator.locks.request(name, () => gate.promise);
    const queued = navigator.locks.request(name, { signal }, async () => {
        controller.abort();
        return blocked ?? isHeld(name);
    });
    gate.resolve();
    await holder;
    strictEqual(await queued, true);
    strictEqual(await isHeld(name), false);
});

Deno.test('webapi: aborting the last queued request leaves the holder intact', async () => {
    const name = 'test-lock-empty-queue';
    const gate = Promise.withResolvers<string>();
    const holder = navigator.locks.request(name, () => gate.promise);
    const controller = new AbortController();
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
    try {
        const queued = navigator.locks.request(name, { signal: controller.signal }, () => 'unexpected');
        controller.abort();
        await rejects(queued, { name: 'AbortError' });
        const state = await navigator.locks.query();
        strictEqual(state.pending?.some(lock => lock.name === name), false);
        strictEqual(state.held?.some(lock => lock.name === name), true);
    } finally {
        gate.resolve('held');
        strictEqual(await holder, 'held');
    }
    strictEqual(await isHeld(name), false);
});

Deno.test('webapi: steal rejects the holder and jumps the queue without stopping its callback', async () => {
    const name = 'test-lock-steal';
    const order: string[] = [];
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const victim = navigator.locks.request(name, async () => {
        started.resolve();
        await gate.promise;
        order.push('victim finished');
    });
    await started.promise;
    const rejected = rejects(victim, { name: 'AbortError' });
    const waiter = navigator.locks.request(name, () => { order.push('waiter'); });
    const thief = navigator.locks.request(name, { steal: true }, async lock => {
        strictEqual(lock?.mode, 'exclusive');
        order.push('thief');
        gate.resolve();
        await rejected;
        strictEqual(await isHeld(name), true);
        order.push('thief finished');
    });
    await Promise.all([thief, waiter]);
    deepStrictEqual(order, ['thief', 'victim finished', 'thief finished', 'waiter']);
    strictEqual(await isHeld(name), false);
});

Deno.test('webapi: lock requests convert callable dictionaries in member order before checking the name', async () => {
    const reads: string[] = [];
    const name = { toString() { reads.push('name'); return 'test-lock-options'; } };
    const options = new Proxy(() => 'wrong callback', {
        get(_target, key) {
            reads.push(String(key));
            if (key === 'mode') return { toString() { reads.push('convert'); return 'shared'; } };
        },
    });
    const manager = navigator.locks;
    await rejects(Reflect.apply(manager.request, manager, [name, options, undefined]), TypeError);
    deepStrictEqual(reads, []);
    const mode = await Reflect.apply(manager.request, manager, [name, options, (lock: Lock) => {
        strictEqual(lock.name, 'test-lock-options');
        return lock.mode;
    }]);
    strictEqual(mode, 'shared');
    deepStrictEqual(reads, ['ifAvailable', 'mode', 'convert', 'signal', 'steal', 'name']);
});

Deno.test('webapi: locks reject invalid modes and incompatible options', async () => {
    const name = 'test-lock-unsupported';
    const unsupported = { name: 'NotSupportedError' };
    for (const options of [1, { mode: null }, { mode: 'bad' }]) {
        await rejects(Reflect.apply(navigator.locks.request, navigator.locks, [name, options, () => 1]), TypeError);
    }
    await rejects(navigator.locks.request('-reserved', () => 1), unsupported);
    await rejects(navigator.locks.request(name, { ifAvailable: true, steal: true }, () => 1), unsupported);
    await rejects(navigator.locks.request(name, { steal: true, mode: 'shared' }, () => 1), unsupported);
    await rejects(navigator.locks.request(name, { steal: true, signal: new AbortController().signal }, () => 1), unsupported);
    await rejects(navigator.locks.request(name, { ifAvailable: true, signal: new AbortController().signal }, () => 1), unsupported);
});
