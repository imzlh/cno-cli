import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import {
    setCurlInitHook,
    setFetchHook,
    setFetchInterceptHook,
    type FetchInterceptInfo,
    type InterceptResult,
} from '../../cno/src/utils/network-hooks.ts';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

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
        ok(states.includes(XMLHttpRequest.OPENED));
        ok(states.includes(XMLHttpRequest.HEADERS_RECEIVED));
        ok(states.includes(XMLHttpRequest.LOADING));
        strictEqual(states.at(-1), XMLHttpRequest.DONE);
    });
});

Deno.test({ name: 'XMLHttpRequest: POST sends body and request headers', timeout: 10000 }, async () => {
    await withIntercept(async (info) => ({
        action: 'fulfill',
        responseCode: 200,
        responseHeaders: [['content-type', 'application/json']],
        body: encodeUtf8(JSON.stringify({
            method: info.method,
            header: info.headers['x-from-xhr'],
            body: decodeUtf8(info.postData ?? new Uint8Array(0)),
        })),
    }), async (origin) => {
        const xhr = new XMLHttpRequest();
        xhr.responseType = 'json';
        xhr.open('POST', `${origin}/echo`);
        xhr.setRequestHeader('x-from-xhr', 'present');
        xhr.send('payload');
        await waitForLoadEnd(xhr);

        strictEqual(xhr.status, 200);
        strictEqual(xhr.response.method, 'POST');
        strictEqual(xhr.response.header, 'present');
        strictEqual(xhr.response.body, 'payload');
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

Deno.test({ name: 'XMLHttpRequest upstream: responseType cannot change while loading', timeout: 10000 }, async () => {
    let release!: (result: InterceptResult) => void;
    setFetchInterceptHook({
        onRequest: () => new Promise<InterceptResult>((resolve) => { release = resolve; }),
    });
    try {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'http://xhr.test/pending');
        xhr.send();
        throws(() => { xhr.responseType = 'json'; }, /InvalidStateError/);
        throws(() => xhr.send(), { name: 'InvalidStateError' });
        throws(() => xhr.setRequestHeader('x-late', 'value'), { name: 'InvalidStateError' });
        release({
            action: 'fulfill',
            responseCode: 200,
            responseHeaders: [['content-type', 'text/plain']],
            body: encodeUtf8('done'),
        });
        await waitForLoadEnd(xhr);
    } finally {
        setFetchInterceptHook(null);
    }
});

Deno.test({ name: 'XMLHttpRequest: reopening isolates local, intercepted and native requests', timeout: 10000 }, async () => {
    for (const local of [true, false]) {
        const xhr = new XMLHttpRequest();
        const loads: string[] = [];
        let fulfill!: (result: InterceptResult) => void;
        let transfers = 0;
        setFetchInterceptHook(local ? null : {
            onRequest: () => new Promise<InterceptResult>(resolve => { fulfill = resolve; }),
        });
        setFetchHook({ onRequest() { transfers++; } });
        try {
            xhr.onload = () => loads.push(xhr.responseText);
            xhr.open('GET', local ? 'data:text/plain,old' : 'http://xhr.test/pending');
            xhr.send();
            xhr.open('GET', 'data:text/plain,new');
            const done = waitForLoadEnd(xhr);
            xhr.send();
            if (!local) fulfill({ action: 'continue' });
            await done;
            deepStrictEqual(loads, ['new']);
            strictEqual(xhr.responseURL, 'data:text/plain,new');
            strictEqual(transfers, 0);
        } finally {
            setFetchInterceptHook(null);
            setFetchHook(null);
        }
    }

    const sockets = new Set<import('node:net').Socket>();
    const { createServer } = await import('node:net');
    let received!: () => void;
    const started = new Promise<void>(resolve => { received = resolve; });
    const server = createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
        socket.once('data', received);
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const xhr = new XMLHttpRequest();
    try {
        const loads: string[] = [];
        xhr.onload = () => loads.push(xhr.responseText);
        xhr.open('GET', `http://127.0.0.1:${(server.address() as { port: number }).port}/old`);
        xhr.send();
        await withTimeout(started, 2000, 'XHR native request');
        const closed = Promise.all([...sockets].map(socket => new Promise<void>(resolve => socket.once('close', resolve))));
        xhr.open('GET', 'data:text/plain,new');
        const done = waitForLoadEnd(xhr);
        xhr.send();
        await withTimeout(Promise.all([done, closed]), 2000, 'XHR native cancellation');
        deepStrictEqual(loads, ['new']);
        strictEqual(xhr.responseText, 'new');
    } finally {
        xhr.abort();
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

Deno.test('XMLHttpRequest: setRequestHeader requires an opened request', () => {
    const xhr = new XMLHttpRequest();
    throws(() => xhr.setRequestHeader('x-test', 'value'), { name: 'InvalidStateError' });
});

Deno.test('XMLHttpRequest: validates method and responseType synchronously', () => {
    const xhr = new XMLHttpRequest();
    throws(() => xhr.open('', 'http://xhr.test/'), /SyntaxError/);
    throws(() => xhr.open('bad method', 'http://xhr.test/'), /SyntaxError/);
    throws(() => xhr.open('TRACE', 'http://xhr.test/'), /SecurityError/);

    strictEqual(xhr.responseType, '');
    xhr.responseType = 'json';
    strictEqual(xhr.responseType, 'json');
    throws(() => { xhr.responseType = 'bad' as XMLHttpRequestResponseType; }, TypeError);
});

Deno.test({ name: 'XMLHttpRequest: abort emits abort and loadend without load', timeout: 10000 }, async () => {
    let fulfill!: (result: InterceptResult) => void;
    setFetchInterceptHook({
        onRequest: () => new Promise<InterceptResult>((resolve) => { fulfill = resolve; }),
    });
    try {
        const xhr = new XMLHttpRequest();
        let aborts = 0;
        let loads = 0;
        let loadends = 0;
        xhr.onabort = () => { aborts++; };
        xhr.onload = () => { loads++; };
        xhr.onloadend = () => { loadends++; };
        xhr.open('GET', 'http://xhr.test/slow');
        xhr.abort();
        strictEqual(xhr.readyState, xhr.OPENED);
        strictEqual(aborts, 0);
        strictEqual(loadends, 0);
        xhr.send();
        xhr.abort();
        fulfill({
            action: 'fulfill',
            responseCode: 200,
            responseHeaders: [['content-type', 'text/plain']],
            body: encodeUtf8('late'),
        });
        await new Promise((resolve) => setTimeout(resolve, 20));

        strictEqual(xhr.readyState, XMLHttpRequest.UNSENT);
        strictEqual(aborts, 1);
        strictEqual(loads, 0);
        strictEqual(loadends, 1);
    } finally {
        setFetchInterceptHook(null);
    }
});
