import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { getEventListeners } from 'node:events';
import { scheduler, setImmediate, setInterval, setTimeout } from 'node:timers/promises';
import { withTimeout } from '../_helpers/timeout';

Deno.test('timers/promises: pre-aborted and pending timers share AbortError shape and retain the reason', async () => {
    let errorClass: Function | undefined;
    for (const preAborted of [true, false]) {
        for (const reason of [undefined, new RangeError('stop')]) {
            const controller = new AbortController();
            const { signal } = controller;
            if (preAborted) controller.abort(reason);
            else signal.addEventListener('abort', event => event.stopImmediatePropagation());

            const interval = setInterval(60_000, 'tick', { signal });
            const pending = [
                setTimeout(60_000, 'timeout', { signal }),
                setImmediate('immediate', { signal }),
                interval.next(),
                scheduler.wait(60_000, { signal }),
            ];
            if (!preAborted) controller.abort(reason);
            await withTimeout(Promise.all(pending.map(promise => rejects(promise, error => {
                ok(error instanceof Error && 'code' in error);
                strictEqual(error.constructor.name, 'AbortError');
                strictEqual(Object.getPrototypeOf(error).constructor, errorClass ??= error.constructor);
                strictEqual(error.name, 'AbortError');
                strictEqual(error.code, 'ABORT_ERR');
                strictEqual(error.cause, signal.reason);
                strictEqual(String(error), 'AbortError: The operation was aborted');
                deepStrictEqual(Object.getOwnPropertyNames(error).sort(), ['cause', 'code', 'message', 'name', 'stack']);
                return true;
            }))));
            strictEqual((await interval.next()).done, true);
            strictEqual(getEventListeners(signal, 'abort').length, preAborted ? 0 : 1);
        }
    }
});
