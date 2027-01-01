import { strictEqual, ok } from 'node:assert';
import { once } from 'node:events';
import * as http from 'node:http';
import type { OutgoingHttpHeaders, ServerResponse } from 'node:http';
import * as net from 'node:net';
import { emitNodeServerUpgrade } from '../../cno/src/node/_internal/server-upgrade';
import { listen, close, withServer } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout';

function sendRawHttpRequest(port: number, lines: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
            sock.end(lines.join('\r\n'));
        });
        let body = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => { body += chunk; });
        sock.once('error', reject);
        sock.once('close', () => resolve(body));
    });
}

function sendRawHttpSegments(port: number, segments: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', async () => {
            try {
                for (const segment of segments) {
                    await new Promise<void>((written, failed) => {
                        sock.write(segment, (error?: Error | null) => error ? failed(error) : written());
                    });
                    await new Promise((next) => setTimeout(next, 10));
                }
            } catch (error) {
                sock.destroy();
                reject(error);
            }
        });
        let body = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => { body += chunk; });
        sock.once('error', reject);
        sock.once('close', () => resolve(body));
    });
}

Deno.test({ name: 'http: incoming headers preserve casing, order, distinct values and version', timeout: 10000 }, async () => {
    const server = http.createServer((req, res) => {
        ok(req.httpVersion === '1.0' || req.httpVersion === '1.1');
        strictEqual(req.httpVersionMajor, 1);
        ok(req.httpVersionMinor === 0 || req.httpVersionMinor === 1);
        ok(Array.isArray(req.rawHeaders));
        const customIdx = req.rawHeaders.indexOf('X-Custom-Header');
        const secondIdx = req.rawHeaders.indexOf('x-second-header');
        ok(customIdx !== -1 && customIdx % 2 === 0, 'X-Custom-Header must appear as a key in rawHeaders');
        ok(secondIdx !== -1 && secondIdx % 2 === 0, 'x-second-header must appear as a key in rawHeaders');
        ok(customIdx < secondIdx, 'rawHeaders must preserve original header order');
        strictEqual(req.rawHeaders[customIdx + 1], 'value');
        strictEqual(req.rawHeaders[secondIdx + 1], 'two');
        const distinct = req.headersDistinct;
        ok(distinct, 'headersDistinct must exist');
        const multi = distinct['x-multi'];
        ok(Array.isArray(multi), `x-multi must be an array, got ${JSON.stringify(multi)}`);
        strictEqual(multi.length, 2);
        strictEqual(multi[0], 'one');
        strictEqual(multi[1], 'two');
        strictEqual(req.headers['x-multi'], 'one, two');
        strictEqual(req.headers.cookie, 'first; second');
        strictEqual(req.headers['content-type'], 'text/plain');
        strictEqual(req.headersDistinct['content-type']?.length, 2);
        res.end('ok');
    });
    await withServer(server, async (port) => {
        await sendRawHttpRequest(port, [
            'GET / HTTP/1.1',
            'Host: 127.0.0.1',
            'X-Custom-Header: value',
            'x-second-header: two',
            'X-Multi: one',
            'X-Multi: two',
            'Cookie: first',
            'cookie: second',
            'Content-Type: text/plain',
            'Content-Type: text/html',
            'Connection: close',
            '',
            '',
        ]);
    });
});

Deno.test({ name: 'http: incoming chunked request trailers arrive after body completion', timeout: 10000 }, async () => {
    const server = http.createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => { body += chunk; });
        request.once('end', () => {
            strictEqual(body, 'body');
            strictEqual(request.headers['x-request-trailer'], undefined);
            strictEqual(request.trailers['x-request-trailer'], 'tail, other');
            strictEqual(request.trailersDistinct['x-request-trailer']?.join('|'), 'tail|other');
            const trailerIndex = request.rawTrailers.indexOf('X-Request-Trailer');
            ok(trailerIndex >= 0 && trailerIndex % 2 === 0, 'rawTrailers must preserve trailer casing');
            strictEqual(request.rawTrailers[trailerIndex + 1], 'tail');
            response.end('ok');
        });
    });
    await withServer(server, async port => {
        for (const streamed of [false, true]) {
            await new Promise<void>((resolve, reject) => {
                const request = http.request({
                    host: '127.0.0.1', port, path: '/trailers', method: 'POST', agent: false,
                    headers: { Trailer: 'X-Request-Trailer' },
                }, response => {
                    response.once('error', reject);
                    response.once('end', () => {
                        strictEqual(response.statusCode, 200);
                        resolve();
                    });
                    response.resume();
                });
                request.once('error', reject);
                if (streamed) {
                    request.write('bo');
                    request.write('');
                }
                request.addTrailers([['X-Request-Trailer', 'tail'], ['X-Request-Trailer', 'other']]);
                request.end(streamed ? 'dy' : 'body');
            });
        }
    });
});

