import { strictEqual, ok, throws } from 'node:assert';
import * as http from 'node:http';
import * as https from 'node:https';
import { runInNewContext } from 'node:vm';
import { listen, close, withServer } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const nativeError = import.meta.use('error');
const expectedDisconnectCodes = new Set(['EOF', 'ECONNRESET', 'EPIPE', 'ECONNABORTED']);

function isExpectedDisconnectError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const code = Reflect.get(error, 'code');
    const name = typeof code === 'string'
        ? code
        : typeof code === 'number'
        ? nativeError.getErrorName(code)
        : undefined;
    return name !== undefined && expectedDisconnectCodes.has(name);
}

function get(url: string): Promise<{ status: number; statusMessage: string; body: string }> {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, statusMessage: res.statusMessage ?? '', body }));
        }).once('error', reject);
    });
}

Deno.test({ name: 'http: ClientRequest validates chunks before committing buffered or streamed output', timeout: 15000 }, async () => {
    let coercions = 0;
    const invalid = [
        [null, 'ERR_STREAM_NULL_VALUES'],
        [undefined, 'ERR_INVALID_ARG_TYPE'],
        [1, 'ERR_INVALID_ARG_TYPE'],
        [{ toString() { coercions++; return 'coerced'; } }, 'ERR_INVALID_ARG_TYPE'],
        [new Uint16Array([0x1234]), 'ERR_INVALID_ARG_TYPE'],
        [new DataView(new ArrayBuffer(2)), 'ERR_INVALID_ARG_TYPE'],
        [new ArrayBuffer(2), 'ERR_INVALID_ARG_TYPE'],
    ] as const;
    const foreign = runInNewContext('new Uint8Array([0, 0x61, 0x62, 0]).subarray(1, 3)') as Uint8Array;
    strictEqual(foreign instanceof Uint8Array, false);
    const server = http.createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', chunk => { body += chunk; });
        request.once('end', () => response.end(body));
    });
    await withServer(server, async port => {
        for (const mode of ['buffered', 'write', 'flushed']) {
            for (const finalChunk of [null, undefined, foreign]) {
                const completed = Promise.withResolvers<string>();
                const ended = Promise.withResolvers<void>();
                const request = http.request({ hostname: '127.0.0.1', port, method: 'POST' }, response => {
                    let body = '';
                    response.setEncoding('utf8');
                    response.on('data', chunk => { body += chunk; });
                    response.once('end', () => completed.resolve(body));
                    response.once('error', completed.reject);
                });
                request.once('error', completed.reject);
                let invalidCallbacks = 0;
                let endCallbacks = 0;
                try {
                    if (mode === 'write') request.write('prefix');
                    else if (mode === 'flushed') request.flushHeaders();
                    for (const [chunk, code] of invalid) {
                        throws(() => request.write(chunk, () => { invalidCallbacks++; }), { code });
                        if (chunk !== null && chunk !== undefined) {
                            throws(() => request.end(chunk, () => { invalidCallbacks++; }), { code });
                        }
                        strictEqual(request.writableEnded, false);
                        strictEqual(request.destroyed, false);
                    }
                    request.end(finalChunk, () => { endCallbacks++; ended.resolve(); });
                    const [body] = await withTimeout(Promise.all([completed.promise, ended.promise]), 3000, mode);
                    strictEqual(body, (mode === 'write' ? 'prefix' : '') + (finalChunk === foreign ? 'ab' : ''));
                    strictEqual(invalidCallbacks, 0);
                    strictEqual(endCallbacks, 1);
                    strictEqual(request.writableEnded, true);
                    strictEqual(coercions, 0);
                } catch (error) {
                    throw new Error(`Request chunk validation failed in ${mode}/${finalChunk === foreign ? 'foreign' : String(finalChunk)}`, { cause: error });
                } finally {
                    request.destroy();
                }
            }
        }
    });
});

