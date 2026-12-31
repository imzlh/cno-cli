import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { NetworkDomain } from '../../src/inspector/domains/network';
import { Hooks } from '../../src/inspector/main/hooks';
import type { Serializer } from '../../src/inspector/main/remote-object';
import { CDPDispatcher, CDPError, CdpErrorCode } from '../../src/inspector/worker/dispatcher';
import type { MainEndpoint } from '../../src/inspector/transport/main-endpoint';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';
import { NetworkEventKind, NetWSKind, WorkerEvent } from '../../src/inspector/shared/wire';
import { getTierLimits } from '../../cno/src/utils/memory-tier';
import { getFetchHook, getServeHook } from '../../cno/src/utils/network-hooks';

const engine = import.meta.use('engine');
const PREVIEW_CAP = getTierLimits().inspectorPreviewBodyBytes;

interface Rec { method: string; params: Record<string, unknown> }

function newDomain(call: (method: string, params: unknown) => unknown = () => ({})) {
    const dispatcher = new CDPDispatcher();
    const events: Rec[] = [];
    const rpc = { call, notify: () => {} } as unknown as WorkerEndpoint;
    const net = new NetworkDomain(
        dispatcher,
        (method, params) => events.push({ method, params: (params ?? {}) as Record<string, unknown> }),
        rpc,
    );
    return { net, dispatcher, events };
}

async function enabledDomain(): Promise<ReturnType<typeof newDomain>> {
    const domain = newDomain();
    await domain.dispatcher.dispatch('Network.enable', {});
    return domain;
}

function fetchReq(net: NetworkDomain, requestId: string, timestamp = 1, postData?: Uint8Array): void {
    net.onNetworkEvent({
        ev: NetworkEventKind.Req, source: 'fetch', requestId, timestamp, postData,
        url: 'https://example.test/a', method: postData ? 'POST' : 'GET', headers: {}, resourceType: 'Fetch',
    });
}
function fetchRes(net: NetworkDomain, id: string, t = 2): void {
    net.onNetworkEvent({
        ev: NetworkEventKind.Res, source: 'fetch', requestId: id, timestamp: t,
        url: 'https://example.test/a', status: 200, headers: { 'content-type': 'text/plain' },
    });
}
function fetchData(net: NetworkDomain, id: string, n: number, t = 3, data: Uint8Array = new Uint8Array(0)): void {
    net.onNetworkEvent({
        ev: NetworkEventKind.Data, source: 'fetch', requestId: id, timestamp: t,
        data, byteLength: n,
    });
}
function fetchDone(net: NetworkDomain, id: string, success = true, t = 4, errorText?: string, body?: Uint8Array[]): void {
    net.onNetworkEvent({
        ev: NetworkEventKind.Done, source: 'fetch', requestId: id, timestamp: t,
        success, errorText, body,
        totalBytes: body?.reduce((total, chunk) => total + chunk.byteLength, 0),
    });
}

const forId = (events: Rec[], id: string): string[] =>
    events.filter((e) => e.params.requestId === id).map((e) => e.method);

async function expectError(fn: () => Promise<unknown>, code: number, label: string): Promise<void> {
    await rejects(fn, (error: unknown) => error instanceof CDPError && error.code === code, label);
}

