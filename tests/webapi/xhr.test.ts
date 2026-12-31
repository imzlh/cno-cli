import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import {
    setFetchHook,
    setFetchInterceptHook,
    type FetchInterceptInfo,
    type InterceptResult,
} from '../../cno/src/utils/network-hooks.ts';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

type XMLHttpRequest = import('../../cno/src/webapi/fetch/xhr.ts').XMLHttpRequest;
declare const XMLHttpRequest: typeof import('../../cno/src/webapi/fetch/xhr.ts').XMLHttpRequest;

async function withIntercept(
    onRequest: (info: FetchInterceptInfo) => Promise<InterceptResult | null>,
    fn: (origin: string) => Promise<void>,
): Promise<void> {
    setFetchInterceptHook({ onRequest });
    try {
        await fn('http://xhr.test');
    } finally {
        setFetchInterceptHook(null);
    }
}

function waitForLoadEnd(xhr: XMLHttpRequest): Promise<void> {
    return new Promise((resolve) => {
        xhr.addEventListener('loadend', () => resolve(), { once: true });
    });
}

function sendGet(url: string, responseType?: XMLHttpRequest['responseType']): XMLHttpRequest {
    const xhr = new XMLHttpRequest();
    if (responseType !== undefined) xhr.responseType = responseType;
    xhr.open('GET', url);
    xhr.send();
    return xhr;
}

Deno.test({ name: 'XMLHttpRequest: abort releases its interception without canceling fetch', timeout: 10000 }, async () => {
    const started = Promise.withResolvers<string>();
    const pendingFetch = Promise.withResolvers<InterceptResult>();
    const pendingXHR = Promise.withResolvers<InterceptResult>();
    const canceled: string[] = [];
    let xhrId = '';
    setFetchInterceptHook({
        onRequest({ requestId, resourceType }) {
            if (resourceType === 'Fetch') {
                started.resolve(requestId);
                return pendingFetch.promise;
            }
            xhrId = requestId;
            return pendingXHR.promise;
        },
        cancelRequest(id) { canceled.push(id); },
    });
    try {
        const pending = fetch('http://xhr.test/fetch');
        const fetchId = await started.promise;
        const xhr = new XMLHttpRequest();
        const events: string[] = [];
        for (const type of ['abort', 'load', 'error', 'loadend']) xhr.addEventListener(type, () => events.push(type));
        xhr.open('GET', 'http://xhr.test/slow');
        xhr.abort();
        strictEqual(xhr.readyState, xhr.OPENED);
        deepStrictEqual(events, []);
        xhr.send();
        throws(() => { xhr.responseType = 'json'; }, /InvalidStateError/);
        throws(() => xhr.send(), { name: 'InvalidStateError' });
        throws(() => xhr.setRequestHeader('x-late', 'value'), { name: 'InvalidStateError' });
        setFetchInterceptHook(null);
        xhr.abort();
        xhr.abort();
        const result: InterceptResult = { action: 'fulfill', responseCode: 200, responseHeaders: [], body: encodeUtf8('late') };
        pendingXHR.resolve(result);
        pendingFetch.resolve(result);
        strictEqual(await (await pending).text(), 'late');
        ok(xhrId && fetchId !== xhrId);
        deepStrictEqual(canceled, [xhrId]);
        strictEqual(xhr.readyState, xhr.UNSENT);
        deepStrictEqual(events, ['abort', 'loadend']);
    } finally {
        setFetchInterceptHook(null);
    }
});

Deno.test({ name: 'XMLHttpRequest: GET text response exposes state headers and body', timeout: 10000 }, async () => {
    await withIntercept(async (info) => {
        strictEqual(info.method, 'GET');
        strictEqual(info.url, 'http://xhr.test/text');
        strictEqual(info.resourceType, 'XHR');
        return {
            action: 'fulfill',
            responseCode: 200,
            responseHeaders: [['content-type', 'text/plain; charset=utf-8'], ['x-test-header', 'yes']],
            body: encodeUtf8('hello-xhr'),
        };
    }, async (origin) => {
        const xhr = new XMLHttpRequest();
        const states: number[] = [];
        xhr.onreadystatechange = () => states.push(xhr.readyState);
        xhr.open('GET', `${origin}/text`);
        xhr.send();
        await waitForLoadEnd(xhr);

        strictEqual(xhr.status, 200);
        strictEqual(xhr.responseText, 'hello-xhr');
        strictEqual(xhr.response, 'hello-xhr');
        strictEqual(xhr.getResponseHeader('X-Test-Header'), 'yes');
        ok(xhr.getAllResponseHeaders().toLowerCase().includes('x-test-header'));
        deepStrictEqual(states, [xhr.OPENED, xhr.HEADERS_RECEIVED, xhr.LOADING, xhr.DONE]);
    });
});

