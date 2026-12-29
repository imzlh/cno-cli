import { strictEqual, deepStrictEqual, ok, throws } from 'node:assert';
import { ADDRCONFIG } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { close as tcpClose } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout';

const ssl = import.meta.use('ssl');

/**
 * Client-side http.request semantics, every expectation measured against real
 * node v24 first (probes in /d/tmp/ag-http/). These cover defects where cno was
 * either silent where node reports, or more permissive than node:
 *   - ClientRequest never emitted 'close' in ANY terminal path
 *   - destroy()/abort() emitted no ECONNRESET
 *   - an AbortSignal produced no AbortError, and a pre-aborted signal was ignored
 *   - duplicate response headers were always arrayed instead of node's
 *     first-wins / comma-join / set-cookie-array split
 *   - an illegal method or path reached the wire
 *   - Expect: 100-continue deadlocked (head was never flushed before end())
 *   - res.destroy() mid-body emitted no 'aborted'
 */

function tcpListen(server: net.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
        server.once('error', reject);
    });
}

/** A peer that accepts and then says nothing, so the client stays in-flight. */
async function withSilentPeer(run: (port: number) => Promise<void>): Promise<void> {
    const peer = net.createServer((s) => {
        s.on('data', () => {});
        s.on('error', () => {});
    });
    const port = await tcpListen(peer);
    try {
        await run(port);
    } finally {
        await tcpClose(peer);
    }
}

/** Collect events until `until` fires, with a hard cap so a hang is a failure. */
function collect(
    build: (record: (e: string) => void, done: () => void) => void,
    capMs = 4000,
): Promise<string[]> {
    return new Promise((resolve) => {
        const events: string[] = [];
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve(events);
        };
        const timer = setTimeout(() => {
            events.push('TIMEBOX');
            finish();
        }, capMs);
        build((e) => events.push(e), () => {
            clearTimeout(timer);
            finish();
        });
    });
}

type PooledGet = (
    path: string,
    callback: (response: http.IncomingMessage) => void,
    signal?: AbortSignal,
) => http.ClientRequest;
type LifecycleError = Error & { code?: string };

async function withPooledServer(
    secure: boolean,
    listener: http.RequestListener,
    run: (get: PooledGet, agent: http.Agent) => Promise<void>,
): Promise<void> {
    const credentials = secure ? ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 }) : undefined;
    const server = credentials ? https.createServer(credentials, listener) : http.createServer(listener);
    const agent = credentials
        ? new https.Agent({ ca: credentials.cert, keepAlive: true, maxSockets: 1, maxTotalSockets: 1 })
        : new http.Agent({ keepAlive: true, maxSockets: 1, maxTotalSockets: 1 });
    const requests: http.ClientRequest[] = [];
    try {
        const port = await tcpListen(server);
        const get: PooledGet = (path, callback, signal) => {
            const options: https.RequestOptions = {
                host: '127.0.0.1', port, path, agent, signal,
                ...(credentials ? { ca: credentials.cert, servername: 'localhost' } : {}),
            };
            const request = secure ? https.get(options, callback) : http.get(options, callback);
            requests.push(request);
            return request;
        };
        await run(get, agent);
    } finally {
        for (const request of requests) {
            if (!request.destroyed && !request.res?.complete) request.destroy();
        }
        agent.destroy();
        server.closeAllConnections();
        await withTimeout(tcpClose(server), 4000, 'HTTP lifecycle operation');
    }
}

// --- 'close' is emitted in every terminal path ------------------------------

Deno.test({ name: "http client: ClientRequest emits 'close' on a successful request", timeout: 15000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('BODY');
    });
    const port = await tcpListen(server);
    try {
        const events = await collect((record, done) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
                res.resume();
                res.on('end', () => record('res-end'));
            });
            req.on('close', () => { record('req-close'); done(); });
            req.on('error', (e: any) => { record('req-error:' + e.code); done(); });
            req.end();
        });
        ok(events.includes('req-close'), `request must emit 'close'; got ${JSON.stringify(events)}`);
        ok(!events.includes('TIMEBOX'), `must not hang; got ${JSON.stringify(events)}`);
    } finally {
        await tcpClose(server);
    }
});

Deno.test({ name: "http client: destroy() emits ECONNRESET then 'close'", timeout: 15000 }, async () => {
    await withSilentPeer(async (port) => {
        const events = await collect((record, done) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, () => record('response'));
            req.on('error', (e: any) => record('error:' + e.code));
            req.on('close', () => { record('close'); done(); });
            req.end();
            setTimeout(() => req.destroy(), 60);
        });
        ok(events.includes('error:ECONNRESET'), `destroy() on an in-flight request must surface ECONNRESET; got ${JSON.stringify(events)}`);
        ok(events.includes('close'), `must emit 'close'; got ${JSON.stringify(events)}`);
        strictEqual(events.indexOf('error:ECONNRESET') < events.indexOf('close'), true, 'error must precede close');
    });
});

Deno.test({ name: "http client: destroy(error) reports that error, not ECONNRESET", timeout: 15000 }, async () => {
    await withSilentPeer(async (port) => {
        const events = await collect((record, done) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, () => record('response'));
            req.on('error', (e: any) => record('error:' + e.message));
            req.on('close', () => { record('close'); done(); });
            req.end();
            setTimeout(() => req.destroy(new Error('boom')), 60);
        });
        ok(events.includes('error:boom'), `explicit error must be reported verbatim; got ${JSON.stringify(events)}`);
        ok(!events.includes('error:socket hang up'), `must not also raise ECONNRESET; got ${JSON.stringify(events)}`);
        ok(events.includes('close'), `must emit 'close'; got ${JSON.stringify(events)}`);
    });
});