for (const source of ['fetch', 'serve'] as const) {
    Deno.test(`network: real ${source} hooks hand off cached and live bodies once`, async () => {
        let hooks: Hooks;
        let transfers = 0;
        const { net, dispatcher, events } = newDomain((method, params) => {
            strictEqual(method, 'streamResourceContent');
            const request = params as { requestId: string; source: 'fetch' | 'serve' };
            strictEqual(request.source, source);
            transfers++;
            return { bufferedData: hooks.enableStreamingForRequest(request.requestId, request.source) };
        });
        const endpoint = {
            emit(event: WorkerEvent, params: unknown) {
                if (event === WorkerEvent.NetFetch || event === WorkerEvent.NetServe) {
                    net.onNetworkEvent(params as Parameters<NetworkDomain['onNetworkEvent']>[0]);
                }
                return true;
            },
        } as unknown as MainEndpoint;
        hooks = new Hooks(endpoint, {} as Serializer);
        const budget = 'CNO_INSPECTOR_PENDING_BODY_MAX_BYTES';
        const previous = Deno.env.get(budget);
        try {
            Deno.env.set(budget, '8');
            hooks.installAll();
            await dispatcher.dispatch('Network.enable', {});
            const hook = source === 'fetch' ? getFetchHook() : getServeHook();
            ok(hook);
            const start = (requestId: string) => {
                const request = { requestId, timestamp: 1, url: 'https://example.test/a', method: 'GET', headers: {} };
                hook.onRequest?.(request);
                hook.onResponse?.({ ...request, timestamp: 2, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } });
            };
            const history = engine.encodeString('history');
            start('cached');
            hook.onData?.({ requestId: 'cached', timestamp: 3, data: history });
            strictEqual(events.some(event => event.method === 'Network.dataReceived'), false);
            hook.onFinished?.({ requestId: 'cached', timestamp: 4, success: true });
            deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'cached' }),
                { body: 'history', base64Encoded: false });
            strictEqual(events.find(event => event.method === 'Network.loadingFinished')?.params.encodedDataLength, history.byteLength);

            start('live');
            hook.onData?.({ requestId: 'live', timestamp: 3, data: history });
            const streams = await Promise.all([1, 2].map(() => dispatcher.dispatch('Network.streamResourceContent', { requestId: 'live' })));
            deepStrictEqual(streams, [{ bufferedData: btoa('history') }, { bufferedData: '' }]);
            strictEqual(transfers, 1);
            const live = engine.encodeString('live');
            hook.onData?.({ requestId: 'live', timestamp: 5, data: live });
            const received = events.filter(event => event.method === 'Network.dataReceived');
            strictEqual(received.length, 1);
            strictEqual(atob(String(received[0].params.data)), 'live');
            hook.onFinished?.({ requestId: 'live', timestamp: 6, success: true });
            const finished = events.find(event => event.method === 'Network.loadingFinished' && event.params.requestId === 'live');
            strictEqual(finished?.params.encodedDataLength, source === 'fetch' ? history.byteLength + live.byteLength : 0);
            await expectError(() => dispatcher.dispatch('Network.getResponseBody', { requestId: 'live' }),
                CdpErrorCode.InvalidParams, 'live body is not retained twice');

            for (const [requestId, chunks] of [['whole', ['overbudget']], ['prefix', ['history', 'lost']]] as const) {
                start(requestId);
                for (const chunk of chunks) hook.onData?.({ requestId, timestamp: 3, data: engine.encodeString(chunk) });
                hook.onFinished?.({ requestId, timestamp: 4, success: true });
                deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId }),
                    { body: 'Content too large to display', base64Encoded: false });
                await expectError(() => dispatcher.dispatch('Network.searchInResponseBody', { requestId, query: 'history' }),
                    CdpErrorCode.InvalidParams, 'truncated body');
            }
        } finally {
            if (previous === undefined) Deno.env.delete(budget);
            else Deno.env.set(budget, previous);
            hooks.teardown();
        }
    });
}

Deno.test('network: a failed stream handoff leaves normal buffering intact', async () => {
    const { net, dispatcher, events } = newDomain(() => Promise.reject(new Error('failed transfer')));
    await dispatcher.dispatch('Network.enable', {});
    const requestId = 'retry';
    fetchReq(net, requestId);
    await rejects(dispatcher.dispatch('Network.streamResourceContent', { requestId }), /failed transfer/);
    fetchData(net, requestId, 5);
    strictEqual(events.at(-1)?.params.data, undefined);
    fetchDone(net, requestId, true, 4, undefined, [engine.encodeString('hello')]);
    deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId }), { body: 'hello', base64Encoded: false });
});