Deno.test({ name: 'http: maxHeaderSize head counter resets across pipelined requests', timeout: 10000 }, async () => {
    const head = 'GET / HTTP/1.1\r\nHost:a\r\n\r\n';
    let handled = 0;
    const server = http.createServer({ maxHeaderSize: Buffer.byteLength(head) }, (_request, response) => {
        response.end(String(++handled));
    });
    let raw = '';
    await withServer(server, async port => { raw = await sendRawHttpRequest(port, [head + head]); });
    strictEqual(handled, 2);
    strictEqual((raw.match(/HTTP\/1\.1 200/g) ?? []).length, 2);
});

Deno.test({ name: 'http: maxHeaderSize rejects an oversized incomplete head', timeout: 10000 }, async () => {
    let handled = false;
    const server = http.createServer({ maxHeaderSize: 16 }, () => { handled = true; });
    let response = '';
    await withServer(server, async port => { response = await sendRawHttpRequest(port, ['GET / HTTP/1.1\r\nX:']); });
    ok(response.startsWith('HTTP/1.1 431'), response);
    strictEqual(handled, false);
});

Deno.test({ name: 'http: split extension methods count exact request-head bytes', timeout: 10000 }, async () => {
    const lines = ['M-SEARCH / HTTP/1.1', 'Host:a', 'Connection: close', '', ''];
    const wireBytes = Buffer.byteLength(lines.join('\r\n'));
    const request = async (maxHeaderSize: number) => {
        let method = '';
        let handled = false;
        const server = http.createServer({ maxHeaderSize }, (incoming, response) => {
            method = incoming.method ?? '';
            handled = true;
            response.end('ok');
        });
        let raw = '';
        await withServer(server, async port => {
            raw = await sendRawHttpSegments(port, ['M-', 'SEAR', lines.join('\r\n').slice(6)]);
        });
        return { raw, method, handled };
    };

    const allowed = await request(wireBytes);
    ok(allowed.raw.startsWith('HTTP/1.1 200'), allowed.raw);
    strictEqual(allowed.raw.endsWith('ok'), true);
    strictEqual(allowed.method, 'M-SEARCH');
    strictEqual(allowed.handled, true);

    const rejected = await request(wireBytes - 1);
    ok(rejected.raw.startsWith('HTTP/1.1 431'), rejected.raw);
    strictEqual(rejected.handled, false);
});

Deno.test({ name: 'http: server accumulates header field and value across TCP chunks', timeout: 10000 }, async () => {
    const server = http.createServer((req, res) => {
        strictEqual(req.headers['x-fragmented-header'], 'alpha-beta');
        const index = req.rawHeaders.indexOf('X-Fragmented-Header');
        ok(index >= 0);
        strictEqual(req.rawHeaders[index + 1], 'alpha-beta');
        res.end('ok');
    });
    await withServer(server, async (port) => {
        await sendRawHttpSegments(port, [
            'GET /split HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Frag',
            'mented-He',
            'ader: alpha-',
            'beta\r\nConnection: clo',
            'se\r\n\r\n',
        ]);
    });
});

Deno.test({ name: 'http: maxHeadersCount zero disables the request header limit', timeout: 10000 }, async () => {
    let headerCount = 0;
    const server = http.createServer((request, response) => {
        headerCount = request.rawHeaders.length / 2;
        response.end('ok');
    });
    server.maxHeadersCount = 0;
    await withServer(server, async port => {
        const headers = Array.from({ length: 2001 }, () => 'X:a');
        const response = await sendRawHttpRequest(port, [
            'GET / HTTP/1.1',
            'Host: local',
            ...headers,
            'Connection: close',
            '',
            '',
        ]);
        ok(response.startsWith('HTTP/1.1 200'), response.slice(0, 120));
        ok(response.endsWith('ok'), response.slice(-120));
        strictEqual(headerCount, 2003);
    });
});