Deno.test({ name: "http client: abort() emits 'abort', ECONNRESET and 'close', and sets req.aborted", timeout: 15000 }, async () => {
    await withSilentPeer(async (port) => {
        let abortedFlag: boolean | undefined;
        const events = await collect((record, done) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, () => record('response'));
            req.on('abort', () => record('abort'));
            req.on('error', (e: any) => record('error:' + e.code));
            req.on('close', () => { abortedFlag = req.aborted; record('close'); done(); });
            req.end();
            setTimeout(() => req.abort(), 60);
        });
        deepStrictEqual(events, ['abort', 'error:ECONNRESET', 'close'], `unexpected sequence: ${JSON.stringify(events)}`);
        strictEqual(abortedFlag, true, 'legacy abort() must set req.aborted');
    });
});

// --- AbortSignal -----------------------------------------------------------

Deno.test({ name: 'http client: AbortSignal produces an ABORT_ERR AbortError', timeout: 15000 }, async () => {
    await withSilentPeer(async (port) => {
        let seen: any = null;
        let abortedFlag: boolean | undefined;
        const events = await collect((record, done) => {
            const ac = new AbortController();
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false, signal: ac.signal }, () => record('response'));
            req.on('error', (e: any) => { seen = e; record('error'); });
            req.on('close', () => { abortedFlag = req.aborted; record('close'); done(); });
            req.end();
            setTimeout(() => ac.abort(), 60);
        });
        ok(events.includes('error'), `signal abort must emit 'error'; got ${JSON.stringify(events)}`);
        ok(events.includes('close'), `signal abort must emit 'close'; got ${JSON.stringify(events)}`);
        strictEqual(seen?.name, 'AbortError');
        strictEqual(seen?.code, 'ABORT_ERR');
        // node's http client ignores signal.reason entirely, unlike fetch.
        strictEqual(seen?.message, 'The operation was aborted');
        strictEqual(abortedFlag, false, 'a signal abort must NOT set the legacy req.aborted flag');
    });
});

Deno.test({ name: 'http client: a custom abort reason is still reported as ABORT_ERR', timeout: 15000 }, async () => {
    await withSilentPeer(async (port) => {
        let seen: any = null;
        await collect((record, done) => {
            const ac = new AbortController();
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false, signal: ac.signal }, () => record('response'));
            req.on('error', (e: any) => { seen = e; record('error'); done(); });
            req.end();
            setTimeout(() => ac.abort(new Error('MYREASON')), 60);
        });
        strictEqual(seen?.name, 'AbortError', 'node substitutes its own AbortError rather than propagating the reason');
        strictEqual(seen?.code, 'ABORT_ERR');
        ok(seen?.message !== 'MYREASON', 'the reason must not leak through on the http client path');
    });
});

Deno.test({ name: 'http client: an already-aborted signal fails the request immediately', timeout: 15000 }, async () => {
    await withSilentPeer(async (port) => {
        let seen: any = null;
        const events = await collect((record, done) => {
            const ac = new AbortController();
            ac.abort();
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false, signal: ac.signal }, () => record('response'));
            req.on('error', (e: any) => { seen = e; record('error'); });
            req.on('close', () => { record('close'); done(); });
            req.end();
        }, 3000);
        ok(!events.includes('TIMEBOX'), `a pre-aborted signal must not hang; got ${JSON.stringify(events)}`);
        ok(events.includes('error'), `must emit 'error'; got ${JSON.stringify(events)}`);
        strictEqual(seen?.code, 'ABORT_ERR');
        ok(!events.includes('response'), 'must never reach the server');
    });
});

// --- duplicate response headers -------------------------------------------

Deno.test({ name: 'http client: duplicate response headers preserve Node joins and distinct values', timeout: 15000 }, async () => {
    const rawResponse = [
        'HTTP/1.1 200 OK',
        'Set-Cookie: a=1', 'Set-Cookie: b=2',
        'X-Custom: A', 'X-Custom: B',
        'Content-Type: A', 'Content-Type: B',
        'Cookie: A', 'Cookie: B',
        'Content-Length: 2', '', 'ok',
    ].join('\r\n');
    const peer = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('data', () => socket.write(rawResponse));
    });
    const port = await tcpListen(peer);
    try {
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
                res.resume();
                res.on('end', () => resolve(res));
            });
            req.on('error', reject);
            req.end();
        });
        deepStrictEqual(response.headers['set-cookie'], ['a=1', 'b=2']);
        strictEqual(response.headers['x-custom'], 'A, B');
        strictEqual(response.headers['content-type'], 'A', 'content-type is first-wins in node, not arrayed and not joined');
        strictEqual(response.headers['cookie'], 'A; B');
        // headersDistinct must NOT lose the value that `headers` discards.
        deepStrictEqual(response.headersDistinct['content-type'], ['A', 'B']);
    } finally {
        await tcpClose(peer);
    }
});

// --- method / path validation ---------------------------------------------

Deno.test({ name: 'http client: an illegal method throws ERR_INVALID_HTTP_TOKEN', timeout: 10000 }, () => {
    throws(
        () => http.request({ host: '127.0.0.1', port: 1, path: '/x', method: 'BAD METHOD' }),
        (e: any) => e.code === 'ERR_INVALID_HTTP_TOKEN',
        'a method with a space must be rejected before it can reach the wire',
    );
});

Deno.test({ name: 'http client: a CRLF method throws synchronously', timeout: 10000 }, () => {
    throws(
        () => http.request({ host: '127.0.0.1', port: 1, path: '/x', method: 'GET / HTTP/1.1\r\nX-Injected: yes\r\nGET' }),
        (e: any) => e.code === 'ERR_INVALID_HTTP_TOKEN',
    );
});

Deno.test({ name: 'http client: an unescaped path throws ERR_UNESCAPED_CHARACTERS', timeout: 10000 }, () => {
    throws(
        () => http.request({ host: '127.0.0.1', port: 1, path: '/he llo' }),
        (e: any) => e.code === 'ERR_UNESCAPED_CHARACTERS',
    );
    throws(
        () => http.request({ host: '127.0.0.1', port: 1, path: '/x\r\nX-Injected: yes\r\n' }),
        (e: any) => e.code === 'ERR_UNESCAPED_CHARACTERS',
        'CRLF in the path must be a synchronous throw, not a deferred request error',
    );
});