Deno.test('network: a successful request runs requestWillBeSent -> responseReceived -> loadingFinished', async () => {
    const { net, events } = await enabledDomain();
    fetchReq(net, 'r1');
    fetchRes(net, 'r1');
    fetchData(net, 'r1', 16);
    fetchDone(net, 'r1', true);

    const lifecycle = ['Network.requestWillBeSent', 'Network.responseReceived', 'Network.dataReceived', 'Network.loadingFinished'];
    deepStrictEqual(forId(events, 'r1').filter(method => lifecycle.includes(method)), lifecycle);
});

for (const source of ['fetch', 'serve'] as const) {
    Deno.test(`network: ${source} initiators preserve stacks and no-stack defaults`, async () => {
        const { net, events } = await enabledDomain();
        const callFrame = {
            functionName: 'load', scriptId: 'script-1', url: 'https://example.test/app.js',
            lineNumber: 12, columnNumber: 3,
        };
        for (const withStack of [true, false]) {
            const request = {
                requestId: `${source}-${withStack ? 'stack' : 'no-stack'}`, timestamp: 1,
                url: 'https://example.test/api', method: source === 'serve' ? 'POST' : 'GET', headers: {},
                callFrames: withStack ? [callFrame] : undefined,
            };
            if (source === 'fetch') net.onNetworkEvent({ ...request, ev: NetworkEventKind.Req, source, resourceType: 'Fetch' });
            else net.onNetworkEvent({ ...request, ev: NetworkEventKind.Req, source });
        }

        deepStrictEqual(events.filter((event) => event.method === 'Network.requestWillBeSent').map((event) => ({
            requestId: event.params.requestId,
            initiator: event.params.initiator,
        })), [
            {
                requestId: `${source}-stack`,
                initiator: {
                    type: 'script',
                    url: callFrame.url,
                    lineNumber: callFrame.lineNumber,
                    columnNumber: callFrame.columnNumber,
                    stack: { callFrames: [callFrame] },
                },
            },
            { requestId: `${source}-no-stack`, initiator: { type: source === 'serve' ? 'other' : 'script' } },
        ]);
    });
}

Deno.test('network: a failed request still reaches a terminal loadingFailed', async () => {
    const { net, events } = await enabledDomain();
    fetchReq(net, 'r2');
    fetchDone(net, 'r2', false, 4, 'net::ERR_CONNECTION_REFUSED');

    const seq = forId(events, 'r2');
    ok(seq.includes('Network.loadingFailed'), 'a failed request must reach loadingFailed');
    ok(!seq.includes('Network.loadingFinished'), 'must not report both terminal events');
    const failed = events.find((e) => e.method === 'Network.loadingFailed');
    deepStrictEqual(failed?.params, {
        requestId: 'r2', timestamp: 4, type: 'Fetch', errorText: 'net::ERR_CONNECTION_REFUSED', canceled: false,
    });
});

Deno.test('network: dropped-body metadata preserves the unavailable threshold', async () => {
    const { net, dispatcher } = await enabledDomain();
    fetchReq(net, 'A');
    fetchReq(net, 'B');
    fetchData(net, 'A', Math.floor(PREVIEW_CAP / 2));
    fetchData(net, 'B', Math.floor(PREVIEW_CAP / 2) + 1);
    fetchData(net, 'B', 1);
    fetchDone(net, 'A', true);
    fetchDone(net, 'B', true);
    deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'A' }),
        { body: '', base64Encoded: false });
    deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'B' }),
        { body: 'Content too large to display', base64Encoded: false });
});