Deno.test({ name: 'http: Expect 100-continue preserves method-specific default framing', timeout: 10000 }, async () => {
    const cases = [
        { method: 'GET', headers: {}, transferEncoding: undefined, contentLength: undefined },
        { method: 'POST', headers: {}, transferEncoding: 'chunked', contentLength: undefined },
        { method: 'GET', headers: { 'Content-Length': 3 }, transferEncoding: undefined, contentLength: 3 },
        { method: 'GET', headers: { 'Transfer-Encoding': 'chunked' }, transferEncoding: 'chunked', contentLength: undefined },
        { method: 'POST', headers: { 'Transfer-Encoding': 'chunked' }, transferEncoding: 'chunked', contentLength: undefined },
    ] as const;

    for (const testCase of cases) {
        const written = Promise.withResolvers<Uint8Array>();
        const transport = {
            write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                written.resolve(chunk);
                callback(null);
                return true;
            },
            destroy() {},
        };
        const request = http.request({
            agent: false,
            method: testCase.method,
            headers: { Expect: '100-continue', ...testCase.headers },
        });
        request.on('error', () => {});
        Reflect.set(request, '_responseReaderStarted', true);
        Reflect.set(request, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(transport);
            },
        });

        try {
            strictEqual(request.getHeader('transfer-encoding'), testCase.transferEncoding, `${testCase.method} prepared transfer-encoding`);
            strictEqual(request.getHeader('content-length'), testCase.contentLength, `${testCase.method} prepared content-length`);
            const head = Buffer.from(await withTimeout(written.promise, 1000, `${testCase.method} Expect head`)).toString('latin1');
            strictEqual(/\r\nTransfer-Encoding:\s*chunked\r\n/i.test(head), testCase.transferEncoding === 'chunked', `${testCase.method} wire transfer-encoding`);
            strictEqual(/\r\nContent-Length:\s*3\r\n/i.test(head), testCase.contentLength === 3, `${testCase.method} wire content-length`);
        } finally {
            request.destroy();
        }
    }
});