Deno.test({ name: 'http: header validation preserves response, coercion, and mutation semantics', timeout: 10000 }, () => {
    const req = http.request({ host: '127.0.0.1', port: 1, path: '/x' });
    req.on('error', () => {});
    const response = new http.ServerResponse(new http.IncomingMessage(null));
    const outgoing = [req, response];
    const invalidValue = (error: unknown): boolean => error instanceof TypeError
        && 'code' in error
        && error.code === 'ERR_HTTP_INVALID_HEADER_VALUE';
    const untaggedTypeError = (error: unknown): boolean => error instanceof TypeError && !('code' in error);

    throws(() => req.setHeader('X-Ok', 'bad\nvalue'), { code: 'ERR_INVALID_CHAR' });
    throws(() => req.setHeader('X:Y', 'v'), { code: 'ERR_INVALID_HTTP_TOKEN' });
    throws(() => Reflect.apply(req.appendHeader, req, ['X-Undefined', undefined]), invalidValue);
    throws(() => Reflect.apply(req.setHeader, req, ['X:Y', undefined]), { code: 'ERR_INVALID_HTTP_TOKEN' });

    for (const value of [null, 1, [undefined, null, 1]]) {
        Reflect.apply(http.validateHeaderValue, http, ['X-Coercion', value]);
        Reflect.apply(req.setHeader, req, ['X-Coercion', value]);
        strictEqual(req.getHeader('X-Coercion'), value);
    }
    for (const message of outgoing) {
        throws(() => Reflect.apply(message.setHeader, message, ['X-Undefined', undefined]), invalidValue);
        for (const [header, value] of [['X-Null', null], ['X-Number', 12]] as const) {
            Reflect.apply(message.setHeader, message, [header, value]);
        }
        strictEqual(message.getHeader('X-Null'), null);
        strictEqual(message.getHeader('X-Number'), 12);
        Reflect.apply(message.setHeader, message, ['X-Undefined-Array', [undefined]]);
        deepStrictEqual(message.getHeader('X-Undefined-Array'), [undefined]);
        throws(() => Reflect.apply(message.setHeader, message, ['X-Symbol', Symbol('value')]), untaggedTypeError);
        throws(() => Reflect.apply(http.validateHeaderValue, http, ['X-Undefined', undefined]), invalidValue);
        Reflect.apply(http.validateHeaderValue, http, ['X-Null', null]);
        Reflect.apply(http.validateHeaderValue, http, ['X-Number', 12]);
        throws(() => Reflect.apply(http.validateHeaderValue, http, ['X-Symbol', Symbol('value')]), untaggedTypeError);

        message.setHeader('X-Original', 'before');
        const rawNamesBeforeFailure = message.getRawHeaderNames();
        throws(() => Reflect.apply(message.setHeader, message, ['x-original', 'bad\nvalue']), { code: 'ERR_INVALID_CHAR' });
        throws(() => Reflect.apply(message.setHeader, message, ['X-New-Failure', 'bad\nvalue']), { code: 'ERR_INVALID_CHAR' });
        deepStrictEqual(message.getRawHeaderNames(), rawNamesBeforeFailure);
        strictEqual(message.getRawHeaderNames().find((name) => name.toLowerCase() === 'x-original'), 'X-Original');
        strictEqual(message.getHeader('X-Original'), 'before');
        strictEqual(message.hasHeader('X-New-Failure'), false);
    }
    ok(!req.getRawHeaderNames().includes('X-Ok'));
    ok(!req.getRawHeaderNames().includes('X-Undefined'));

    let conversions = 0;
    const coercible = {
        toString() {
            conversions++;
            return 'safe';
        },
    };
    Reflect.apply(req.appendHeader, req, ['X-Append', coercible]);
    strictEqual(conversions, 2);
    conversions = 0;
    Reflect.apply(req.appendHeader, req, ['X-Append', coercible]);
    strictEqual(conversions, 1);

    let arrayConversions = 0;
    const array = Object.assign(['ignored\nvalue'], {
        toString() {
            arrayConversions++;
            return 'safe';
        },
    });
    Reflect.apply(req.setHeader, req, ['X-Custom-Array', array]);
    strictEqual(arrayConversions, 1);
    const invalidArray = Object.assign(['safe'], { toString: () => 'bad\nvalue' });
    throws(() => Reflect.apply(req.setHeader, req, ['X-Invalid-Array', invalidArray]), { code: 'ERR_INVALID_CHAR' });
    strictEqual(req.hasHeader('X-Invalid-Array'), false);

    req.destroy();
    response.destroy();
});

// --- Expect: 100-continue -------------------------------------------------

Deno.test({ name: 'http client: Expect 100-continue completes the handshake', timeout: 20000 }, async () => {
    // Raw peer so the 100 is emitted deliberately, and so the test can observe
    // that the head arrived BEFORE any body was written.
    let headSeenBeforeBody = false;
    const peer = net.createServer((s) => {
        let buf = '';
        let replied = false;
        s.on('error', () => {});
        s.on('data', (d) => {
            buf += d.toString('latin1');
            if (!replied && buf.includes('\r\n\r\n')) {
                replied = true;
                const [head, ...rest] = buf.split('\r\n\r\n');
                headSeenBeforeBody = rest.join('').length === 0;
                if (/expect:\s*100-continue/i.test(head)) s.write('HTTP/1.1 100 Continue\r\n\r\n');
                const waitBody = () => {
                    const body = buf.split('\r\n\r\n').slice(1).join('\r\n\r\n');
                    if (body.length >= 3) s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK');
                    else setTimeout(waitBody, 20);
                };
                setTimeout(waitBody, 10);
            }
        });
    });
    const port = await tcpListen(peer);
    try {
        const events = await collect((record, done) => {
            const req = http.request({
                host: '127.0.0.1', port, path: '/', method: 'POST', agent: false,
                headers: { Expect: '100-continue', 'Content-Length': '3' },
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => { record('res:' + res.statusCode + ':' + Buffer.concat(chunks).toString()); done(); });
            });
            // Deliberately do NOT call end() until 'continue' arrives: this is
            // node's documented flow and it deadlocked before the head was
            // flushed at construction time.
            req.on('continue', () => { record('continue'); req.end('abc'); });
            req.on('information', (info: any) => record('info:' + info.statusCode));
            req.on('error', (e: any) => { record('error:' + e.code); done(); });
        }, 8000);
        ok(!events.includes('TIMEBOX'), `the 100-continue flow must not deadlock; got ${JSON.stringify(events)}`);
        deepStrictEqual(events, ['continue', 'info:100', 'res:200:OK'], `unexpected sequence: ${JSON.stringify(events)}`);
        ok(headSeenBeforeBody, 'the head must reach the server before any body byte');
    } finally {
        await tcpClose(peer);
    }
});