Deno.test('network: an oversized completed body does not evict readable cached bodies', async () => {
    const { net, dispatcher } = await enabledDomain();

    fetchReq(net, 'small');
    fetchRes(net, 'small');
    fetchDone(net, 'small', true, 4, undefined, [new TextEncoder().encode('small body')]);

    const over = PREVIEW_CAP + 1;
    fetchReq(net, 'big-complete');
    fetchRes(net, 'big-complete');
    net.onNetworkEvent({
        ev: NetworkEventKind.Done, source: 'fetch', requestId: 'big-complete', timestamp: 4,
        success: true, body: [new Uint8Array(over)], totalBytes: over,
    });

    deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'small' }),
        { body: 'small body', base64Encoded: false }, 'an oversized response must not discard an existing readable body');
    deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'big-complete' }),
        { body: 'Content too large to display', base64Encoded: false });
});

Deno.test('network: reused ids replace both body caches without double-counting bytes', async () => {
    const { net, dispatcher } = await enabledDomain();
    const half = new Uint8Array(PREVIEW_CAP / 2);
    for (const requestId of ['first', 'other']) {
        fetchReq(net, requestId, 1, engine.encodeString('post'));
        fetchDone(net, requestId, true, 4, undefined, [half]);
    }
    deepStrictEqual(await dispatcher.dispatch('Network.getRequestPostData', { requestId: 'first' }), { postData: 'post' });
    fetchReq(net, 'first', 5);
    for (const method of ['Network.getRequestPostData', 'Network.getResponseBody']) {
        await expectError(() => dispatcher.dispatch(method, { requestId: 'first' }), CdpErrorCode.InvalidParams, method);
    }
    fetchDone(net, 'first', true, 6, undefined, [half, half.subarray(0, 1)]);
    await expectError(() => dispatcher.dispatch('Network.getResponseBody', { requestId: 'other' }),
        CdpErrorCode.InvalidParams, 'new body must evict the oldest');
    const response = await dispatcher.dispatch('Network.getResponseBody', { requestId: 'first' }) as { body: string };
    strictEqual(atob(response.body).length, half.length + 1);
});

for (const { name, params } of [
    { name: 'body commands reject unknown requestIds', params: { requestId: 'never-existed' } },
    { name: 'commands requiring requestId reject a missing param', params: {} },
]) {
    Deno.test(`network: ${name}`, async () => {
        const { dispatcher } = await enabledDomain();
        for (const method of ['Network.getResponseBody', 'Network.streamResourceContent', 'Network.getRequestPostData']) {
            await expectError(() => dispatcher.dispatch(method, params), CdpErrorCode.InvalidParams, method);
        }
    });
}

Deno.test('network: cached bodies round-trip and support string and regex searches', async () => {
    const { net, dispatcher } = await enabledDomain();
    const fixtures: Array<[string, Array<[Record<string, unknown>, number[]]>]> = [
        ['first line\nNEEDLE is present in this body\nthird line\nneedle again lowercase\n', [
            [{ query: 'needle' }, [1, 3]],
            [{ query: 'NEEDLE', caseSensitive: true }, [1]],
            [{ query: '^needle', isRegex: true, caseSensitive: true }, [3]],
            [{ query: '^needle', isRegex: true }, [1, 3]],
            [{ query: '^lower', isRegex: true }, []],
            [{ query: 'ABSENT-FROM-BODY' }, []],
        ]],
        ['', [
            [{ query: '' }, [0]],
            [{ query: '^$', isRegex: true }, [0]],
            [{ query: 'needle' }, []],
        ]],
        ['last\r', [
            [{ query: '^last$', isRegex: true }, [0]],
            [{ query: '\r' }, []],
        ]],
        ['\r\nNEEDLE\r\n\r\r\nneedle\rinside\nlast\r\n', [
            [{ query: '' }, [0, 1, 2, 3, 4, 5]],
            [{ query: '^$', isRegex: true }, [0, 5]],
            [{ query: '^needle$', isRegex: true }, [1]],
            [{ query: '^needle$', isRegex: true, caseSensitive: true }, []],
            [{ query: '^needle', isRegex: true, caseSensitive: true }, [3]],
            [{ query: '\r' }, [2, 3]],
        ]],
        ['no\n'.repeat(1100) + 'needle\n', [
            [{ query: '' }, Array.from({ length: 1000 }, (_, index) => index)],
            [{ query: '^no$', isRegex: true }, Array.from({ length: 1000 }, (_, index) => index)],
            [{ query: 'needle' }, [1100]],
            [{ query: '^$', isRegex: true }, [1101]],
        ]],
    ];
    for (const [body, searches] of fixtures) {
        fetchReq(net, 'srch');
        fetchRes(net, 'srch');
        fetchDone(net, 'srch', true, 4, undefined, [engine.encodeString(body)]);
        deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'srch' }),
            { body, base64Encoded: false });
        const lines = body.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
        for (const [params, matchingLines] of searches) {
            deepStrictEqual(await dispatcher.dispatch('Network.searchInResponseBody', { requestId: 'srch', ...params }), {
                result: matchingLines.map(lineNumber => ({ lineNumber, lineContent: lines[lineNumber] })),
            }, JSON.stringify(params));
        }
    }
    await expectError(() => dispatcher.dispatch('Network.searchInResponseBody',
        { requestId: 'srch', query: '([unclosed', isRegex: true }), CdpErrorCode.InvalidParams, 'invalid regex');
});