Deno.test({ name: 'http: ClientRequest tracks pending bytes and drains across HTTP and HTTPS', timeout: 10000 }, async () => {
    const factories = [
        ['http', () => http.request({ agent: false })],
        ['https', () => https.request({ agent: false })],
    ] as const;

    for (const [protocol, createRequest] of factories) {
        const request = createRequest();
        const sendCallbacks: Array<(error?: Error | null) => void> = [];
        const sendWaiters: Array<() => void> = [];
        const transport = {
            write(_chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                sendCallbacks.push(callback);
                sendWaiters.shift()?.();
                return true;
            },
            destroy() {},
        };
        let sendWaitIndex = 0;
        const waitForSend = () => withTimeout(sendCallbacks.length
            ? Promise.resolve()
            : new Promise<void>(resolve => { sendWaiters.push(resolve); }), 1000, `${protocol} queued send ${++sendWaitIndex}`);
        Reflect.set(request, '_responseReaderStarted', true);
        Reflect.set(request, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(transport);
            },
        });

        const highWaterMark = request.writableHighWaterMark;
        const firstLength = highWaterMark - 1;
        const drained = Promise.withResolvers<void>();
        let drainCount = 0;
        let callbackCount = 0;
        request.on('error', () => {});
        request.on('drain', () => {
            drainCount++;
            drained.resolve();
        });

        try {
            strictEqual(request.write(Buffer.alloc(firstLength), error => {
                if (error) throw error;
                callbackCount++;
            }), false, `${protocol}: request head pushes a near-HWM body over the high-water mark`);
            strictEqual(request.headersSent, true, `${protocol}: the prepared request head is synchronously visible`);
            const firstPendingLength = request.writableLength;
            const headerLength = firstPendingLength - firstLength;
            ok(headerLength > 0, `${protocol}: queued request head contributes to writableLength`);
            ok(firstPendingLength > highWaterMark, `${protocol}: request header bytes count toward the high-water mark`);
            strictEqual(request.writableNeedDrain, true);

            await waitForSend();
            strictEqual(request.writableLength, firstPendingLength);
            sendCallbacks.shift()!(null);
            await waitForSend();
            strictEqual(request.writableLength, firstLength);
            strictEqual(drainCount, 0, `${protocol}: drain waits for every queued byte`);
            sendCallbacks.shift()!(null);
            await withTimeout(drained.promise, 1000, `${protocol} request drain`);
            strictEqual(request.writableLength, 0);
            strictEqual(request.writableNeedDrain, false);
            strictEqual(drainCount, 1);
            strictEqual(callbackCount, 1);

            const emptyEnd = Promise.withResolvers<void>();
            request.once('finish', emptyEnd.resolve);
            request.end();
            strictEqual(request.writableLength, 5, `${protocol}: streamed end reserves the chunk terminator`);
            await waitForSend();
            sendCallbacks.shift()!(null);
            await withTimeout(emptyEnd.promise, 1000, `${protocol} empty request end`);
            strictEqual(request.writableLength, 0);
        } finally {
            request.destroy();
        }

        const chunkedRequest = createRequest();
        const chunkedCallbacks: Array<(error?: Error | null) => void> = [];
        const chunkedWaiters: Array<() => void> = [];
        const chunkedTransport = {
            write(_chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                chunkedCallbacks.push(callback);
                chunkedWaiters.shift()?.();
                return true;
            },
            destroy() {},
        };
        let chunkedSendIndex = 0;
        const waitForChunkedSend = () => withTimeout(chunkedCallbacks.length
            ? Promise.resolve()
            : new Promise<void>(resolve => { chunkedWaiters.push(resolve); }), 1000, `${protocol} chunked send ${++chunkedSendIndex}`);
        Reflect.set(chunkedRequest, '_responseReaderStarted', true);
        Reflect.set(chunkedRequest, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(chunkedTransport);
            },
        });
        chunkedRequest.on('error', () => {});
        const chunkedFinished = Promise.withResolvers<void>();
        chunkedRequest.once('finish', chunkedFinished.resolve);
        try {
            chunkedRequest.write('body');
            await waitForChunkedSend();
            const beforeChunkedEnd = chunkedRequest.writableLength;
            chunkedRequest.end();
            strictEqual(chunkedRequest.writableLength, beforeChunkedEnd + 5, `${protocol}: end reserves the terminator while an earlier write is pending`);
            chunkedCallbacks.shift()!(null);
            await waitForChunkedSend();
            chunkedCallbacks.shift()!(null);
            await waitForChunkedSend();
            strictEqual(chunkedRequest.writableLength, 5, `${protocol}: the pending chunk terminator contributes to writableLength`);
            chunkedCallbacks.shift()!(null);
            await withTimeout(chunkedFinished.promise, 1000, `${protocol} chunked request end`);
            strictEqual(chunkedRequest.writableLength, 0);
        } finally {
            chunkedRequest.destroy();
        }

        const bufferedChunkedRequest = createRequest();
        const bufferedChunkedCallbacks: Array<(error?: Error | null) => void> = [];
        const bufferedChunkedWaiters: Array<() => void> = [];
        const bufferedChunkedTransport = {
            write(_chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                bufferedChunkedCallbacks.push(callback);
                bufferedChunkedWaiters.shift()?.();
                return true;
            },
            destroy() {},
        };
        let bufferedChunkedSendIndex = 0;
        const waitForBufferedChunkedSend = () => withTimeout(bufferedChunkedCallbacks.length
            ? Promise.resolve()
            : new Promise<void>(resolve => { bufferedChunkedWaiters.push(resolve); }), 1000, `${protocol} buffered chunked send ${++bufferedChunkedSendIndex}`);
        Reflect.set(bufferedChunkedRequest, '_responseReaderStarted', true);
        Reflect.set(bufferedChunkedRequest, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(bufferedChunkedTransport);
            },
        });
        bufferedChunkedRequest.on('error', () => {});
        const bufferedChunkedFinished = Promise.withResolvers<void>();
        bufferedChunkedRequest.once('finish', bufferedChunkedFinished.resolve);
        try {
            bufferedChunkedRequest.setHeader('Transfer-Encoding', 'chunked');
            bufferedChunkedRequest.end('tail');
            const bufferedChunkedLength = bufferedChunkedRequest.writableLength;
            ok(bufferedChunkedLength > 9, `${protocol}: buffered chunked end reserves head, body, and terminator`);
            await waitForBufferedChunkedSend();
            strictEqual(bufferedChunkedRequest.writableLength, bufferedChunkedLength);
            bufferedChunkedCallbacks.shift()!(null);
            await waitForBufferedChunkedSend();
            bufferedChunkedCallbacks.shift()!(null);
            await waitForBufferedChunkedSend();
            strictEqual(bufferedChunkedRequest.writableLength, 9, `${protocol}: buffered chunk and terminator remain pending together`);
            bufferedChunkedCallbacks.shift()!(null);
            await withTimeout(bufferedChunkedFinished.promise, 1000, `${protocol} buffered chunked request end`);
            strictEqual(bufferedChunkedRequest.writableLength, 0);
        } finally {
            bufferedChunkedRequest.destroy();
        }

        const finalRequest = createRequest();
        const finalCallbacks: Array<(error?: Error | null) => void> = [];
        const finalWaiters: Array<() => void> = [];
        const finalTransport = {
            write(_chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                finalCallbacks.push(callback);
                finalWaiters.shift()?.();
                return true;
            },
            destroy() {},
        };
        const waitForFinalSend = () => withTimeout(finalCallbacks.length
            ? Promise.resolve()
            : new Promise<void>(resolve => { finalWaiters.push(resolve); }), 1000, `${protocol} final queued send`);
        Reflect.set(finalRequest, '_responseReaderStarted', true);
        Reflect.set(finalRequest, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(finalTransport);
            },
        });

        const finalFinished = Promise.withResolvers<void>();
        finalRequest.on('error', () => {});
        finalRequest.once('finish', finalFinished.resolve);
        try {
            finalRequest.end('tail');
            strictEqual(finalRequest.headersSent, true, `${protocol}: buffered end prepares headers synchronously`);
            const queuedEndLength = finalRequest.writableLength;
            strictEqual(finalRequest.getHeader('content-length'), 4, `${protocol}: buffered end preserves content-length framing`);
            ok(queuedEndLength > 4, `${protocol}: buffered end includes pending request head bytes`);
            await waitForFinalSend();
            const headerLength = finalRequest.writableLength - 4;
            ok(headerLength > 0, `${protocol}: buffered end accounts for request head`);
            finalCallbacks.shift()!(null);
            await waitForFinalSend();
            strictEqual(finalRequest.writableLength, 4);
            finalCallbacks.shift()!(null);
            await withTimeout(finalFinished.promise, 1000, `${protocol} final-chunk request end`);
            strictEqual(finalRequest.writableLength, 0);
            strictEqual(finalRequest.writableFinished, true);
        } finally {
            finalRequest.destroy();
        }

        const emptyRequest = createRequest();
        const emptyCallbacks: Array<(error?: Error | null) => void> = [];
        const emptyHeadStarted = Promise.withResolvers<void>();
        const emptyTransport = {
            write(_chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                emptyCallbacks.push(callback);
                emptyHeadStarted.resolve();
                return true;
            },
            destroy() {},
        };
        Reflect.set(emptyRequest, '_responseReaderStarted', true);
        Reflect.set(emptyRequest, 'method', 'POST');
        Reflect.set(emptyRequest, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(emptyTransport);
            },
        });
        const emptyFinished = Promise.withResolvers<void>();
        emptyRequest.on('error', () => {});
        emptyRequest.once('finish', emptyFinished.resolve);
        try {
            emptyRequest.end();
            strictEqual(emptyRequest.getHeader('content-length'), 0, `${protocol}: empty POST retains Content-Length: 0`);
            ok(emptyRequest.writableLength > 0, `${protocol}: empty buffered end reserves request-head bytes synchronously`);
            await withTimeout(emptyHeadStarted.promise, 1000, `${protocol} empty request head write`);
            strictEqual(emptyRequest.writableFinished, false, `${protocol}: empty end waits for head completion`);
            strictEqual(emptyCallbacks.length, 1);
            emptyCallbacks.shift()!(null);
            await withTimeout(emptyFinished.promise, 1000, `${protocol} buffered empty request end`);
            strictEqual(emptyRequest.writableLength, 0);
        } finally {
            emptyRequest.destroy();
        }

        const fixedLengthRequest = createRequest();
        const fixedLengthWrites: Uint8Array[] = [];
        const fixedLengthTransport = {
            write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
                fixedLengthWrites.push(chunk);
                callback(null);
                return true;
            },
            destroy() {},
        };
        Reflect.set(fixedLengthRequest, '_responseReaderStarted', true);
        Reflect.set(fixedLengthRequest, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(fixedLengthTransport);
            },
        });
        const fixedLengthFinished = Promise.withResolvers<void>();
        fixedLengthRequest.on('error', () => {});
        fixedLengthRequest.once('finish', fixedLengthFinished.resolve);
        try {
            fixedLengthRequest.setHeader('Content-Length', 4);
            strictEqual(fixedLengthRequest.write('tail'), true);
            strictEqual(fixedLengthRequest.getHeader('transfer-encoding'), undefined, `${protocol}: Content-Length streaming stays unchunked`);
            fixedLengthRequest.end();
            await withTimeout(fixedLengthFinished.promise, 1000, `${protocol} fixed-length request end`);
            strictEqual(Buffer.from(fixedLengthWrites[1]).toString(), 'tail');
        } finally {
            fixedLengthRequest.destroy();
        }

        const flushRequest = createRequest();
        Reflect.set(flushRequest, '_responseReaderStarted', true);
        Reflect.set(flushRequest, 'agent', {
            addRequest(request: { onSocket(socket: unknown): void }) {
                request.onSocket(fixedLengthTransport);
            },
        });
        const flushFinished = Promise.withResolvers<void>();
        flushRequest.on('error', () => {});
        flushRequest.once('finish', flushFinished.resolve);
        try {
            flushRequest.flushHeaders();
            strictEqual(flushRequest.headersSent, true, `${protocol}: flushHeaders prepares headers synchronously`);
            flushRequest.end();
            await withTimeout(flushFinished.promise, 1000, `${protocol} flushed request end`);
        } finally {
            flushRequest.destroy();
        }

        const unsupportedEncoding = createRequest();
        unsupportedEncoding.setHeader('Transfer-Encoding', 'gzip');
        throws(() => unsupportedEncoding.write('body'), { code: 'ERR_HTTP_INVALID_HEADER_VALUE' });
        strictEqual(unsupportedEncoding.writableLength, 0, `${protocol}: unsupported transfer coding queues no bytes`);
        strictEqual(Reflect.get(unsupportedEncoding, '_streamedBeforeEnd'), false, `${protocol}: rejected write does not commit streaming state`);
        throws(() => unsupportedEncoding.end('body'), { code: 'ERR_HTTP_INVALID_HEADER_VALUE' });
        strictEqual(unsupportedEncoding.writableEnded, false, `${protocol}: rejected end does not end the request`);
        strictEqual(unsupportedEncoding.writableLength, 0, `${protocol}: rejected end does not reserve bytes`);
        strictEqual((Reflect.get(unsupportedEncoding, '_requestBody') as Uint8Array[]).length, 0);
        unsupportedEncoding.destroy();
    }
});

