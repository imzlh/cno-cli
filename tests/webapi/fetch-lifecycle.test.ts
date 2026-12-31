import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import {
    getFetchHook, getFetchInterceptHook, setFetchHook, setFetchInterceptHook, type InterceptResult,
} from '../../cno/src/utils/network-hooks.ts';
import { performFetch, fetch as observedFetch } from '../../cno/src/webapi/fetch/perform.ts';
import { Request as ObservedRequest } from '../../cno/src/webapi/fetch/request.ts';
import { withServer } from '../_helpers/network.ts';

const target = 'http://127.0.0.1:1/';

Deno.test('fetch cleanup: interceptor errors release the upload reader and abort listener', async () => {
    const previous = getFetchInterceptHook();
    const failure = new Error('interceptor failed');
    try {
        for (const mode of ['throw', 'reject', 'getter']) {
            let canceled: unknown;
            const body = new ReadableStream<Uint8Array>({ cancel(reason) { canceled = reason; } });
            const request = new ObservedRequest(target, { method: 'POST', body });
            setFetchInterceptHook({
                onRequest() {
                    strictEqual(body.locked, true);
                    strictEqual(getEventListeners(request.signal, 'abort').length, 1);
                    if (mode === 'throw') throw failure;
                    if (mode === 'reject') return Promise.reject(failure);
                    return Promise.resolve({ get action(): 'fail' { throw failure; }, reason: 'blocked' });
                },
            });
            await rejects(performFetch(request, new URL(target)), error => error === failure);
            strictEqual(body.locked, false, mode);
            strictEqual(canceled, failure, mode);
            strictEqual(getEventListeners(request.signal, 'abort').length, 0, mode);
        }
    } finally {
        setFetchInterceptHook(previous);
    }
});

Deno.test({ name: 'fetch: only continued interceptions reach the network and observers see the rewritten request', timeout: 10000 }, async () => {
    const previousFetchHook = getFetchHook();
    const previousInterceptHook = getFetchInterceptHook();
    try {
        const events: string[] = [];
        setFetchHook({
            onRequest({ method, url, headers }) { events.push([method, url, headers.rewritten].join(' ')); },
            onResponse({ url, requestHeaders }) { events.push([url, requestHeaders?.rewritten].join(' ')); },
        });
        const empty: InterceptResult = { action: 'fulfill', responseCode: 204, responseHeaders: [], body: new Uint8Array() };
        for (const lateResult of [
            empty,
            { action: 'continue' },
            { action: 'fail', reason: 'BlockedByClient' },
        ] satisfies InterceptResult[]) {
            const controller = new AbortController();
            const started = Promise.withResolvers<void>();
            const response = Promise.withResolvers<InterceptResult | null>();
            let cancelCalls = 0;
            setFetchInterceptHook({
                onRequest() {
                    started.resolve();
                    return response.promise;
                },
                cancelRequest() { cancelCalls++; },
            });

            const pending = observedFetch(target, { signal: controller.signal });
            await started.promise;
            const failure = new Error('cancel while interception is pending');
            controller.abort(failure);
            await rejects(pending, (error: unknown) => error === failure);
            strictEqual(cancelCalls, 1, 'aborting cancels the pending interception');

            response.resolve(lateResult);
            await Promise.resolve();
        }
        setFetchInterceptHook({ onRequest: async () => empty });
        strictEqual((await observedFetch(target)).body, null);
        deepStrictEqual(events, []);
        const server = createServer((request, response) => {
            response.end([request.method, request.url, request.headers.rewritten].join(' '));
        });
        await withServer(server, async port => {
            const url = 'http://127.0.0.1:' + port + '/changed';
            setFetchInterceptHook({ onRequest: async () => ({ action: 'continue', url, method: 'POST', headers: { rewritten: 'yes' } }) });
            strictEqual(await (await observedFetch(target)).text(), 'POST /changed yes');
            deepStrictEqual(events, ['POST ' + url + ' yes', url + ' yes']);
        });
    } finally {
        setFetchHook(previousFetchHook);
        setFetchInterceptHook(previousInterceptHook);
    }
});

Deno.test('fetch abort: explicit null reason is preserved', async () => {
    const controller = new AbortController();
    controller.abort(null);
    await rejects(fetch(target, { signal: controller.signal }), (error: unknown) => error === null);
});

Deno.test('fetch abort: the signal wins when an interceptor aborts during settlement', async () => {
    const previous = getFetchInterceptHook();
    try {
        for (const field of ['action', 'reason', 'body', 'throw']) {
            const controller = new AbortController();
            const reason = new Error(field);
            setFetchInterceptHook({
                onRequest(): Promise<InterceptResult> {
                    if (field === 'throw') {
                        controller.abort(reason);
                        throw new Error('hook failed after abort');
                    }
                    const result: InterceptResult = field === 'body'
                        ? { action: 'fulfill', responseCode: 200, responseHeaders: [], body: new Uint8Array() }
                        : { action: 'fail', reason: 'BlockedByClient' };
                    const value = Reflect.get(result, field);
                    Object.defineProperty(result, field, { get() { controller.abort(reason); return value; } });
                    return Promise.resolve(result);
                },
            });
            await rejects(fetch(target, { signal: controller.signal }), error => error === reason);
        }
    } finally {
        setFetchInterceptHook(previous);
    }
});