Deno.test('network: searchInResponseBody rejects an unknown id and a missing param', async () => {
    const { dispatcher } = await enabledDomain();
    await expectError(() => dispatcher.dispatch('Network.searchInResponseBody',
        { requestId: 'no-such-id', query: 'x' }), CdpErrorCode.InvalidParams, 'unknown id');
    await expectError(() => dispatcher.dispatch('Network.searchInResponseBody', {}),
        CdpErrorCode.InvalidParams, 'no params');
    await expectError(() => dispatcher.dispatch('Network.searchInResponseBody', { requestId: 'no-such-id' }),
        CdpErrorCode.InvalidParams, 'missing query');
    await expectError(() => dispatcher.dispatch('Network.searchInResponseBody',
        { requestId: 42, query: 'x' }), CdpErrorCode.InvalidParams, 'non-string requestId');
});

Deno.test('network: commands requiring requestId reject wrong param types', async () => {
    const { dispatcher } = await enabledDomain();
    const bad: unknown[] = [42, null, {}, [], true];
    for (const value of bad) {
        await expectError(() => dispatcher.dispatch('Network.getResponseBody', { requestId: value }),
            CdpErrorCode.InvalidParams, `requestId=${JSON.stringify(value) ?? 'undefined'}`);
    }
});

Deno.test('network: setter commands reject a missing or wrong-typed required param', async () => {
    const { dispatcher } = await enabledDomain();
    const cases: Array<[string, Record<string, unknown>]> = [
        ['Network.setExtraHTTPHeaders', {}],
        ['Network.setExtraHTTPHeaders', { headers: 'not-an-object' }],
        ['Network.setUserAgentOverride', { userAgent: 12345 }],
        ['Network.setUserAgentOverride', {}],
        ['Network.setCookies', { cookies: 'nope' }],
        ['Network.setCookie', { name: null, value: [] }],
        ['Network.setCookie', {}],
        ['Network.deleteCookies', {}],
    ];
    for (const [method, params] of cases) {
        await expectError(() => dispatcher.dispatch(method, params),
            CdpErrorCode.InvalidParams, `${method} ${JSON.stringify(params)}`);
    }
});