Deno.test({ name: 'XMLHttpRequest: POST sends body and request headers', timeout: 10000 }, async () => {
    await withIntercept(async (info) => ({
        action: 'fulfill',
        responseCode: 200,
        responseHeaders: [['content-type', 'application/json']],
        body: encodeUtf8(JSON.stringify({
            method: info.method,
            headers: info.headers,
            body: decodeUtf8(info.postData ?? new Uint8Array(0)),
        })),
    }), async (origin) => {
        const xhr = new XMLHttpRequest();
        xhr.responseType = 'json';
        xhr.open('POST', `${origin}/echo`);
        xhr.setRequestHeader('X-From-XHR', 'first');
        xhr.setRequestHeader('x-from-xhr', 'second');
        xhr.setRequestHeader('Cookie', 'a=1');
        xhr.setRequestHeader('COOKIE', 'b=2');
        xhr.setRequestHeader('constructor', 'literal');
        xhr.send('payload');
        await waitForLoadEnd(xhr);

        strictEqual(xhr.status, 200);
        deepStrictEqual(xhr.response, {
            method: 'POST', body: 'payload',
            headers: { 'x-from-xhr': 'first, second', cookie: 'a=1; b=2', constructor: 'literal' },
        });
    });
});

Deno.test({ name: 'XMLHttpRequest: arraybuffer responseType returns exact bytes', timeout: 10000 }, async () => {
    await withIntercept(async () => ({
        action: 'fulfill',
        responseCode: 200,
        responseHeaders: [['content-type', 'application/octet-stream']],
        body: new Uint8Array([1, 2, 3, 255]),
    }), async (origin) => {
        const xhr = sendGet(`${origin}/bytes`, 'arraybuffer');
        await waitForLoadEnd(xhr);

        ok(xhr.response instanceof ArrayBuffer);
        strictEqual(Buffer.from(xhr.response).toString('hex'), '010203ff');
        throws(() => xhr.responseText, /InvalidStateError/);
    });
});

Deno.test({ name: 'XMLHttpRequest upstream: data URL uses shared local protocol loader', timeout: 10000 }, async () => {
    const textXhr = sendGet('data:text/plain;charset=utf-8,hello%20xhr');
    await waitForLoadEnd(textXhr);
    strictEqual(textXhr.status, 200);
    strictEqual(textXhr.responseURL, 'data:text/plain;charset=utf-8,hello%20xhr');
    strictEqual(textXhr.getResponseHeader('content-type'), 'text/plain;charset=utf-8');
    strictEqual(textXhr.responseText, 'hello xhr');

    const jsonXhr = sendGet('data:application/json,%7B%22ok%22%3Atrue%7D', 'json');
    await waitForLoadEnd(jsonXhr);
    deepStrictEqual(jsonXhr.response, { ok: true });

    const bytesXhr = sendGet('data:application/octet-stream;base64,AQID/w==', 'arraybuffer');
    await waitForLoadEnd(bytesXhr);
    deepStrictEqual(new Uint8Array(bytesXhr.response as ArrayBuffer), new Uint8Array([1, 2, 3, 255]));
});

Deno.test({ name: 'XMLHttpRequest upstream: blob and invalid json response shapes', timeout: 10000 }, async () => {
    await withIntercept(async (info) => {
        if (info.url.endsWith('/blob')) {
            return {
                action: 'fulfill',
                responseCode: 200,
                responseHeaders: [['content-type', 'text/plain']],
                body: encodeUtf8('blob-body'),
            };
        }
        return {
            action: 'fulfill',
            responseCode: 200,
            responseHeaders: [['content-type', 'application/json']],
            body: encodeUtf8('{ broken json'),
        };
    }, async (origin) => {
        const blobXhr = sendGet(`${origin}/blob`, 'blob');
        await waitForLoadEnd(blobXhr);
        ok(blobXhr.response instanceof Blob);
        strictEqual((blobXhr.response as Blob).type, 'text/plain');
        strictEqual(await (blobXhr.response as Blob).text(), 'blob-body');
        throws(() => blobXhr.responseText, /InvalidStateError/);

        const jsonXhr = sendGet(`${origin}/bad-json`, 'json');
        await waitForLoadEnd(jsonXhr);
        strictEqual(jsonXhr.response, null);
    });
});