Deno.test({ name: 'http: flushHeaders keeps later streamed POST data framed', timeout: 10000 }, async () => {
    const headers = Promise.withResolvers<{
        transferEncoding: string | string[] | undefined;
        contentLength: string | string[] | undefined;
    }>();
    const received = Promise.withResolvers<{ body: string; complete: boolean }>();
    const server = http.createServer((request, response) => {
        headers.resolve({
            transferEncoding: request.headers['transfer-encoding'],
            contentLength: request.headers['content-length'],
        });
        request.setEncoding('utf8');
        let body = '';
        request.on('data', chunk => { body += chunk; });
        request.once('end', () => {
            received.resolve({ body, complete: request.complete });
            response.end('ok');
        });
    });

    await withServer(server, async port => {
        const responseBody = Promise.withResolvers<string>();
        const request = http.request({ hostname: '127.0.0.1', port, method: 'POST', agent: false }, response => {
            response.setEncoding('utf8');
            let body = '';
            response.on('data', chunk => { body += chunk; });
            response.once('end', () => { responseBody.resolve(body); });
            response.once('error', responseBody.reject);
        });
        request.once('error', responseBody.reject);

        try {
            request.flushHeaders();
            const parsedHeaders = await withTimeout(headers.promise, 1000, 'flushed POST headers');
            strictEqual(parsedHeaders.transferEncoding, 'chunked');
            strictEqual(parsedHeaders.contentLength, undefined);
            request.write('first');
            request.end('second');

            const parsedRequest = await withTimeout(received.promise, 2000, 'flushed POST body');
            strictEqual(parsedRequest.body, 'firstsecond');
            strictEqual(parsedRequest.complete, true);
            strictEqual(await withTimeout(responseBody.promise, 2000, 'flushed POST response'), 'ok');
        } finally {
            request.destroy();
        }
    });
});