Deno.test('network: a rejected setter leaves previously-set state intact', async () => {
    const { dispatcher } = await enabledDomain();
    await dispatcher.dispatch('Network.setCookie', { name: 'keep', value: 'v' });
    await expectError(() => dispatcher.dispatch('Network.deleteCookies', {}),
        CdpErrorCode.InvalidParams, 'deleteCookies with no name');
    await expectError(() => dispatcher.dispatch('Network.setCookie', {}),
        CdpErrorCode.InvalidParams, 'setCookie with no name/value');
    const { cookies } = await dispatcher.dispatch('Network.getCookies', {}) as
        { cookies: Array<{ name: string }> };
    strictEqual(cookies.length, 1, `a rejected setter must not mutate the jar, got ${JSON.stringify(cookies)}`);
    strictEqual(cookies[0]?.name, 'keep', 'the surviving cookie must be the one that was set');
    await dispatcher.dispatch('Network.deleteCookies', { name: 'keep' });
    deepStrictEqual(await dispatcher.dispatch('Network.getCookies', {}),
        { cookies: [] }, 'a well-formed deleteCookies must still delete');
});

Deno.test('network: well-formed setter payloads are still accepted, and stay lenient inside', async () => {
    const { dispatcher } = await enabledDomain();
    await dispatcher.dispatch('Network.setExtraHTTPHeaders', { headers: { a: 1, b: 'ok' } });
    await dispatcher.dispatch('Network.setExtraHTTPHeaders', { headers: {} });
    await dispatcher.dispatch('Network.setUserAgentOverride', { userAgent: '' });
    await dispatcher.dispatch('Network.setCookies', { cookies: ['junk', 42, { name: 'a', value: 'b' }] });
    const { cookies } = await dispatcher.dispatch('Network.getCookies', {}) as
        { cookies: Array<{ name: string }> };
    strictEqual(cookies.length, 1, 'only the well-formed cookie entry is stored');
    strictEqual(cookies[0]?.name, 'a');
});