Deno.test({ name: 'http client: flushHeaders() puts the head on the wire before end()', timeout: 20000 }, async () => {
    let sawHead = false;
    const peer = net.createServer((s) => {
        let buf = '';
        s.on('error', () => {});
        s.on('data', (d) => {
            buf += d.toString('latin1');
            if (buf.includes('\r\n\r\n')) {
                sawHead = true;
                s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK');
            }
        });
    });
    const port = await tcpListen(peer);
    try {
        const req = http.request({
            host: '127.0.0.1', port, path: '/', method: 'POST', agent: false,
            headers: { 'Content-Length': '3' },
        });
        req.on('error', () => {});
        req.flushHeaders();
        // Give the flush a chance to reach the peer with no end() call at all.
        await new Promise((r) => setTimeout(r, 400));
        ok(sawHead, 'flushHeaders() must actually write the head, not just set headersSent');
        req.destroy();
    } finally {
        await tcpClose(peer);
    }
});

// --- response cancellation and pooled transport ownership ------------------

Deno.test({ name: 'http client: cancelling an incomplete response releases the pooled transport', timeout: 45000 }, async () => {
    for (const secure of [false, true]) {
        for (const cancellation of ['response', 'request', 'error', 'signal', 'abort'] as const) {
            const label = `${secure ? 'https' : 'http'}: ${cancellation}`;
            await withPooledServer(secure, (req, res) => {
                if (req.url === '/hold') res.write('FIRST');
                else res.end('QUEUED');
            }, async (get, agent) => {
                const controller = new AbortController();
                const requestErrors: LifecycleError[] = [];
                const responseErrors: LifecycleError[] = [];
                const events: string[] = [];
                let requestCloses = 0;
                let responseCloses = 0;
                let socketCloses = 0;
                let aborted = 0;
                let ended = 0;
                let abortEvents = 0;
                let socketDestroyedAtRequestError: boolean | undefined;
                let request!: http.ClientRequest;
                let closeRequest!: () => void;
                const requestClosed = new Promise<void>((resolve) => { closeRequest = resolve; });
                const active = new Promise<{
                    response: http.IncomingMessage;
                    socket: net.Socket;
                    responseClosed: Promise<void>;
                    socketClosed: Promise<void>;
                }>((resolve, reject) => {
                    request = get('/hold', (response) => {
                        const socket = response.socket;
                        const socketClosed = new Promise<void>((done) => {
                            socket.on('close', () => { socketCloses++; done(); });
                        });
                        const responseClosed = new Promise<void>((done) => {
                            response.on('close', () => { responseCloses++; done(); });
                        });
                        response.on('aborted', () => { aborted++; });
                        response.on('aborted', () => { events.push('response-aborted'); });
                        response.on('end', () => { ended++; });
                        response.on('error', (error) => { responseErrors.push(error); events.push('response-error'); });
                        response.once('data', () => resolve({ response, socket, responseClosed, socketClosed }));
                    }, controller.signal);
                    request.on('abort', () => { abortEvents++; });
                    request.on('close', () => { requestCloses++; closeRequest(); });
                    request.on('error', (error) => {
                        requestErrors.push(error);
                        events.push('request-error');
                        socketDestroyedAtRequestError = request.socket.destroyed;
                        reject(error);
                    });
                });
                const { response, socket, responseClosed, socketClosed } = await withTimeout(active, 4000, 'HTTP lifecycle operation');
                const queued = new Promise<string>((resolve, reject) => {
                    const next = get('/queued', (res) => {
                        let body = '';
                        res.setEncoding('utf8');
                        res.on('data', (chunk: string) => { body += chunk; });
                        res.once('end', () => resolve(body));
                        res.once('error', reject);
                    });
                    next.on('error', reject);
                });
                void queued.catch(() => {});
                strictEqual(Object.values(agent.requests).flat().length, 1, label);
                const suppliedError = Object.assign(new Error('cancel request'), { code: 'CUSTOM' });
                if (cancellation === 'response') response.destroy();
                else if (cancellation === 'signal') controller.abort();
                else if (cancellation === 'abort') request.abort();
                else request.destroy(cancellation === 'error' ? suppliedError : undefined);
                const [, , , body] = await withTimeout(Promise.all([responseClosed, socketClosed, requestClosed, queued]), 4000, 'HTTP lifecycle operation');
                strictEqual(body, 'QUEUED', label);
                strictEqual(socket.destroyed, true, label);
                strictEqual(response.destroyed, true, label);
                strictEqual(response.complete, false, label);
                strictEqual(response.aborted, true, label);
                deepStrictEqual([requestCloses, responseCloses, socketCloses, aborted, ended], [1, 1, 1, 1, 0], label);
                deepStrictEqual(Object.values(agent.requests).flat(), [], label);
                deepStrictEqual(responseErrors.map((error) => error.code), cancellation === 'response' ? [] : ['ECONNRESET'], label);
                strictEqual(events[0], cancellation === 'signal' || cancellation === 'error' ? 'request-error' : 'response-aborted', label);
                strictEqual(abortEvents, cancellation === 'abort' ? 1 : 0, label);
                strictEqual(request.aborted, cancellation === 'abort', label);
                if (cancellation === 'signal' || cancellation === 'error') {
                    strictEqual(socketDestroyedAtRequestError, true, label);
                }
                if (cancellation === 'signal') {
                    strictEqual(requestErrors.length, 1, label);
                    strictEqual(requestErrors[0].name, 'AbortError', label);
                    strictEqual(requestErrors[0].code, 'ABORT_ERR', label);
                } else if (cancellation === 'error') {
                    deepStrictEqual(requestErrors, [suppliedError], label);
                    strictEqual(requestErrors[0], suppliedError, label);
                } else {
                    deepStrictEqual(requestErrors, [], label);
                }
            });
        }
    }
});