for (const body of [undefined, 'payload']) {
    Deno.test({ name: `http: res.end(${body === undefined ? 'callback' : 'data, callback'}) delivers its body and calls back once`, timeout: 10000 }, async () => {
        let calls = 0;
        let resolveEnd!: () => void;
        const endCalled = new Promise<void>(resolve => { resolveEnd = resolve; });
        const server = http.createServer((_req, res) => {
            const onEnd = () => { calls++; resolveEnd(); };
            if (body === undefined) res.end(onEnd);
            else res.end(body, onEnd);
        });
        await withServer(server, async (port) => {
            const result = await get(`http://127.0.0.1:${port}/`);
            strictEqual(result.body, body ?? '');
            await withTimeout(endCalled, 2000, 'response end callback');
            strictEqual(calls, 1, 'end callback must fire exactly once');
        });
    });
}

// --- 3. writeHead(statusCode, statusMessage) preserves custom message ------

Deno.test({ name: 'http: writeHead(statusCode, statusMessage) preserves custom statusMessage', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, 'Custom OK');
        res.end();
    });
    await withServer(server, async (port) => {
        const r = await get(`http://127.0.0.1:${port}/`);
        strictEqual(r.status, 200);
        strictEqual(r.statusMessage, 'Custom OK');
    });
});

// --- 4. flushHeaders() sends headers early; body still follows -------------

Deno.test({ name: 'http: flushHeaders() sends headers before body', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.setHeader('x-early', '1');
        res.flushHeaders();
        res.end('after-flush');
    });
    await withServer(server, async (port) => {
        const r = await get(`http://127.0.0.1:${port}/`);
        strictEqual(r.body, 'after-flush');
    });
});

// --- 5. writeEarlyHints callback fires (no-op path) ------------------------

Deno.test({ name: 'http: writeEarlyHints invokes callback', timeout: 10000 }, async () => {
    let fired = false;
    let resolveHint!: () => void;
    const hinted = new Promise<void>(resolve => { resolveHint = resolve; });
    const server = http.createServer((_req, res) => {
        res.writeEarlyHints({ link: '</style.css>; rel=preload' }, () => { fired = true; resolveHint(); });
        res.end('x');
    });
    await withServer(server, async (port) => {
        await get(`http://127.0.0.1:${port}/`);
        await withTimeout(hinted, 2000, 'writeEarlyHints callback');
        ok(fired, 'writeEarlyHints callback must fire');
    });
});

// --- 6. res.end after end: callback fires, no double-finish -----------------

