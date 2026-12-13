import { ok, rejects, strictEqual, deepStrictEqual } from 'node:assert';
import { getEventListeners } from 'node:events';
import * as timersPromises from 'node:timers/promises';

async function abortedRejection(reason?: unknown) {
    const ac = new AbortController();
    const pending = timersPromises.setTimeout(30_000, 'unused', { signal: ac.signal });
    if (reason === undefined) ac.abort();
    else ac.abort(reason);
    try {
        await pending;
    } catch (error) {
        ok(error instanceof Error && 'code' in error);
        return error;
    }
    throw new Error('timers/promises.setTimeout resolved instead of rejecting on abort');
}

Deno.test('timers/promises: abort rejects with a real AbortError and Node error shape', async () => {
    const err = await abortedRejection();

    // A plain Error with a stamped name does not satisfy these constructor checks.
    strictEqual(err.constructor.name, 'AbortError', 'err.constructor.name');
    strictEqual(
        Object.getPrototypeOf(err).constructor.name,
        'AbortError',
        'Object.getPrototypeOf(err).constructor.name',
    );
    strictEqual(err.name, 'AbortError', 'err.name');
    strictEqual(err.code, 'ABORT_ERR', 'err.code');
    strictEqual(err.message, 'The operation was aborted', 'err.message');
    strictEqual(String(err), 'AbortError: The operation was aborted', 'String(err)');
    if (typeof DOMException !== 'undefined') {
        strictEqual(err instanceof DOMException, false, 'err instanceof DOMException');
    }

    deepStrictEqual(
        Object.getOwnPropertyNames(err).sort(),
        ['cause', 'code', 'message', 'name', 'stack'],
        'Object.getOwnPropertyNames(err).sort()',
    );
});

Deno.test('timers/promises: an explicit abort reason lands on .cause and does not change the class', async () => {
    const reason = new RangeError('explicit-reason');
    const err = await abortedRejection(reason);

    strictEqual(err.constructor.name, 'AbortError', 'err.constructor.name with a reason');
    strictEqual(err.name, 'AbortError', 'err.name with a reason');
    strictEqual(err.code, 'ABORT_ERR', 'err.code with a reason');
    strictEqual(err.message, 'The operation was aborted', 'err.message with a reason');
    strictEqual(err.cause, reason, 'err.cause is the reason object, by identity');
});

Deno.test('timers/promises: an already-aborted signal rejects with the same AbortError class', async () => {
    await rejects(
        timersPromises.setTimeout(30_000, 'unused', { signal: AbortSignal.abort() }),
        error => error instanceof Error && error.constructor.name === 'AbortError'
            && error.name === 'AbortError' && 'code' in error && error.code === 'ABORT_ERR',
    );
});

Deno.test('timers/promises: setImmediate and setInterval abort with the same AbortError class', async () => {
    await rejects(
        timersPromises.setImmediate('unused', { signal: AbortSignal.abort() }),
        error => error instanceof Error && error.constructor.name === 'AbortError',
    );

    await rejects(async () => {
        for await (const _ of timersPromises.setInterval(30_000, 'unused', { signal: AbortSignal.abort() })) {
            throw new Error('setInterval yielded on a pre-aborted signal');
        }
    }, error => error instanceof Error && error.constructor.name === 'AbortError');
});

Deno.test('timers/promises: earlier stopImmediatePropagation does not block cancellation', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const reason = new Error('protected-abort');
    signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const interval = timersPromises.setInterval(50, 'unused', { signal });
    const pending = [
        timersPromises.setTimeout(50, 'unused', { signal }),
        timersPromises.setImmediate('unused', { signal }),
        interval.next(),
    ];
    controller.abort(reason);
    await Promise.all(pending.map(promise => rejects(promise, error => {
        ok(error instanceof Error && 'code' in error);
        strictEqual(error.name, 'AbortError');
        strictEqual(error.code, 'ABORT_ERR');
        strictEqual(error.cause, reason);
        return true;
    })));
    strictEqual((await interval.next()).done, true);
    strictEqual(getEventListeners(signal, 'abort').length, 1);
});