Deno.test({ name: 'http client: completed owners cannot destroy a reused pooled transport', timeout: 20000 }, async () => {
    for (const secure of [false, true]) {
        const label = secure ? 'https' : 'http';
        let finishNext!: () => void;
        await withPooledServer(secure, (req, res) => {
            if (req.url === '/next') {
                finishNext = () => res.end('DONE');
                res.write('NEXT');
            } else {
                res.end('FIRST');
            }
        }, async (get) => {
            const controller = new AbortController();
            const errors: Error[] = [];
            let requestCloses = 0;
            let responseCloses = 0;
            let socketCloses = 0;
            let aborted = 0;
            let firstRequest!: http.ClientRequest;
            const first = new Promise<{
                response: http.IncomingMessage;
                socket: net.Socket;
                closed: Promise<void>;
                body: string;
            }>((resolve, reject) => {
                firstRequest = get('/first', (response) => {
                    const socket = response.socket;
                    socket.on('close', () => { socketCloses++; });
                    const closed = new Promise<void>((done) => {
                        response.on('close', () => { responseCloses++; done(); });
                    });
                    let body = '';
                    response.setEncoding('utf8');
                    response.on('data', (chunk: string) => { body += chunk; });
                    response.on('aborted', () => { aborted++; });
                    response.on('error', (error) => { errors.push(error); reject(error); });
                    response.once('end', () => resolve({ response, socket, closed, body }));
                }, controller.signal);
                firstRequest.on('error', (error) => { errors.push(error); reject(error); });
                firstRequest.on('close', () => { requestCloses++; });
            });
            const requestClosed = new Promise<void>((resolve) => firstRequest.once('close', resolve));
            const { response, socket, closed, body } = await withTimeout(first, 4000, 'HTTP lifecycle operation');
            await withTimeout(Promise.all([closed, requestClosed]), 4000, 'HTTP lifecycle operation');
            strictEqual(body, 'FIRST', label);
            let nextRequest!: http.ClientRequest;
            let nextSocket: net.Socket | undefined;
            let started!: () => void;
            const nextStarted = new Promise<void>((resolve) => { started = resolve; });
            const next = new Promise<string>((resolve, reject) => {
                nextRequest = get('/next', (res) => {
                    nextSocket = res.socket;
                    let body = '';
                    res.setEncoding('utf8');
                    res.once('data', started);
                    res.on('data', (chunk: string) => { body += chunk; });
                    res.once('end', () => resolve(body));
                    res.once('error', reject);
                });
                nextRequest.on('error', reject);
            });
            void next.catch(() => {});
            await withTimeout(nextStarted, 4000, 'HTTP lifecycle operation');
            strictEqual(nextRequest.reusedSocket, true, label);
            strictEqual(nextSocket, socket, label);
            response.destroy();
            firstRequest.destroy();
            controller.abort();
            strictEqual(socket.destroyed, false, label);
            finishNext();
            strictEqual(await withTimeout(next, 4000, 'HTTP lifecycle operation'), 'NEXTDONE', label);
            strictEqual(socket.destroyed, false, label);
            strictEqual(response.complete, true, label);
            strictEqual(response.aborted, false, label);
            deepStrictEqual(errors, [], label);
            deepStrictEqual([requestCloses, responseCloses, socketCloses, aborted], [1, 1, 0, 0], label);
        });
    }
});

// --- Agent.getName pool key ----------------------------------------------

Deno.test({ name: 'http client: Agent.getName matches node exactly', timeout: 10000 }, () => {
    const agent = new http.Agent();
    strictEqual(agent.getName({ host: 'h', port: 8080 } as any), 'h:8080:');
    strictEqual(agent.getName({ host: 'h', port: 8080, localAddress: '1.2.3.4' } as any), 'h:8080:1.2.3.4');
    // family is part of the key: a v4 and a v6 socket are not interchangeable.
    strictEqual(agent.getName({ host: 'h', port: 8080, family: 6 } as any), 'h:8080::6');
    strictEqual(agent.getName({ host: 'h', port: 8080, family: 4 } as any), 'h:8080::4');
    strictEqual(agent.getName({ host: 'h', port: 8080, socketPath: '/one.sock' }), 'h:8080::/one.sock');
    strictEqual(agent.getName({ host: 'h', port: 8080, socketPath: '/two.sock' }), 'h:8080::/two.sock');
    // no port => empty segment, NOT the agent's defaultPort.
    strictEqual(agent.getName({} as any), 'localhost::');
    agent.destroy();
});

Deno.test({ name: "http client: Agent emits 'free' when a socket returns to the pool", timeout: 15000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x');
    });
    const port = await tcpListen(server);
    const agent = new http.Agent({ keepAlive: true });
    try {
        let freeCount = 0;
        agent.on('free', () => { freeCount++; });
        await new Promise<void>((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/', agent }, (res) => {
                res.resume();
                res.on('end', () => resolve());
            });
            req.on('error', reject);
            req.end();
        });
        await new Promise((r) => setTimeout(r, 120));
        strictEqual(freeCount, 1, "a pooled socket must raise exactly one 'free'");
    } finally {
        agent.destroy();
        await tcpClose(server);
    }
});