Deno.test({ name: 'http: second res.end only invokes its own callback, no crash', timeout: 10000 }, async () => {
    let first = 0;
    let second = 0;
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const firstEnded = new Promise<void>(resolve => { resolveFirst = resolve; });
    const secondEnded = new Promise<void>(resolve => { resolveSecond = resolve; });
    const server = http.createServer((_req, res) => {
        res.end('a', () => { first++; resolveFirst(); });
        res.end('b', () => { second++; resolveSecond(); });
    });
    await withServer(server, async (port) => {
        await get(`http://127.0.0.1:${port}/`);
        await withTimeout(Promise.all([firstEnded, secondEnded]), 2000, 'res.end callbacks');
        strictEqual(first, 1, 'first end callback fires once');
        strictEqual(second, 1, 'second end callback fires once (no-op path)');
    });
});

// --- 7. HEAD response has no body but headers are sent ----------------------

Deno.test({ name: 'http: HEAD request returns headers with empty body', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.setHeader('x-custom', 'yes');
        res.end('should-not-appear-in-head');
    });
    await withServer(server, async (port) => {
        const result = await new Promise<{ ct: string | undefined; body: string }>((resolve, reject) => {
            const req = http.request(`http://127.0.0.1:${port}/`, { method: 'HEAD' }, (res) => {
                let body = '';
                res.on('data', (c) => (body += c));
                res.on('end', () => resolve({ ct: res.headers['content-type'] as string, body }));
            });
            req.once('error', reject);
            req.end();
        });
        strictEqual(result.ct, 'text/plain');
        strictEqual(result.body, '', 'HEAD response body must be empty');
    });
});

// --- 8. removeHeader before writeHead drops the header ---------------------

Deno.test({ name: 'http: removeHeader before writeHead drops the header', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.setHeader('x-drop', '1');
        res.removeHeader('x-drop');
        res.end('ok');
    });
    await withServer(server, async (port) => {
        const result = await new Promise<string | undefined>((resolve, reject) => {
            http.get(`http://127.0.0.1:${port}/`, (res) => {
                res.on('data', () => {});
                res.on('end', () => resolve(res.headers['x-drop'] as string | undefined));
            }).once('error', reject);
        });
        strictEqual(result, undefined, 'removed header must not be sent');
    });
});

// --- 9. client abort mid-body: no server 'error', no unhandled rejection ---

Deno.test({
    name: 'http: client abort mid-response does not emit server error',
    timeout: 10000,
}, async () => {
    const serverErrors: unknown[] = [];
    let connectionClosed!: () => void;
    const serverConnectionClosed = new Promise<void>(resolve => { connectionClosed = resolve; });

    const server = http.createServer((_req, res) => {
        let tickTimer: ReturnType<typeof setTimeout> | undefined;
        let responseClosed = false;
        res.once('close', () => {
            responseClosed = true;
            if (tickTimer !== undefined) clearTimeout(tickTimer);
        });
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
        // Keep writing until the peer leaves (Vite HMR style streaming).
        const tick = () => {
            if (responseClosed || res.writableEnded) return;
            res.write('x'.repeat(16 * 1024), (err) => {
                if (err || responseClosed) return;
                tickTimer = setTimeout(() => { tickTimer = undefined; tick(); }, 0);
            });
        };
        tick();
    });
    server.on('connection', socket => socket.once('close', connectionClosed));
    server.on('error', (err) => { serverErrors.push(err); });

    await withServer(server, async (port) => {
        const firstChunk = await new Promise<Buffer | string>((resolve, reject) => {
            let receivedResponseData = false;
            let settled = false;
            let timer: ReturnType<typeof setTimeout>;
            let req!: http.ClientRequest;

            const onError = (error: Error) => {
                if (receivedResponseData || settled) return;
                settled = true;
                clearTimeout(timer);
                req.destroy();
                reject(error);
            };
            const onClose = () => {
                clearTimeout(timer);
                req.off('error', onError);
                if (!receivedResponseData && !settled) {
                    settled = true;
                    reject(new Error('client closed before receiving response data'));
                }
            };

            req = http.get(`http://127.0.0.1:${port}/`, (res) => {
                res.once('data', (chunk: Buffer | string) => {
                    receivedResponseData = true;
                    settled = true;
                    clearTimeout(timer);
                    // Drop the client only after a real response chunk arrives.
                    req.destroy();
                    resolve(chunk);
                });
            });
            req.on('error', onError);
            req.once('close', onClose);
            timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                req.destroy();
                reject(new Error('client abort timed out before response data'));
            }, 5000);
        });
        ok(firstChunk.length > 0, 'client must receive response data before aborting');

        await withTimeout(serverConnectionClosed, 3000, 'server connection close after response abort');

        strictEqual(serverErrors.length, 0, `server must not emit disconnect as error: ${serverErrors}`);
    });
});

// --- 10. req.socket is HTTP-owned: address ok, write rejected, no dual I/O ---