Deno.test({ name: 'http: headersTimeout returns 408 for an incomplete request head', timeout: 10000 }, async () => {
    let dispatched = false;
    const server = http.createServer({ headersTimeout: 150, requestTimeout: 1500 }, () => {
        dispatched = true;
    });
    await withServer(server, async (port) => {
        const socket = net.connect(port, '127.0.0.1');
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(once(socket, 'connect'), 3000, 'connect');
            const closed = once(socket, 'close');
            const started = Date.now();
            socket.write('G');
            await withTimeout(closed, 1000, 'incomplete request head close');
            ok(Date.now() - started < 1000, 'headersTimeout must beat the longer requestTimeout');
            strictEqual(dispatched, false);
            ok(response.startsWith('HTTP/1.1 408 Request Timeout'), response);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'http: headersTimeout clears after complete headers', timeout: 10000 }, async () => {
    const server = http.createServer({ headersTimeout: 150, requestTimeout: 1500 }, (req, res) => {
        req.resume();
        req.once('end', () => res.end('BODY'));
    });
    await withServer(server, async (port) => {
        const socket = net.connect(port, '127.0.0.1');
        let response = '';
        const received = new Promise<string>((resolve, reject) => {
            socket.setEncoding('utf8');
            socket.on('data', (chunk) => {
                response += chunk;
                if (response.includes('BODY')) resolve(response);
            });
            socket.once('error', reject);
        });
        try {
            await withTimeout(once(socket, 'connect'), 3000, 'connect');
            socket.write('POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nConnection: close\r\n\r\n');
            await new Promise<void>(resolve => setTimeout(resolve, 250));
            socket.write('data');
            const rawResponse = await withTimeout(received, 3000, 'response after delayed body');
            ok(rawResponse.startsWith('HTTP/1.1 200'), rawResponse);
            ok(rawResponse.endsWith('BODY'), rawResponse);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'http: headersTimeout mutation applies to new connections after listen', timeout: 10000 }, async () => {
    const server = http.createServer({ headersTimeout: 1500 }, () => {});
    await withServer(server, async port => {
        server.headersTimeout = 120;
        const socket = net.connect(port, '127.0.0.1');
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(once(socket, 'connect'), 3000, 'connect');
            const closed = once(socket, 'close');
            socket.write('G');
            await withTimeout(closed, 1000, 'mutated headersTimeout');
            ok(response.startsWith('HTTP/1.1 408 Request Timeout'), response);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'http: requestTimeout mutation applies to new connections after listen', timeout: 10000 }, async () => {
    let dispatched = false;
    const server = http.createServer({ headersTimeout: 1500, requestTimeout: 1500 }, (request) => {
        dispatched = true;
        request.resume();
    });
    await withServer(server, async port => {
        server.requestTimeout = 120;
        const socket = net.connect(port, '127.0.0.1');
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(once(socket, 'connect'), 3000, 'connect');
            const closed = once(socket, 'close');
            const started = Date.now();
            socket.write('POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhe');
            await withTimeout(closed, 1000, 'mutated requestTimeout');
            ok(Date.now() - started < 1000, 'requestTimeout must expire the incomplete body');
            strictEqual(dispatched, true);
            ok(response.startsWith('HTTP/1.1 408 Request Timeout'), response);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'http: maxConnections updates live and reports dropped sockets', timeout: 10000 }, async () => {
    const server = http.createServer();
    let dropped = 0;
    server.on('drop', () => { dropped++; });
    await withServer(server, async port => {
        const host = '127.0.0.1';
        const first = new net.Socket();
        const second = new net.Socket();
        try {
            const accepted = once(server, 'connection');
            first.connect(port, host);
            await withTimeout(Promise.all([accepted, once(first, 'connect')]), 3000, 'first connection');
            server.maxConnections = 1;
            const drop = once(server, 'drop');
            const peerPort = once(second, 'connect').then(() => second.localPort);
            const closed = once(second, 'close');
            second.connect(port, host);
            const [[info], remotePort] = await withTimeout(Promise.all([drop, peerPort, closed]), 3000, 'dropped connection');
            strictEqual(info.localAddress, host);
            strictEqual(info.localFamily, 'IPv4');
            strictEqual(info.localPort, port);
            strictEqual(info.remoteAddress, host);
            strictEqual(info.remoteFamily, 'IPv4');
            strictEqual(info.remotePort, remotePort);
            strictEqual(server.connections, 1);
            strictEqual(dropped, 1);
        } finally {
            first.destroy();
            second.destroy();
        }
    });
});

Deno.test({ name: 'http: requestTimeout zero disables first request timeout', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.end('ok');
    });
    server.requestTimeout = 0;
    server.setTimeout(0);
    await withServer(server, async (port) => {
        const body = await new Promise<string>((resolve, reject) => {
            let out = '';
            const req = http.request(`http://127.0.0.1:${port}/`, (res) => {
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => { out += chunk; });
                res.on('end', () => resolve(out));
            });
            req.once('error', reject);
            req.end();
        });
        strictEqual(body, 'ok');
    });
});

Deno.test({ name: 'http: keep-alive response adapters remove socket close listeners', timeout: 10000 }, async () => {
    const counts: number[] = [];
    const server = http.createServer((req, res) => {
        counts.push(res.socket?.listenerCount('close') ?? 0);
        res.end('ok');
    });
    await withServer(server, async (port) => {
        for (let i = 0; i < 24; i++) {
            await new Promise<void>((resolve, reject) => {
                const request = http.get(`http://127.0.0.1:${port}/`, response => {
                    response.resume();
                    response.once('end', resolve);
                });
                request.once('error', reject);
            });
        }
        ok(Math.max(...counts) - Math.min(...counts) <= 1,
            `socket close listener count grew across keep-alive requests: ${counts.join(',')}`);
    });
});

Deno.test({ name: 'http: server emits upgrade event on Connection: Upgrade', timeout: 10000 }, async () => {
    const server = http.createServer();
    let upgradedSocket: net.Socket | undefined;
    let closing: Promise<void> | undefined;
    let closed = false;
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');
        const client = net.connect(addr.port, '127.0.0.1');
        try {
            await once(client, 'connect');
            const upgraded = once(server, 'upgrade');
            client.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
            const [request, socket, head] = await withTimeout(upgraded, 3000, 'server upgrade');
            upgradedSocket = socket;
            strictEqual(request.url, '/');
            ok(head instanceof Uint8Array);
            socket.pipe(socket);
            ok(upgradedSocket);
            strictEqual(upgradedSocket.destroyed, false, 'ordinary H1 completion must not close an upgraded socket');
            server.closeAllConnections();
            server.closeIdleConnections();
            strictEqual(upgradedSocket.destroyed, false, 'HTTP connection cleanup must exclude upgraded sockets');
            closing = new Promise<void>((resolve, reject) => {
                server.close((err?: Error) => {
                    if (err) { reject(err); return; }
                    closed = true;
                    resolve();
                });
            });
            strictEqual(server.listening, false);
            strictEqual(upgradedSocket.destroyed, false, 'server.close must preserve an upgraded socket');
            const echoed = once(client, 'data');
            client.write('after-close');
            strictEqual(String((await echoed)[0]), 'after-close', 'upgraded socket must remain usable after server.close');
            strictEqual(closed, false, 'server.close callback must wait for the upgraded socket');
        } finally {
            client.destroy();
        }
    } finally {
        upgradedSocket?.destroy();
        if (server.listening) await close(server);
        await closing;
    }
});

Deno.test({ name: 'http internal: upgrade without listener remains unhandled', timeout: 10000 }, () => {
    let upgradeCalled = false;
    const emitter = {
        listenerCount: () => 0,
        emit: () => false,
    };
    const response = {
        upgrade: () => {
            upgradeCalled = true;
            throw new Error('upgrade must not be called');
        },
    };
    const incoming = {
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
    };

    const result = emitNodeServerUpgrade(emitter as never, response as never, incoming as never);
    strictEqual(result.handled, false);
    strictEqual(result.upgraded, false);
    strictEqual(upgradeCalled, false);
});

Deno.test({ name: 'http internal: upgrade failure emits error', timeout: 10000 }, () => {
    const failure = new Error('upgrade failed');
    let emittedError: unknown;
    const emitter = {
        listenerCount: (event: string | symbol) => event === 'upgrade' ? 1 : 0,
        emit: (event: string | symbol, value: unknown) => {
            if (event === 'error') emittedError = value;
            return true;
        },
    };
    const response = {
        upgrade: () => { throw failure; },
    };
    const incoming = {
        headers: { connection: 'keep-alive, Upgrade', upgrade: 'websocket' },
    };

    const result = emitNodeServerUpgrade(emitter as never, response as never, incoming as never);
    strictEqual(result.handled, true);
    strictEqual(result.upgraded, false);
    strictEqual(emittedError, failure);
});

Deno.test({ name: 'http: server emits connect event on CONNECT request', timeout: 10000 }, async () => {
    const server = http.createServer();
    let connected = false;
    server.on('connect', (req, socket, head) => {
        connected = true;
        strictEqual(req.method, 'CONNECT');
        strictEqual(req.url, '127.0.0.1:443');
        ok(socket);
        ok(head instanceof Uint8Array);
        socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
    await withServer(server, async (port) => {
        const response = await sendRawHttpRequest(port, [
            'CONNECT 127.0.0.1:443 HTTP/1.1',
            'Host: 127.0.0.1:443',
            '',
            '',
        ]);
        ok(response.includes('200 Connection Established'));
        ok(connected, 'server must emit connect event');
    });
});

Deno.test({ name: 'http: POST preserves method, URL and bytes with an incoming decoder', timeout: 10000 }, async () => {
    const payload = Buffer.from([0x80, 0x81, 0xe2, 0x82, 0xac, 0xff]);
    const server = http.createServer((req, res) => {
        strictEqual(req.method, 'POST');
        strictEqual(req.url, '/path?q=1');
        let body = '';
        req.setEncoding('latin1');
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            ok(req.complete, 'req.complete must be true after body ends');
            strictEqual(body, payload.toString('latin1'));
            res.end('ok');
        });
    });
    await withServer(server, async (port) => {
        const request = http.request(`http://127.0.0.1:${port}/path?q=1`, { method: 'POST' });
        const received = once(request, 'response');
        request.end(payload);
        const [response] = await received;
        response.resume();
        await once(response, 'end');
    });
});

Deno.test({ name: 'http: server emits clientError on malformed request', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await withServer(server, async (port) => {
        const client = net.connect(port, '127.0.0.1');
        try {
            await once(client, 'connect');
            const failure = once(server, 'clientError');
            client.on('error', () => {});
            client.write('THIS IS NOT HTTP\r\n\r\n');
            const [error] = await withTimeout(failure, 3000, 'malformed HTTP');
            ok(error instanceof Error);
            ok(error.message.startsWith('Parse error:'));
        } finally {
            client.destroy();
        }
    });
});

Deno.test({ name: 'http upstream: ServerResponse can send wrapped Web Response bodies', timeout: 10000 }, async () => {
    const GlobalResponse = globalThis.Response;
    const responseCache = Symbol('responseCache');
    const getResponseCache = Symbol('getResponseCache');

    const buildOutgoingHttpHeaders = (headers: Headers | HeadersInit | null | undefined): OutgoingHttpHeaders => {
        const out: OutgoingHttpHeaders = {};
        const source = headers instanceof Headers ? headers : new Headers(headers ?? undefined);
        const cookies: string[] = [];
        for (const [key, value] of source) {
            if (key === 'set-cookie') cookies.push(value);
            else out[key] = value;
        }
        if (cookies.length) out['set-cookie'] = cookies;
        out['content-type'] ??= 'text/plain; charset=UTF-8';
        return out;
    };

    class WrappedResponse {
        #body?: BodyInit | null;
        #init?: ResponseInit;

        constructor(body?: BodyInit | null, init?: ResponseInit) {
            this.#body = body;
            this.#init = init instanceof WrappedResponse
                ? (init as WrappedResponse).#init
                : init;
        }

        [getResponseCache](): Response {
            const self = this as WrappedResponse & Record<PropertyKey, unknown>;
            let cached = self[responseCache] as Response | undefined;
            if (!cached) {
                cached = new GlobalResponse(this.#body, this.#init);
                self[responseCache] = cached;
            }
            return cached;
        }
    }

    for (const key of ['body', 'bodyUsed', 'headers', 'ok', 'redirected', 'status', 'statusText', 'type', 'url'] as const) {
        Object.defineProperty(WrappedResponse.prototype, key, {
            get(this: WrappedResponse) {
                return this[getResponseCache]()[key];
            },
        });
    }
    for (const key of ['arrayBuffer', 'blob', 'clone', 'formData', 'json', 'text'] as const) {
        Object.defineProperty(WrappedResponse.prototype, key, {
            value(this: WrappedResponse) {
                const fn = this[getResponseCache]()[key] as () => unknown;
                return fn.call(this[getResponseCache]());
            },
        });
    }
    Object.setPrototypeOf(WrappedResponse, GlobalResponse);
    Object.setPrototypeOf(WrappedResponse.prototype, GlobalResponse.prototype);

    const previousResponse = globalThis.Response;
    Object.defineProperty(globalThis, 'Response', { value: WrappedResponse, configurable: true });
    const server = http.createServer(async (_req, res: ServerResponse) => {
        const response = new Response('Hello, world!');
        const headers = buildOutgoingHttpHeaders(response.headers);
        const body = await response.arrayBuffer();
        headers['content-length'] = body.byteLength;
        res.writeHead(response.status, headers);
        res.end(new Uint8Array(body));
    });
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');
        const response = await fetch(`http://127.0.0.1:${addr.port}`);
        strictEqual(response.status, 200);
        // No space after the semicolon: verified on real Node v24.18,
        // `new Response('x').headers.get('content-type')` === 'text/plain;charset=UTF-8'.
        strictEqual(response.headers.get('content-type'), 'text/plain;charset=UTF-8');
        strictEqual(await response.text(), 'Hello, world!');
    } finally {
        Object.defineProperty(globalThis, 'Response', { value: previousResponse, configurable: true });
        await close(server);
    }
});