Deno.test({ name: 'http client: Agent forwards TCP options and separates socketPath from request path', timeout: 15000 }, async () => {
    const accepted = new Set<net.Socket>();
    const paths: string[] = [];
    const peers: string[] = [];
    const requests: http.ClientRequest[] = [];
    const server = net.createServer((socket) => {
        accepted.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => accepted.delete(socket));
        let head = '';
        const onData = (chunk: Buffer) => {
            head += chunk.toString();
            if (!head.includes('\r\n\r\n')) return;
            socket.off('data', onData);
            paths.push(head.split('\r\n')[0]);
            peers.push(socket.remoteAddress ?? '');
            socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        };
        socket.on('data', onData);
    });
    const port = await tcpListen(server);
    const agent = new http.Agent();
    let pipeDir: string | undefined;
    const get = (options: http.ClientRequestArgs & Pick<net.TcpSocketConnectOpts, 'autoSelectFamily'>) => withTimeout(new Promise<string>((resolve, reject) => {
        const req = http.get(options, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => { body += chunk; });
            res.once('end', () => resolve(body));
            res.once('error', reject);
        });
        requests.push(req);
        req.on('error', reject);
    }), 4000, 'HTTP lifecycle operation');
    try {
        for (const [family, all, localAddress] of [[4, false, '127.0.0.1'], [0, false, undefined], [0, true, undefined]] as const) {
            let lookups = 0;
            strictEqual(await get({
                host: 'http-agent-options.test', port, path: `/tcp?family=${family}&all=${all}`,
                agent: all ? agent : undefined,
                family,
                localAddress,
                hints: ADDRCONFIG,
                autoSelectFamily: all,
                lookup(hostname, options, callback) {
                    lookups++;
                    strictEqual(hostname, 'http-agent-options.test');
                    strictEqual(options.family, family);
                    strictEqual(options.hints, ADDRCONFIG);
                    strictEqual(options.all, all ? true : undefined);
                    if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
                    else callback(null, '127.0.0.1', 4);
                },
            }), 'ok');
            strictEqual(lookups, 1);
        }
        strictEqual(peers[0], '127.0.0.1');
        const invalidLocalAddressError = await new Promise<Error & { code?: string }>((resolve, reject) => {
            const req = http.get({
                host: 'http-agent-options.test', port, path: '/invalid-local-address', agent,
                localAddress: '203.0.113.1',
                lookup(_hostname, _options, callback) {
                    queueMicrotask(() => callback(null, '127.0.0.1', 4));
                },
            }, (res) => {
                res.resume();
                reject(new Error('Agent ignored localAddress and connected successfully'));
            });
            requests.push(req);
            req.once('error', resolve);
        });
        strictEqual(invalidLocalAddressError.code, 'EADDRNOTAVAIL');
        await withTimeout(tcpClose(server), 4000, 'HTTP lifecycle operation');
        if (Deno.build.os !== 'windows') pipeDir = await Deno.makeTempDir({ prefix: 'cno-http-agent-' });
        const socketPath = pipeDir ? `${pipeDir}/agent.sock` : `\\\\.\\pipe\\cno-http-agent-${Deno.pid}-${Date.now()}`;
        await withTimeout(new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(socketPath, resolve);
        }), 4000, 'HTTP lifecycle operation');
        strictEqual(await get({
            socketPath, host: 'ignored.invalid', port: 1, path: '/pipe?ok=1', agent,
            lookup() { throw new Error('socketPath must bypass DNS'); },
        }), 'ok');
        deepStrictEqual(paths, [
            'GET /tcp?family=4&all=false HTTP/1.1', 'GET /tcp?family=0&all=false HTTP/1.1',
            'GET /tcp?family=0&all=true HTTP/1.1', 'GET /pipe?ok=1 HTTP/1.1',
        ]);
    } finally {
        for (const req of requests) if (!req.destroyed && !req.res?.complete) req.destroy();
        agent.destroy();
        for (const socket of accepted) socket.destroy();
        try {
            await withTimeout(tcpClose(server), 4000, 'HTTP lifecycle operation');
        } finally {
            if (pipeDir) Deno.removeSync(pipeDir, { recursive: true });
        }
    }
});

Deno.test({ name: 'http client: Agent skips cancelled queued requests when reusing or replacing sockets', timeout: 30000 }, async () => {
    for (const secure of [false, true]) {
        for (const closeConnection of [false, true]) {
            const paths: string[] = [];
            let finishHold!: () => void;
            await withPooledServer(secure, (req, res) => {
                paths.push(req.url ?? '');
                if (req.url === '/hold') {
                    if (closeConnection) res.setHeader('connection', 'close');
                    res.write('hold');
                    finishHold = () => res.end('done');
                } else res.end('next');
            }, async (get, agent) => {
                let started!: (socket: net.Socket) => void;
                const activeStarted = new Promise<net.Socket>(resolve => { started = resolve; });
                const active = new Promise<void>((resolve, reject) => {
                    const req = get('/hold', res => {
                        res.once('data', () => started(res.socket));
                        res.once('end', resolve);
                        res.once('error', reject);
                    });
                    req.once('error', reject);
                });
                const activeSocket = await withTimeout(activeStarted, 4000, 'HTTP lifecycle operation');
                const controller = new AbortController();
                let cancelledAssignments = 0;
                const cancelled = ['destroy', 'abort', 'signal'].map(cancellation => {
                    const req = get(`/cancel-${cancellation}`, res => res.resume(),
                        cancellation === 'signal' ? controller.signal : undefined);
                    req.on('error', () => {});
                    req.once('socket', () => { cancelledAssignments++; });
                    const closed = new Promise<void>(resolve => req.once('close', resolve));
                    return { req, closed, cancellation };
                });
                let reusedSocket: boolean | undefined;
                let nextSocket: net.Socket | undefined;
                const next = new Promise<string>((resolve, reject) => {
                    const req = get('/next', res => {
                        let body = '';
                        res.setEncoding('utf8');
                        res.on('data', chunk => { body += chunk; });
                        res.once('end', () => resolve(body));
                        res.once('error', reject);
                    });
                    req.once('socket', socket => { nextSocket = socket; reusedSocket = req.reusedSocket; });
                    req.once('error', reject);
                });
                void active.catch(() => {});
                void next.catch(() => {});
                strictEqual(Object.values(agent.requests).flat().length, 4);
                for (const { req, cancellation } of cancelled) {
                    if (cancellation === 'destroy') req.destroy();
                    else if (cancellation === 'abort') req.abort();
                    else controller.abort();
                }
                finishHold();
                const [, body] = await withTimeout(Promise.all([
                    active, next, ...cancelled.map(item => item.closed),
                ]), 4000, 'HTTP lifecycle operation');
                strictEqual(body, 'next');
                strictEqual(cancelledAssignments, 0);
                strictEqual(reusedSocket, !closeConnection);
                strictEqual(nextSocket === activeSocket, !closeConnection);
                deepStrictEqual(Object.values(agent.requests).flat(), []);
                deepStrictEqual(paths, ['/hold', '/next']);
            });
        }
    }
});