Deno.test({
    name: 'http: req.socket is facade with address and no dual-write',
    timeout: 10000,
}, async () => {
    let socketLocalPort = 0;
    const events: string[] = [];

    const server = http.createServer((req, res) => {
        const sock = req.socket;
        const mode = req.url?.slice(1);
        ok(sock, 'req.socket must exist');
        const addr = sock.address();
        if (addr && typeof addr === 'object' && 'port' in addr) {
            socketLocalPort = addr.port;
        }
        if (mode !== 'finish') {
            sock.once('error', (error: NodeJS.ErrnoException) => {
                events.push('error');
                strictEqual(error.code, 'ERR_SOCKET_HTTP_SERVER');
                strictEqual(error.syscall, 'write');
                strictEqual(sock.destroyed, false);
                strictEqual(sock.writableEnded, false);
                res.end('ok');
            });
        }
        const callback = (error?: Error | null) => {
            events.push('callback');
            if (mode === 'finish') {
                strictEqual(error ?? null, null);
                res.end('ok');
            } else strictEqual((error as NodeJS.ErrnoException)?.code, 'ERR_SOCKET_HTTP_SERVER');
        };
        if (mode === 'write') strictEqual(sock.write('hijack', callback), false);
        else if (mode === 'end') strictEqual(sock.end(Buffer.from('hijack'), callback), sock);
        else if (mode === 'encoded-end') strictEqual(sock.end('hijack', 'utf8', callback), sock);
        else if (mode === 'empty-end') strictEqual(sock.end('', callback), sock);
        else strictEqual(sock.end(callback), sock);
        events.push('return');
        strictEqual(events.join(','), 'return');
        strictEqual(sock.writableEnded, mode === 'finish');
    });

    await withServer(server, async (port) => {
        for (const mode of ['write', 'end', 'encoded-end', 'empty-end', 'finish']) {
            events.length = 0;
            const result = await withTimeout(get(`http://127.0.0.1:${port}/${mode}`), 1000, mode);
            strictEqual(result.status, 200);
            strictEqual(result.body, 'ok');
            ok(socketLocalPort > 0, 'facade address() must report local port');
            strictEqual(events.join(','), mode === 'finish' ? 'return,callback' : 'return,callback,error');
        }
    });
});

// --- 11. closeAllConnections tears down active clients ---

Deno.test({
    name: 'http: closeAllConnections aborts active keep-alive client',
    timeout: 10000,
}, async () => {
    let server: http.Server;
    const gotRequest = new Promise<void>((resolve) => {
        server = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
            res.end('alive');
            resolve();
        });
    });

    await listen(server!);
    try {
        const addr = server!.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const net = await import('node:net');
        const sock = net.connect(addr.port, '127.0.0.1');
        const closed = new Promise<void>((resolve, reject) => {
            sock.once('close', resolve);
            sock.once('error', reject);
        });
        await new Promise<void>((resolve, reject) => {
            sock.once('connect', () => {
                sock.write('GET / HTTP/1.1\r\nHost: h\r\nConnection: keep-alive\r\n\r\n');
                resolve();
            });
            sock.once('error', reject);
        });
        await gotRequest;
        // Drain one response so the connection is tracked and idle keep-alive.
        await new Promise<void>((resolve) => {
            sock.once('data', () => resolve());
        });

        server!.closeAllConnections();
        await withTimeout(closed, 3000, 'closeAllConnections client close');
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'http: short-lived core connections release Node socket facades', timeout: 30000 }, async () => {
    let closedCount = 0;
    let resolveConnectionsClosed!: () => void;
    const connectionsClosed = new Promise<void>(resolve => { resolveConnectionsClosed = resolve; });
    const server = http.createServer((_req, res) => res.end('ok'));
    server.on('connection', socket => socket.once('close', () => {
        closedCount++;
        if (closedCount === 250) resolveConnectionsClosed();
    }));
    await withServer(server, async (port) => {
        for (let i = 0; i < 250; i++) {
            await new Promise<void>((resolve, reject) => {
                const req = http.get({
                    host: '127.0.0.1',
                    port,
                    path: `/?i=${i}`,
                    agent: false,
                    headers: { connection: 'close' },
                }, (res) => {
                    res.resume();
                    res.once('end', resolve);
                });
                req.once('error', reject);
            });
        }
        await withTimeout(connectionsClosed, 5000, 'all short-lived HTTP connections close');
        strictEqual(server.connections, 0, 'all short-lived HTTP socket facades must be released');
    });
});