Deno.test('network: emulateNetworkConditions does not claim to emulate what it cannot', async () => {
    const { dispatcher } = await enabledDomain();
    deepStrictEqual(await dispatcher.dispatch('Network.canEmulateNetworkConditions', {}),
        { result: false }, 'precondition: this domain reports it cannot emulate');

    await expectError(() => dispatcher.dispatch('Network.emulateNetworkConditions', {}),
        CdpErrorCode.InvalidParams, 'no params at all');
    await expectError(() => dispatcher.dispatch('Network.emulateNetworkConditions',
        { offline: false, latency: 500, downloadThroughput: -1, uploadThroughput: -1 }),
        CdpErrorCode.InvalidParams, 'a real latency request must not report success');
    await expectError(() => dispatcher.dispatch('Network.emulateNetworkConditions',
        { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }),
        CdpErrorCode.InvalidParams, 'offline must not report success');
    await dispatcher.dispatch('Network.emulateNetworkConditions',
        { offline: false, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
});

Deno.test('network: a huge payload is handled without hanging', async () => {
    const { dispatcher } = await enabledDomain();
    const hugeId = 'x'.repeat(1_000_000);
    await expectError(() => dispatcher.dispatch('Network.getResponseBody', { requestId: hugeId }),
        CdpErrorCode.InvalidParams, 'huge requestId');
    const manyHeaders: Record<string, string> = {};
    for (let i = 0; i < 20_000; i++) manyHeaders[`h${i}`] = 'v';
    await dispatcher.dispatch('Network.setExtraHTTPHeaders', { headers: manyHeaders });
});

for (const reset of ['Network.disable', 'client detach'] as const) {
    Deno.test('network: ' + reset + ' releases completed and active requests across sessions', async () => {
        const { net, dispatcher, events } = newDomain();
        await dispatcher.dispatch('Network.disable', {});
        fetchReq(net, 'early');
        await dispatcher.dispatch('Network.enable', {});
        await dispatcher.dispatch('Network.enable', {});
        fetchRes(net, 'early');
        fetchData(net, 'early', 8);
        fetchDone(net, 'early');
        strictEqual(events.length, 0);
        fetchReq(net, 'completed', 1, engine.encodeString('post'));
        fetchDone(net, 'completed', true, 4, undefined, [engine.encodeString('payload')]);
        deepStrictEqual(await dispatcher.dispatch('Network.getResponseBody', { requestId: 'completed' }),
            { body: 'payload', base64Encoded: false });
        await dispatcher.dispatch('Network.setCookie', { name: 'sid', value: 'value' });
        net.setConnected(true);
        const cookies = await dispatcher.dispatch('Network.getCookies', {}) as { cookies: unknown[] };
        strictEqual(cookies.cookies.length, 1);
        fetchReq(net, 'span');
        deepStrictEqual(forId(events, 'span'), ['Network.requestWillBeSent']);
        net.onWSEvent({ ev: NetWSKind.Created, source: 'fetch', requestId: 'ws', timestamp: 1, url: 'ws://localhost/' });
        const mark = events.length;
        if (reset === 'Network.disable') await dispatcher.dispatch(reset, {});
        else net.setConnected(false);
        strictEqual(stateSize(net), 0);
        fetchReq(net, 'disabled');
        await dispatcher.dispatch('Network.enable', {});
        fetchRes(net, 'span');
        fetchDone(net, 'span');
        net.onWSEvent({ ev: NetWSKind.Recv, source: 'fetch', requestId: 'ws', timestamp: 2, opcode: 1, masked: false, payloadData: 'old' });
        net.onWSEvent({ ev: NetWSKind.Closed, source: 'fetch', requestId: 'ws', timestamp: 3, code: 1006 });
        strictEqual(events.length, mark);
        deepStrictEqual(await dispatcher.dispatch('Network.getCookies', {}), { cookies: [] });
        for (const requestId of ['early', 'completed', 'span']) {
            await expectError(() => dispatcher.dispatch('Network.getResponseBody', { requestId }),
                CdpErrorCode.InvalidParams, 'cross-session body read');
        }
    });
}

Deno.test('network: a websocket runs created -> handshake -> frames -> closed', async () => {
    const { net, dispatcher, events } = await enabledDomain();
    net.onWSEvent({
        ev: NetWSKind.Created, source: 'fetch', requestId: 'ws1', timestamp: 1,
        url: 'ws://127.0.0.1:9/s', requestHeaders: [['upgrade', 'websocket']],
    });
    await expectError(() => dispatcher.dispatch('Network.streamResourceContent', { requestId: 'ws1' }),
        CdpErrorCode.InvalidParams, 'WebSocket is not an HTTP body');
    net.onWSEvent({
        ev: NetWSKind.Handshake, source: 'fetch', requestId: 'ws1', timestamp: 2,
        status: 101, headers: [['upgrade', 'websocket']],
    });
    net.onWSEvent({
        ev: NetWSKind.Sent, source: 'fetch', requestId: 'ws1', timestamp: 3,
        opcode: 1, masked: true, payloadData: 'ping',
    });
    net.onWSEvent({
        ev: NetWSKind.Recv, source: 'fetch', requestId: 'ws1', timestamp: 4,
        opcode: 1, masked: false, payloadData: 'pong',
    });
    net.onWSEvent({
        ev: NetWSKind.Closed, source: 'fetch', requestId: 'ws1', timestamp: 5, code: 1000,
    });

    const lifecycle = [
        'Network.webSocketCreated', 'Network.webSocketWillSendHandshakeRequest',
        'Network.webSocketHandshakeResponseReceived', 'Network.webSocketFrameSent',
        'Network.webSocketFrameReceived', 'Network.webSocketClosed',
    ];
    deepStrictEqual(forId(events, 'ws1'), lifecycle);
});

Deno.test('network: a websocket upgrade belongs only to the socket lifecycle', async () => {
    const { net, dispatcher, events } = await enabledDomain();
    const request = { source: 'serve', requestId: 'u1', url: 'http://127.0.0.1:8000/ws' } as const;
    net.onNetworkEvent({ ...request, ev: NetworkEventKind.Req, timestamp: 1, method: 'GET', headers: { upgrade: 'websocket' } });
    net.onNetworkEvent({ ...request, ev: NetworkEventKind.Res, timestamp: 2, status: 101, headers: { upgrade: 'websocket' } });
    net.onWSEvent({ ...request, ev: NetWSKind.Created, timestamp: 3 });
    await expectError(() => dispatcher.dispatch('Network.streamResourceContent', { requestId: 'u1' }),
        CdpErrorCode.InvalidParams, 'upgraded HTTP request');
    net.onNetworkEvent({ ...request, ev: NetworkEventKind.Done, timestamp: 4, success: true });
    net.onWSEvent({ ...request, ev: NetWSKind.Closed, timestamp: 5, code: 1000 });
    deepStrictEqual(forId(events, 'u1'), ['Network.webSocketCreated', 'Network.webSocketClosed']);
    strictEqual(stateSize(net), 0);
});

for (const onStart of [false, true]) {
    Deno.test(`network: ${onStart ? 'a stream survives request-start cleanup ticks' : 'a long-running request is not evicted while still active'}`, async () => {
        const { net, dispatcher, events } = await enabledDomain();
        const requestId = onStart ? 'stream' : 'slow';
        fetchReq(net, requestId, 0);
        fetchRes(net, requestId, 1);
        await dispatcher.dispatch('Network.streamResourceContent', { requestId });
        for (let timestamp = 10; timestamp <= (onStart ? 300 : 290); timestamp += 10) {
            if (!onStart && timestamp === 200) {
                fetchReq(net, 'other', 200);
                fetchDone(net, 'other', true, 200);
                continue;
            }
            fetchData(net, requestId, 2, timestamp, new TextEncoder().encode('ab'));
            if (onStart) fetchReq(net, `noise-${timestamp}`, timestamp);
        }
        fetchDone(net, requestId, true, onStart ? 310 : 300);

        const streamed = events.filter(event => event.method === 'Network.dataReceived' && event.params.requestId === requestId);
        strictEqual(streamed.length, onStart ? 30 : 28);
        strictEqual(forId(events, requestId).at(-1), 'Network.loadingFinished');
        ok(streamed.every((event) => atob(String(event.params.data)) === 'ab'));
        await expectError(() => dispatcher.dispatch('Network.getResponseBody', { requestId }),
            CdpErrorCode.InvalidParams, 'live bytes are not retained twice');
    });
}

Deno.test('network: stale eviction keeps requests with recent response headers', async () => {
    const { net, dispatcher, events } = await enabledDomain();
    fetchReq(net, 'abandoned', 1);
    fetchReq(net, 'slow', 1);
    fetchRes(net, 'slow', 100);
    fetchReq(net, 'later', 140);
    await expectError(() => dispatcher.dispatch('Network.streamResourceContent', { requestId: 'abandoned' }),
        CdpErrorCode.InvalidParams, 'stale abandoned request');
    fetchDone(net, 'slow', true, 141);
    strictEqual(forId(events, 'slow').at(-1), 'Network.loadingFinished');
});

function stateSize(net: NetworkDomain): number {
    let total = 0;
    for (const value of Object.values(net)) {
        if (value instanceof Map || value instanceof Set) total += value.size;
    }
    return total;
}

Deno.test('network: closed sockets and abandoned HTTP requests retain bounded state', async () => {
    const { net } = await enabledDomain();
    for (let timestamp = 0; timestamp < 1000; timestamp++) {
        const requestId = 'ws-' + timestamp;
        net.onWSEvent({ ev: NetWSKind.Created, source: 'fetch', requestId, timestamp, url: 'ws://localhost/' });
        net.onWSEvent({ ev: NetWSKind.Closed, source: 'fetch', requestId, timestamp, code: 1000 });
        if (!timestamp) strictEqual(stateSize(net), 0);
        const id = 'never-' + timestamp;
        fetchReq(net, id, timestamp);
        fetchRes(net, id, timestamp);
        fetchData(net, id, 64, timestamp);
    }
    const retained = stateSize(net);
    ok(retained >= 120 && retained <= 150, 'unexpected retained request count: ' + retained);
});