Deno.test({ name: 'http client: Agent.destroy preserves queued requests and remains reusable', timeout: 15000 }, async () => {
    const paths: string[] = [];
    const requests: http.ClientRequest[] = [];
    let started!: () => void;
    const activeStarted = new Promise<void>((resolve) => { started = resolve; });
    const server = http.createServer((req, res) => {
        paths.push(req.url ?? '');
        if (req.url === '/hold') started();
        else res.end(req.url);
    });
    const port = await tcpListen(server);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxTotalSockets: 1 });
    const name = agent.getName({ host: '127.0.0.1', port });
    const get = (path: string) => new Promise<string>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path, agent }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => { body += chunk; });
            res.once('end', () => resolve(body));
            res.once('error', reject);
        });
        requests.push(req);
        req.on('error', reject);
    });
    try {
        let activeError: string | undefined;
        const active = http.get({ host: '127.0.0.1', port, path: '/hold', agent });
        requests.push(active);
        active.on('error', (error: NodeJS.ErrnoException) => { activeError = error.code; });
        const activeClosed = new Promise<void>((resolve) => active.once('close', resolve));
        await withTimeout(activeStarted, 4000, 'HTTP lifecycle operation');
        const queued = get('/queued');
        void queued.catch(() => {});
        strictEqual(agent.requests[name]?.length, 1);
        agent.destroy();
        strictEqual(agent.requests[name]?.length, 1);
        const [, body] = await withTimeout(Promise.all([activeClosed, queued]), 4000, 'HTTP lifecycle operation');
        strictEqual(activeError, 'ECONNRESET');
        strictEqual(body, '/queued');
        strictEqual(await withTimeout(get('/reused'), 4000, 'HTTP lifecycle operation'), '/reused');
        deepStrictEqual(paths, ['/hold', '/queued', '/reused']);
    } finally {
        for (const request of requests) {
            if (!request.destroyed && !request.res?.complete) request.destroy();
        }
        agent.destroy();
        server.closeAllConnections();
        await withTimeout(tcpClose(server), 4000, 'HTTP lifecycle operation');
    }
});

Deno.test({ name: 'http client: Agent owns connecting sockets and rejects late factory results', timeout: 20000 }, async () => {
    const accepted = new Set<net.Socket>();
    let acceptedCount = 0;
    const server = net.createServer((socket) => {
        acceptedCount++;
        accepted.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => accepted.delete(socket));
    });
    const port = await tcpListen(server);
    try {
        for (const factory of ['return', 'connection-callback', 'socket-callback'] as const) {
            const agent = new http.Agent({ maxSockets: 1, maxTotalSockets: 1 });
            const owned = new Set<net.Socket>();
            let ready!: () => void;
            const factoryReady = new Promise<void>((resolve) => { ready = resolve; });
            let deliver!: (error: Error | null, socket: net.Socket) => void;
            let releaseLookup: (() => void) | undefined;
            const makeSocket = (delayLookup: boolean) => {
                const socket = new net.Socket();
                owned.add(socket);
                socket.on('error', () => {});
                socket.connect({
                    host: delayLookup ? 'agent-ownership.test' : '127.0.0.1',
                    port,
                    family: 4,
                    lookup(_host, _options, callback) {
                        releaseLookup = () => callback(null, '127.0.0.1', 4);
                        ready();
                    },
                });
                return socket;
            };
            if (factory === 'return') {
                agent.createConnection = (_options, callback) => {
                    const socket = makeSocket(true);
                    socket.once('connect', () => callback?.(null, socket));
                    return socket;
                };
            } else if (factory === 'connection-callback') {
                agent.createConnection = (_options, callback) => {
                    deliver = callback!;
                    ready();
                    return null;
                };
            } else {
                Reflect.set(agent, 'createSocket', (_request: http.ClientRequest, _options: http.ClientRequestArgs, callback: typeof deliver) => {
                    deliver = callback;
                    ready();
                });
            }
            const errors: string[] = [];
            const req = http.get({ host: '127.0.0.1', port, agent });
            req.on('error', (error: NodeJS.ErrnoException) => errors.push(error.code ?? 'unknown'));
            let assignments = 0;
            req.on('socket', () => { assignments++; });
            const closed = new Promise<void>((resolve) => req.once('close', resolve));
            try {
                await withTimeout(factoryReady, 4000, 'HTTP lifecycle operation');
                if (factory === 'return') {
                    strictEqual(agent.totalSocketCount, 1);
                    strictEqual(Object.values(agent.sockets).flat().length, 1);
                    agent.destroy();
                    releaseLookup?.();
                    await withTimeout(closed, 4000, 'HTTP lifecycle operation');
                    deepStrictEqual(errors, ['ECONNRESET']);
                    strictEqual(acceptedCount, 0);
                } else {
                    req.destroy();
                    await withTimeout(closed, 4000, 'HTTP lifecycle operation');
                    const socket = makeSocket(false);
                    const socketClosed = new Promise<void>((resolve) => socket.once('close', resolve));
                    deliver(null, socket);
                    await withTimeout(socketClosed, 4000, 'HTTP lifecycle operation');
                    strictEqual(assignments, 0);
                }
                strictEqual(agent.totalSocketCount, 0);
                strictEqual(Object.values(agent.sockets).flat().length, 0);
                for (const socket of owned) strictEqual(socket.destroyed, true);
            } finally {
                req.destroy();
                agent.destroy();
                releaseLookup?.();
                for (const socket of owned) socket.destroy();
            }
        }
    } finally {
        for (const socket of accepted) socket.destroy();
        await withTimeout(tcpClose(server), 4000, 'HTTP lifecycle operation');
    }
});