Deno.test({ name: 'XMLHttpRequest upstream: overrideMimeType controls text decoding', timeout: 10000 }, async () => {
    await withIntercept(async () => ({
        action: 'fulfill',
        responseCode: 200,
        responseHeaders: [['content-type', 'text/plain; charset=utf-8']],
        body: new Uint8Array([0xe9]),
    }), async (origin) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', `${origin}/latin1`);
        xhr.overrideMimeType('text/plain; charset=windows-1252');
        xhr.send();
        await waitForLoadEnd(xhr);
        strictEqual(xhr.responseText, '\u00e9');
    });
});

Deno.test({ name: 'XMLHttpRequest: reopening isolates local, intercepted and native requests', timeout: 10000 }, async () => {
    for (const mode of ['local', 'pending', 'reentrant']) {
        const xhr = new XMLHttpRequest();
        const loads: string[] = [];
        const pending = Promise.withResolvers<InterceptResult>();
        const canceled: string[] = [];
        let requestId = '';
        setFetchInterceptHook({
            get onRequest() {
                if (mode === 'reentrant') xhr.open('GET', 'data:text/plain,new');
                return (info: FetchInterceptInfo) => {
                    requestId = info.requestId;
                    return pending.promise;
                };
            },
            cancelRequest(id) { canceled.push(id); },
        });
        try {
            xhr.onload = () => loads.push(xhr.responseText);
            xhr.open('GET', mode === 'local' ? 'data:text/plain,old' : 'http://xhr.test/pending');
            xhr.send();
            if (mode !== 'reentrant') xhr.open('GET', 'data:text/plain,new');
            const done = waitForLoadEnd(xhr);
            xhr.send();
            pending.resolve({ action: 'continue' });
            strictEqual(Boolean(requestId), mode === 'pending');
            deepStrictEqual(canceled, mode === 'pending' ? [requestId] : []);
            await done;
            deepStrictEqual(loads, ['new']);
            strictEqual(xhr.responseURL, 'data:text/plain,new');
        } finally {
            setFetchInterceptHook(null);
        }
    }

    const { XMLHttpRequest: ObservedXHR } = await import('../../cno/src/webapi/fetch/xhr.ts');
    const sockets = new Set<import('node:net').Socket>();
    const { createServer } = await import('node:net');
    const started = Promise.withResolvers<void>();
    const server = createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
        socket.once('data', () => started.resolve());
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const xhr = new ObservedXHR();
    const announced: string[] = [];
    const finished: Array<[string, boolean]> = [];
    setFetchHook({
        onRequest(info) { announced.push(info.requestId); },
        onFinished(info) { finished.push([info.requestId, info.success]); },
    });
    try {
        const loads: string[] = [];
        xhr.onload = () => loads.push(xhr.responseText);
        xhr.open('GET', `http://127.0.0.1:${(server.address() as { port: number }).port}/old`);
        xhr.send();
        await withTimeout(started.promise, 2000, 'XHR native request');
        const closed = Promise.all([...sockets].map(socket => new Promise<void>(resolve => socket.once('close', resolve))));
        xhr.open('GET', 'data:text/plain,new');
        const done = waitForLoadEnd(xhr);
        xhr.send();
        await withTimeout(Promise.all([done, closed]), 2000, 'XHR native cancellation');
        deepStrictEqual(loads, ['new']);
        strictEqual(announced.length, 1);
        deepStrictEqual(finished, [[announced[0], false]]);
    } finally {
        xhr.abort();
        setFetchHook(null);
        for (const socket of sockets) socket.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

Deno.test({ name: 'XMLHttpRequest: reentrant events preserve the replacement request', timeout: 10000 }, async () => {
    for (const boundary of ['loadstart:1', 'readystatechange:2', 'readystatechange:3', 'progress:3', 'readystatechange:4']) {
        const xhr = new XMLHttpRequest();
        const loads: string[] = [];
        let reopened = false;
        xhr.onload = () => loads.push(xhr.responseText);
        for (const type of ['loadstart', 'readystatechange', 'progress']) {
            xhr.addEventListener(type, () => {
                if (reopened || `${type}:${xhr.readyState}` !== boundary) return;
                reopened = true;
                xhr.open('GET', 'data:text/plain,new');
                xhr.send();
            });
        }
        xhr.open('GET', 'data:text/plain,old');
        const done = waitForLoadEnd(xhr);
        xhr.send();
        await done;
        deepStrictEqual(loads, ['new'], boundary);
        strictEqual(xhr.responseText, 'new', boundary);
        strictEqual(xhr.responseURL, 'data:text/plain,new', boundary);
    }

    const xhr = new XMLHttpRequest();
    const done = new Promise<void>(resolve => { xhr.onload = () => resolve(); });
    xhr.onabort = () => {
        xhr.open('GET', 'data:text/plain,new');
        xhr.send();
    };
    xhr.onreadystatechange = () => {
        if (xhr.readyState === xhr.HEADERS_RECEIVED && xhr.responseURL.endsWith(',old')) xhr.abort();
    };
    xhr.open('GET', 'data:text/plain,old');
    xhr.send();
    await done;
    strictEqual(xhr.responseText, 'new');
    strictEqual(xhr.readyState, xhr.DONE);

    let terminalLoads = 0;
    const stopped = new Promise<void>(resolve => {
        xhr.onreadystatechange = () => {
            if (xhr.readyState !== xhr.DONE) return;
            xhr.abort();
            resolve();
        };
    });
    xhr.onload = () => { terminalLoads++; };
    xhr.open('GET', 'data:text/plain,stop');
    xhr.send();
    await stopped;
    strictEqual(xhr.readyState, xhr.UNSENT);
    strictEqual(xhr.status, 0);
    strictEqual(xhr.responseText, '');
    strictEqual(terminalLoads, 0);

    const replacementDone = new Promise<void>(resolve => {
        xhr.addEventListener('loadend', () => {
            if (xhr.responseText === 'new') resolve();
        });
    });
    setFetchInterceptHook({ onRequest: async () => ({ action: 'fail', reason: 'BlockedByClient' }) });
    let terminalErrors = 0;
    let terminalLoadEnds = 0;
    xhr.onreadystatechange = () => {
        if (xhr.readyState !== xhr.DONE || xhr.status !== 0) return;
        xhr.open('GET', 'data:text/plain,new');
        xhr.send();
    };
    xhr.onerror = () => {
        strictEqual(xhr.readyState, xhr.OPENED);
        terminalErrors++;
    };
    xhr.addEventListener('loadend', () => {
        if (xhr.readyState === xhr.OPENED) terminalLoadEnds++;
    });
    try {
        xhr.open('GET', 'http://xhr.test/fail');
        xhr.send();
        await withTimeout(replacementDone, 2000, 'XHR replacement after failed request');
        strictEqual(terminalErrors, 1);
        strictEqual(terminalLoadEnds, 1);
    } finally {
        setFetchInterceptHook(null);
    }
});

Deno.test('XMLHttpRequest: validates method and responseType synchronously', () => {
    const xhr = new XMLHttpRequest();
    throws(() => xhr.setRequestHeader('x-test', 'value'), { name: 'InvalidStateError' });
    throws(() => xhr.open('', 'http://xhr.test/'), /SyntaxError/);
    throws(() => xhr.open('bad method', 'http://xhr.test/'), /SyntaxError/);
    throws(() => xhr.open('TRACE', 'http://xhr.test/'), /SecurityError/);

    strictEqual(xhr.responseType, '');
    xhr.responseType = 'json';
    strictEqual(xhr.responseType, 'json');
    throws(() => { xhr.responseType = 'bad' as XMLHttpRequest['responseType']; }, TypeError);
    xhr.open('POST', 'http://xhr.test/');
    throws(() => xhr.setRequestHeader('bad name', 'x'), TypeError);
    throws(() => xhr.setRequestHeader('X-Test', 'a\r\nb'), TypeError);
});
