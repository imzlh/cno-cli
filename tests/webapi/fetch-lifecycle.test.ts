import { rejects, strictEqual } from 'node:assert';
import {
    getFetchHook,
    getFetchInterceptHook,
    setFetchHook,
    setFetchInterceptHook,
    type InterceptResult,
} from '../../cno/src/utils/network-hooks.ts';

/**
 * A rejected CDP interception happens before curl.perform() creates its
 * completion callback. It must still detach the request's abort listener.
 */
Deno.test({ name: 'fetch cleanup: rejected interception detaches the request abort listener', timeout: 10000 }, async () => {
    const proto = AbortSignal.prototype as AbortSignal & {
        addEventListener: typeof AbortSignal.prototype.addEventListener;
        removeEventListener: typeof AbortSignal.prototype.removeEventListener;
    };
    const originalAdd = proto.addEventListener;
    const originalRemove = proto.removeEventListener;
    let abortAdds = 0;
    let abortRemoves = 0;

    proto.addEventListener = function(type: string, ...args: any[]): void {
        if (type === 'abort') abortAdds++;
        Reflect.apply(originalAdd, this, [type, ...args] as any);
    } as typeof proto.addEventListener;
    proto.removeEventListener = function(type: string, ...args: any[]): void {
        if (type === 'abort') abortRemoves++;
        Reflect.apply(originalRemove, this, [type, ...args] as any);
    } as typeof proto.removeEventListener;

    // A small structural signal avoids counting Request.followSignal's source
    // listener; only performFetch's derived signal uses the native prototype.
    const source = {
        aborted: false,
        reason: undefined,
        addEventListener() {},
        removeEventListener() {},
    } as unknown as AbortSignal;
    const failure = new Error('interceptor failed');
    setFetchInterceptHook({ onRequest: async () => { throw failure; } });
    try {
        await rejects(
            fetch('http://127.0.0.1:1/', { signal: source }),
            (error: unknown) => error === failure,
        );
        strictEqual(abortAdds, 1, 'fetch must register one derived abort listener');
        strictEqual(abortRemoves, 1, 'fetch must remove the derived abort listener on interceptor failure');
    } finally {
        setFetchInterceptHook(null);
        proto.addEventListener = originalAdd;
        proto.removeEventListener = originalRemove;
    }
});

Deno.test({ name: 'fetch abort: cancellation wins over a late intercepted result', timeout: 10000 }, async () => {
    const previousFetchHook = getFetchHook();
    const previousInterceptHook = getFetchInterceptHook();
    try {
        for (const lateResult of [
            {
                action: 'fulfill',
                responseCode: 200,
                responseHeaders: [],
                body: new TextEncoder().encode('too late'),
            },
            { action: 'continue' },
            { action: 'fail', reason: 'BlockedByClient' },
        ] satisfies InterceptResult[]) {
            const controller = new AbortController();
            const started = Promise.withResolvers<void>();
            const response = Promise.withResolvers<InterceptResult | null>();
            let cancelCalls = 0;
            let transferStarted = 0;
            setFetchHook({ onRequest() { transferStarted++; } });
            setFetchInterceptHook({
                onRequest() {
                    started.resolve();
                    return response.promise;
                },
                cancelRequest() { cancelCalls++; },
            });

            const pending = fetch('http://127.0.0.1:1/', { signal: controller.signal });
            await started.promise;
            const failure = new Error('cancel while interception is pending');
            controller.abort(failure);
            await rejects(pending, (error: unknown) => error === failure);
            strictEqual(cancelCalls, 1, 'aborting cancels the pending interception');

            response.resolve(lateResult);
            await Promise.resolve();
            strictEqual(transferStarted, 0, `late ${lateResult.action} must not start a transfer`);
        }
    } finally {
        setFetchHook(previousFetchHook);
        setFetchInterceptHook(previousInterceptHook);
    }
});

Deno.test('fetch abort: explicit null reason is preserved', async () => {
    const controller = new AbortController();
    controller.abort(null);
    await rejects(fetch('http://127.0.0.1:1/', { signal: controller.signal }), (error: unknown) => error === null);
});

Deno.test('fetch abort: signal reason wins on a reentrant fail result', async () => {
    const controller = new AbortController();
    const reason = new Error('abort after fail result');
    const failResult: InterceptResult = {
        get action() {
            controller.abort(reason);
            return 'fail';
        },
        reason: 'BlockedByClient',
    };
    const previousHook = getFetchInterceptHook();
    try {
        setFetchInterceptHook({
            onRequest: async () => failResult,
        });
        await rejects(fetch('http://127.0.0.1:1/', { signal: controller.signal }), (error: unknown) => error === reason);
    } finally {
        setFetchInterceptHook(previousHook);
    }
});