Deno.test({ name: 'http client: Agent registration preserves ownership during listener reentry', timeout: 15000 }, async () => {
    const paths: string[] = [];
    const requests: http.ClientRequest[] = [];
    let entered!: () => void;
    const bothStarted = new Promise<void>((resolve) => { entered = resolve; });
    const server = http.createServer((req) => {
        paths.push(req.url ?? '');
        if (paths.length === 2) entered();
    });
    const port = await tcpListen(server);
    const agent = new http.Agent({ maxSockets: 2, maxTotalSockets: 2 });
    const createConnection = agent.createConnection.bind(agent);
    let reentered = false;
    const start = (path: string) => {
        const req = http.request({ host: '127.0.0.1', port, path, agent });
        requests.push(req);
        req.on('error', () => {});
        req.end();
    };
    agent.createConnection = (options, callback) => {
        const socket = createConnection(options, callback);
        socket?.on('newListener', (event) => {
            if (event !== 'close' || reentered) return;
            reentered = true;
            start('/second');
        });
        return socket;
    };
    try {
        start('/first');
        await withTimeout(bothStarted, 4000, 'HTTP lifecycle operation');
        deepStrictEqual(paths.sort(), ['/first', '/second']);
        strictEqual(agent.totalSocketCount, 2);
        strictEqual(Object.values(agent.requests).flat().length, 0);
    } finally {
        for (const req of requests) req.destroy();
        agent.destroy();
        server.closeAllConnections();
        await withTimeout(tcpClose(server), 4000, 'HTTP lifecycle operation');
    }

    await withSilentPeer(async (tlsPort) => {
        const tlsAgent = new https.Agent();
        const createTlsConnection = tlsAgent.createConnection.bind(tlsAgent);
        let interrupted = false;
        tlsAgent.createConnection = (options, callback) => {
            const socket = createTlsConnection(options, callback);
            if (socket) socket.on('newListener', (event) => {
                if (event !== 'close' || interrupted) return;
                interrupted = true;
                socket.destroy();
            });
            return socket;
        };
        const events: string[] = [];
        const req = https.request({ host: '127.0.0.1', port: tlsPort, agent: tlsAgent, rejectUnauthorized: false });
        req.on('error', (error: NodeJS.ErrnoException) => events.push('error:' + error.code));
        const closed = new Promise<void>((resolve) => req.once('close', () => {
            events.push('close');
            resolve();
        }));
        try {
            req.end();
            await withTimeout(closed, 4000, 'HTTP lifecycle operation');
            strictEqual(interrupted, true);
            deepStrictEqual(events, ['error:ECONNRESET', 'close']);
            strictEqual(tlsAgent.totalSocketCount, 0);
            strictEqual(Object.values(tlsAgent.sockets).flat().length, 0);
        } finally {
            req.destroy();
            tlsAgent.destroy();
        }
    });
});

// Node exposes the IncomingMessage as `req.res` from the moment the response
// callback runs, and it stays set through 'end' and 'close'. cno left it
// permanently undefined, which is not merely a missing accessor: got's
// close-handler guard (got@15 core/index.js:1198 `Boolean(request.res)`) uses it
// to distinguish "socket closed after a response arrived" from "closed with no
// response", so every *successful* request raised a bogus
// `ReadError: The server aborted pending request` (ECONNRESET). Measured against
// node v24.18.0: set=true at all three points, for GET and for a POST with a body.
Deno.test({ name: 'http client: req.res holds the response through end and close', timeout: 15000 }, async () => {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString('utf8') }));
        });
    });
    const port = await tcpListen(server);

    try {
        for (const [label, method, body] of [['GET', 'GET', null], ['POST', 'POST', '{"a":1}']] as const) {
            const seen = await new Promise<{ inCallback: boolean; identical: boolean; atEnd: boolean; atClose: boolean; bytes: number }>((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port, path: '/', method }, (res) => {
                    const inCallback = Boolean(req.res);
                    const identical = req.res === res;
                    let bytes = 0;
                    let atEnd = false;
                    res.on('data', (c: Buffer) => { bytes += c.length; });
                    res.once('end', () => { atEnd = Boolean(req.res); });
                    req.once('close', () => resolve({ inCallback, identical, atEnd, atClose: Boolean(req.res), bytes }));
                });
                req.once('error', reject);
                if (body) req.end(body); else req.end();
            });

            ok(seen.inCallback, `${label}: req.res must be set inside the response callback`);
            ok(seen.identical, `${label}: req.res must be the same object as the callback argument`);
            ok(seen.atEnd, `${label}: req.res must still be set at 'end'`);
            ok(seen.atClose, `${label}: req.res must still be set at 'close' -- got's guard reads it here`);
            ok(seen.bytes > 0, `${label}: body must not be empty`);
        }
    } finally {
        await tcpClose(server);
    }
});

Deno.test({ name: 'http client: request close does not wait for an unread response body', timeout: 15000 }, async () => {
    const server = http.createServer((_req, res) => res.end('unread response'));
    const port = await tcpListen(server);
    try {
        const result = await new Promise<{ complete: boolean; readableEnded: boolean; readableLength: number }>((resolve, reject) => {
            const req = http.get({ host: '127.0.0.1', port });
            req.once('error', reject);
            req.once('close', () => resolve({
                complete: req.res?.complete === true,
                readableEnded: req.res?.readableEnded === true,
                readableLength: req.res?.readableLength ?? 0,
            }));
        });
        strictEqual(result.complete, true);
        strictEqual(result.readableEnded, false);
        ok(result.readableLength > 0);
    } finally {
        await tcpClose(server);
    }
});