Deno.test({ name: 'http: keep-alive reuses one facade and releases it at terminal close', timeout: 15000 }, async () => {
    const sockets = new Set<unknown>();
    const timeouts: number[] = [];
    let resolveSocketClosed!: () => void;
    const socketClosed = new Promise<void>(resolve => { resolveSocketClosed = resolve; });
    const server = http.createServer((req, res) => {
        sockets.add(req.socket);
        res.end('ok');
    });
    server.once('connection', socket => socket.once('close', resolveSocketClosed));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');
        const request = () => new Promise<void>((resolve, reject) => {
            const req = http.get({ host: '127.0.0.1', port: addr.port, agent }, (res) => {
                timeouts.push(res.socket.timeout ?? 0);
                res.setTimeout(10000);
                res.resume();
                res.once('end', resolve);
            });
            req.once('error', reject);
        });
        await request();
        await request();
        strictEqual(timeouts.join(','), '0,0', 'a pooled socket must not retain a previous response timeout');
        strictEqual(sockets.size, 1, 'keep-alive requests must share one Node facade');
        strictEqual(server.connections, 1);
        agent.destroy();
        await withTimeout(socketClosed, 3000, 'destroyed keep-alive server socket close');
        strictEqual(server.connections, 0);
    } finally {
        agent.destroy();
        await close(server);
    }
});

// --- 12. client closes mid-request-body: coded EOF, no server 'error' ---

Deno.test({
    name: 'http: client abort mid-request-body does not emit server error',
    timeout: 10000,
}, async () => {
    const serverErrors: unknown[] = [];
    let bodyError: unknown;
    let bodyDone: () => void;
    let responseSettled!: () => void;
    let partialBodyReceived: () => void;
    let clientAborted = false;
    const bodyGate = new Promise<void>((r) => { bodyDone = r; });
    const responseDone = new Promise<void>(resolve => { responseSettled = resolve; });
    const partialBodyGate = new Promise<void>((r) => { partialBodyReceived = r; });

    const server = http.createServer(async (req, res) => {
        res.once('finish', responseSettled);
        res.once('close', responseSettled);
        try {
            for await (const chunk of req) {
                if (chunk.length > 0) partialBodyReceived();
            }
        } catch (err) {
            bodyError = err;
        } finally {
            bodyDone();
        }
        if (!res.headersSent) res.writeHead(200);
        res.end('ok');
    });
    server.on('error', (err) => { serverErrors.push(err); });

    await withServer(server, async (port) => {
        // Open a raw TCP client: partial Content-Length body, then RST/FIN.
        const net = await import('node:net');
        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            let connected = false;
            let closeSeen = false;
            let settled = false;
            let timer: ReturnType<typeof setTimeout>;
            let onConnect: () => void;
            let onError: (error: Error) => void;
            let onClose: () => void;

            const cleanup = () => {
                clearTimeout(timer);
                sock.off('connect', onConnect);
                sock.off('error', onError);
                sock.off('close', onClose);
            };
            const fail = (error: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                sock.off('connect', onConnect);
                if (closeSeen) {
                    sock.off('error', onError);
                    sock.off('close', onClose);
                } else {
                    sock.once('close', () => sock.off('error', onError));
                    sock.destroy();
                }
                reject(error);
            };
            onConnect = () => {
                connected = true;
                sock.write(
                    'POST /upload HTTP/1.1\r\n' +
                    'Host: 127.0.0.1\r\n' +
                    'Content-Length: 100\r\n' +
                    '\r\n' +
                    'partial',
                    (error?: Error | null) => {
                        if (error && (!clientAborted || !isExpectedDisconnectError(error))) fail(error);
                    },
                );
            };
            onError = (error: Error) => {
                if (!clientAborted || !isExpectedDisconnectError(error)) fail(error);
            };
            onClose = () => {
                closeSeen = true;
                if (!clientAborted) {
                    fail(new Error(connected
                        ? 'client socket closed before the intentional mid-body abort'
                        : 'client socket closed before connecting'));
                    return;
                }
                if (settled) {
                    cleanup();
                    return;
                }
                settled = true;
                cleanup();
                resolve();
            };

            timer = setTimeout(() => {
                fail(new Error('server did not receive the partial request body before timeout'));
            }, 5000);
            sock.once('connect', onConnect);
            sock.on('error', onError);
            sock.once('close', onClose);
            void partialBodyGate.then(() => {
                if (settled) return;
                if (!connected) {
                    fail(new Error('server received request body before the client connect event'));
                    return;
                }
                // The server confirmed receipt of body bytes; now disconnect
                // before satisfying Content-Length.
                clientAborted = true;
                sock.destroy();
            });
        });

        await bodyGate;
        await withTimeout(responseDone, 2000, 'server response completion after request abort');

        strictEqual(serverErrors.length, 0, `server must not emit body-EOF as error: ${serverErrors}`);
        // Peer left mid-body: stream ends quietly (aborted/complete). A throw is ok
        // only when it carries a structured disconnect code — never a bare message.
        if (bodyError !== undefined) {
            const code = bodyError instanceof Error ? Reflect.get(bodyError, 'code') : undefined;
            ok(
                clientAborted && isExpectedDisconnectError(bodyError),
                `body error must be an expected disconnect after the intentional abort, got ${String(bodyError)} code=${String(code)}`,
            );
        }
    });
});
