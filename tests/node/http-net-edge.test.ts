import { strictEqual, ok, throws } from 'node:assert';
import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import { promiseHooks } from 'node:v8';
import { rawExchange, text } from '../_helpers/http-response.ts';
import { close as tcpClose, listen, withServer as withTcpServer } from '../_helpers/network.ts';

// --- helpers ---------------------------------------------------------------

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close((err?: Error) => err ? reject(err) : resolve());
    });
}

function serverPort(server: net.Server): number {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return address.port;
}

async function withHttpServer(server: http.Server, run: (port: number) => Promise<void>): Promise<void> {
    await listen(server);
    try {
        await run(serverPort(server));
    } finally {
        await close(server);
    }
}

function httpGet(url: string): Promise<{ status: number; body: string; headers: Record<string, string> }> {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (body += c));
            res.on('end', () => {
                const headers: Record<string, string> = {};
                for (const [k, v] of Object.entries(res.headers)) {
                    if (typeof v === 'string') headers[k] = v;
                }
                resolve({ status: res.statusCode ?? 0, body, headers });
            });
        }).once('error', reject);
    });
}

function requestTunnel(
    req: http.ClientRequest,
    event: 'upgrade' | 'connect',
    inspect: { header?: string; information?: boolean },
): Promise<{ status: number; header: http.IncomingHttpHeaders[string]; head: string; echo: string; infoCount: number }> {
    return new Promise((resolve, reject) => {
        let connected = false;
        let status = 0;
        let header: http.IncomingHttpHeaders[string];
        let headText = '';
        let echo = '';
        let infoCount = 0;
        const timeoutId = setTimeout(() => {
            reject(new Error(connected
                ? `${event === 'upgrade' ? 'upgraded' : 'connected'} socket timed out`
                : `${event} response timed out`));
        }, 3000);
        if (inspect.information) req.on('information', () => {
            infoCount++;
        });
        req.on('response', () => {
            clearTimeout(timeoutId);
            reject(new Error(`${event === 'upgrade' ? '101 upgrade' : 'CONNECT response'} must not emit response`));
        });
        req.on(event, (res: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            connected = true;
            status = res.statusCode ?? 0;
            if (inspect.header) header = res.headers[inspect.header];
            ok(Buffer.isBuffer(head), `${event} head must be a Buffer`);
            headText = Buffer.from(head).toString();
            socket.on('data', (chunk: Uint8Array) => {
                echo += Buffer.from(chunk).toString();
            });
            socket.on('close', () => {
                clearTimeout(timeoutId);
                resolve({ status, header, head: headText, echo, infoCount });
            });
            socket.on('error', reject);
            socket.write('ping');
        });
        req.on('error', (err) => {
            clearTimeout(timeoutId);
            reject(err);
        });
        req.end();
    });
}

// --- http: writeHead rejects further header mutation once sent --------------

Deno.test({ name: 'http: writeHead rejects further header mutation and status changes', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'x-first': '1' });
        throws(() => res.setHeader('x-second', '2'), /header/i);
        throws(() => res.writeHead(500));
        res.end('still-200');
    });
    await withHttpServer(server, async (port) => {
        const response = await httpGet(`http://127.0.0.1:${port}/`);
        strictEqual(response.status, 200);
        strictEqual(response.body, 'still-200');
    });
});

// --- http: writeHead with array-of-pairs headers ----------------------------

Deno.test({ name: 'http: writeHead accepts flat [k, v, k, v] header array', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, ['x-a', '1', 'x-b', '2']);
        res.end('ok');
    });
    await withHttpServer(server, async (port) => {
        const r = await httpGet(`http://127.0.0.1:${port}/`);
        strictEqual(r.body, 'ok');
        strictEqual(r.headers['x-a'], '1');
        strictEqual(r.headers['x-b'], '2');
    });
});

Deno.test({ name: 'http upstream: Agent keepAlive reuses sockets and tracks free pool', timeout: 10000 }, async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    const server = http.createServer((_req, res) => {
        res.end('ok');
    });
    await listen(server);
    try {
        const port = serverPort(server);
        const name = `127.0.0.1:${port}:`;
        const makeRequest = (path: string) => new Promise<boolean>((resolve, reject) => {
            const req = http.get({
                host: '127.0.0.1',
                port,
                path,
                agent,
            }, (res) => {
                strictEqual(req.shouldKeepAlive, true);
                strictEqual(req.getHeader('connection'), undefined);
                const reusedSocket = req.reusedSocket;
                res.resume();
                res.on('end', () => resolve(reusedSocket));
            });
            req.on('error', reject);
        });
        const waitForFreeSocket = () => new Promise((resolve) => setTimeout(resolve, 10));

        strictEqual(await makeRequest('/first'), false);
        await waitForFreeSocket();
        strictEqual(agent.freeSockets[name]?.length, 1);

        strictEqual(await makeRequest('/second'), true);
        await waitForFreeSocket();
        strictEqual(agent.freeSockets[name]?.length, 1);

        strictEqual(await makeRequest('/third'), true);
    } finally {
        agent.destroy();
        await close(server);
    }
});

Deno.test({ name: 'http upstream: URL requests reuse the Agent socket', timeout: 10000 }, async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const sockets = new Set<unknown>();
    const reused: boolean[] = [];
    const server = http.createServer((req, res) => {
        sockets.add(req.socket);
        res.end('ok');
    });
    await listen(server);
    try {
        const port = serverPort(server);
        const url = `http://127.0.0.1:${port}/`;
        for (let i = 0; i < 3; i++) {
            await new Promise<void>((resolve, reject) => {
                const req = http.get(url, { agent }, res => {
                    reused.push(req.reusedSocket);
                    res.resume();
                    res.once('end', resolve);
                });
                req.once('error', reject);
            });
        }
        strictEqual(reused.join(','), 'false,true,true');
        strictEqual(sockets.size, 1);
    } finally {
        agent.destroy();
        await close(server);
    }
});

Deno.test({ name: 'http upstream: Agent keepAlive stale idle sockets do not fail next request', timeout: 10000 }, async () => {
    let requestCount = 0;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const server = net.createServer((socket) => {
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const resetIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => socket.destroy(), 50);
        };

        socket.on('data', () => {
            requestCount++;
            const body = `request ${requestCount}`;
            socket.write([
                'HTTP/1.1 200 OK',
                `Content-Length: ${body.length}`,
                'Connection: keep-alive',
                '',
                body,
            ].join('\r\n'));
            resetIdle();
        });
        socket.on('close', () => {
            if (idleTimer) clearTimeout(idleTimer);
        });
    });

    await listen(server);
    try {
        const port = serverPort(server);
        const makeRequest = (path: string) => new Promise<string>((resolve, reject) => {
            const req = http.get({
                host: '127.0.0.1',
                port,
                path,
                agent,
            }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    body += chunk;
                });
                res.on('end', () => resolve(body));
            });
            req.on('error', reject);
        });

        strictEqual(await makeRequest('/first'), 'request 1');
        await new Promise((resolve) => setTimeout(resolve, 150));
        strictEqual(await makeRequest('/second'), 'request 2');
        strictEqual(await makeRequest('/third'), 'request 3');
    } finally {
        agent.destroy();
        await tcpClose(server);
    }
});

// --- http: response.write after end throws ---------------------------------

Deno.test({ name: 'http: write after end invokes callback with error', timeout: 10000 }, async () => {
    const server = http.createServer(async (_req, res) => {
        const sawError = new Promise<void>((resolve, reject) => {
            res.once('error', (err: any) => {
                try {
                    strictEqual(err?.code, 'ERR_STREAM_WRITE_AFTER_END');
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        });
        res.end('done');
        const ok2 = res.write('more', (err?: Error | null) => {
            ok(err, 'write-after-end callback must receive an error');
            strictEqual((err as any)?.code, 'ERR_STREAM_WRITE_AFTER_END');
        });
        strictEqual(ok2, false, 'write after end returns false');
        await sawError;
    });
    await withHttpServer(server, async (port) => {
        const r = await httpGet(`http://127.0.0.1:${port}/`);
        strictEqual(r.body, 'done');
    });
});

// --- http: socket identity + address fields --------------------------------

Deno.test({ name: 'http: req.socket === res.socket and carries address info', timeout: 10000 }, async () => {
    const server = http.createServer((req, res) => {
        strictEqual(req.socket, res.socket);
        const s = req.socket!;
        ok(typeof s.remoteAddress === 'string' && s.remoteAddress.length > 0);
        ok(typeof s.remotePort === 'number' && s.remotePort > 0);
        ok(typeof s.localAddress === 'string' && s.localAddress.length > 0);
        ok(typeof s.localPort === 'number' && s.localPort > 0);
        res.end('ok');
    });
    await withHttpServer(server, async (port) => {
        strictEqual((await httpGet(`http://127.0.0.1:${port}/`)).body, 'ok');
    });
});

// --- http: chunked transfer for multiple writes -----------------------------

Deno.test({ name: 'http: multiple res.write yields chunked body', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.write('hello');
        res.write(' ');
        res.write('world');
        res.end();
    });
    await withHttpServer(server, async (port) => {
        const r = await httpGet(`http://127.0.0.1:${port}/`);
        strictEqual(r.body, 'hello world');
    });
});

Deno.test({ name: 'http: addTrailers replaces the block and preserves ordered duplicates', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => {
        res.setHeader('Trailer', 'X-Trailer, X-Empty');
        res.setHeader('Content-Length', '4');
        throws(() => res.end('body'), { code: 'ERR_HTTP_TRAILER_INVALID' });
        strictEqual(res.writableEnded, false);
        res.removeHeader('Content-Length');
        throws(() => res.addTrailers({ 'X-Bad': ['ok', 'bad\nvalue'] }), { code: 'ERR_INVALID_CHAR' });
        res.addTrailers({ 'X-Old': 'discarded' });
        const entries: [string, string][] = [['X-Trailer', 'a'], ['X-Empty', ''], ['x-trailer', 'b']];
        res.addTrailers(entries);
        entries[0][1] = 'mutated';
        res.end('body');
    });
    await withHttpServer(server, async (port) => {
        const wire = text(await rawExchange(port, 'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
        ok(/(?:^|\r\n)transfer-encoding: chunked\r\n/i.test(wire));
        ok(wire.endsWith('4\r\nbody\r\n0\r\nX-Trailer: a\r\nX-Empty: \r\nx-trailer: b\r\n\r\n'), wire);
    });
});

Deno.test({ name: 'http: client parser preserves split response header fields and values', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write('HTTP/1.1 200 OK\r\nX-Cus');
            setTimeout(() => {
                socket.write('tom-Header: value-');
                setTimeout(() => {
                    socket.end('one\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
                }, 10);
            }, 10);
        });
    });
    await withTcpServer(server, async (port) => {
        const result = await new Promise<{ body: string; header: unknown; rawHeaders: string[] }>((resolve, reject) => {
            http.get(`http://127.0.0.1:${port}/`, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    body += chunk;
                });
                res.on('end', () => {
                    resolve({
                        body,
                        header: res.headers['x-custom-header'],
                        rawHeaders: res.rawHeaders,
                    });
                });
            }).once('error', reject);
        });

        strictEqual(result.body, 'ok');
        strictEqual(result.header, 'value-one');
        const headerIndex = result.rawHeaders.indexOf('X-Custom-Header');
        ok(headerIndex !== -1 && headerIndex % 2 === 0, 'rawHeaders must keep original split response header name');
        strictEqual(result.rawHeaders[headerIndex + 1], 'value-one');
    });
});

Deno.test({ name: 'http: client accepts close-delimited response body', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nclose-body', () => socket.destroy());
        });
    });
    await withTcpServer(server, async (port) => {
        const result = await httpGet(`http://127.0.0.1:${port}/`);
        strictEqual(result.status, 200);
        strictEqual(result.body, 'close-body');
    });
});

Deno.test({ name: 'http: client marks response complete before end event', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', (data) => {
            const request = data.toString();
            const isHead = request.startsWith('HEAD ');
            const isNoContent = request.includes(' /empty ');
            if (isNoContent) {
                socket.end('HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            } else if (isHead) {
                socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n');
            } else {
                socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
            }
        });
    });
    await withTcpServer(server, async (port) => {
        const check = (method: string, path = '/'): Promise<boolean> => new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port,
                method,
                path,
            }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.complete));
                res.on('error', reject);
            });
            req.on('error', reject);
            req.end();
        });

        strictEqual(await check('GET'), true);
        strictEqual(await check('HEAD'), true);
        strictEqual(await check('GET', '/empty'), true);
    });
});

Deno.test({ name: 'http: client reports truncated content-length response', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nabc', () => socket.destroy());
        });
    });
    await withTcpServer(server, async (port) => {
        const error = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
            const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
                res.resume();
                res.once('error', (err: NodeJS.ErrnoException) => resolve(err));
                res.once('end', () => reject(new Error('truncated response must not end normally')));
            });
            req.once('error', (err: NodeJS.ErrnoException) => resolve(err));
            setTimeout(() => reject(new Error('truncated response did not fail')), 3000);
        });

        strictEqual(error.code, 'ECONNRESET');
        ok(/HTTP parse error/i.test(error.message), `expected parse error, got: ${error.message}`);
        ok(/EOF|invalid|content/i.test(error.message), `expected EOF/detail in error, got: ${error.message}`);
    });
});

Deno.test({ name: 'http: client treats 1xx as information before final response', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write(
                'HTTP/1.1 100 Continue\r\nX-Info: yes\r\n\r\n' +
                'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok',
                () => socket.destroy(),
            );
        });
    });
    await withTcpServer(server, async (port) => {
        const result = await new Promise<{ body: string; info: any[]; continued: number; statuses: number[] }>((resolve, reject) => {
            const info: any[] = [];
            const statuses: number[] = [];
            let continued = 0;
            const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
                statuses.push(res.statusCode ?? 0);
                if (res.statusCode !== 200) {
                    reject(new Error(`unexpected final response status: ${res.statusCode}`));
                    return;
                }
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    body += chunk;
                });
                res.on('end', () => resolve({ body, info, continued, statuses }));
                res.on('error', reject);
            });
            req.on('information', (item) => info.push(item));
            req.on('continue', () => {
                continued++;
            });
            req.on('error', reject);
        });

        strictEqual(result.body, 'ok');
        strictEqual(result.continued, 1);
        strictEqual(result.statuses.length, 1);
        strictEqual(result.statuses[0], 200);
        strictEqual(result.info.length, 1);
        strictEqual(result.info[0].statusCode, 100);
        strictEqual(result.info[0].headers['x-info'], 'yes');
    });
});

Deno.test({ name: 'http: client parser preserves response trailers', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write(
                'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n' +
                '2\r\nok\r\n0\r\nX-Trail',
            );
            setTimeout(() => {
                socket.write('er: tail-');
                setTimeout(() => {
                    socket.write('value\r\n\r\n', () => socket.destroy());
                }, 10);
            }, 10);
        });
    });
    await withTcpServer(server, async (port) => {
        const result = await new Promise<{ body: string; trailer: unknown; rawTrailers: string[]; distinct: unknown }>((resolve, reject) => {
            http.get(`http://127.0.0.1:${port}/`, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    body += chunk;
                });
                res.on('end', () => resolve({
                    body,
                    trailer: res.trailers['x-trailer'],
                    rawTrailers: res.rawTrailers,
                    distinct: res.trailersDistinct?.['x-trailer'],
                }));
                res.on('error', reject);
            }).once('error', reject);
        });

        strictEqual(result.body, 'ok');
        strictEqual(result.trailer, 'tail-value');
        const trailerIndex = result.rawTrailers.indexOf('X-Trailer');
        ok(trailerIndex !== -1 && trailerIndex % 2 === 0, 'rawTrailers must keep original split trailer name');
        strictEqual(result.rawTrailers[trailerIndex + 1], 'tail-value');
        ok(Array.isArray(result.distinct), 'trailersDistinct must collect trailer values');
        strictEqual((result.distinct as string[])[0], 'tail-value');
    });
});

// --- http: client 101 upgrade keeps socket + leftover head -----------------

Deno.test({ name: 'http: client emits upgrade for 101 response with head', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write(
                'HTTP/1.1 101 Switching Protocols\r\n' +
                'Connection: Upgrade\r\n' +
                'Upgrade: websocket\r\n' +
                '\r\n' +
                'HELLO',
            );
            socket.once('data', (data) => {
                socket.end(`echo:${data.toString()}`);
            });
        });
    });
    await withTcpServer(server, async (port) => {
        const result = await requestTunnel(http.request({
            host: '127.0.0.1',
            port,
            path: '/',
            headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
            },
        }), 'upgrade', { header: 'upgrade' });

        strictEqual(result.status, 101);
        strictEqual(result.header, 'websocket');
        strictEqual(result.head, 'HELLO');
        strictEqual(result.echo, 'echo:ping');
    });
});

// --- http: client CONNECT keeps socket + leftover head ---------------------

Deno.test({ name: 'http: client emits connect for CONNECT response with head', timeout: 10000 }, async () => {
    let requestHead = '';
    let responseStatus = 200;
    const server = net.createServer((socket) => {
        const readHead = (data: Buffer) => {
            requestHead += data.toString();
            if (!requestHead.includes('\r\n\r\n')) return;
            socket.off('data', readHead);
            const header = `HTTP/1.1 ${responseStatus} Tunnel\r\nProxy-Agent: cno\r\nX-Padding: ${'x'.repeat(1024)}\r\n`;
            const parts: string[] = [];
            for (let offset = 0; offset < header.length; offset += 17) parts.push(header.slice(offset, offset + 17));
            parts.push('\r', '\nTUNNEL');
            let nextPart = 0;
            const writePart = () => {
                socket.write(parts[nextPart++]);
                if (nextPart < parts.length) setTimeout(writePart, 0);
            };
            socket.once('data', (data) => {
                socket.end(`echo:${data.toString()}`);
            });
            writePart();
        };
        socket.on('data', readHead);
    });
    await withTcpServer(server, async (port) => {
        const url = new URL(`http://127.0.0.1:${port}/example.com:443`);
        const cases: [http.RequestOptions, string, string | undefined, number][] = [
            [{}, 'example.com:443', 'example.com:443', 200],
            [{ path: '/explicit', headers: { Host: 'custom' } }, '/explicit', 'custom', 403],
            [{ setHost: false }, 'example.com:443', undefined, 204],
            [{ path: '', defaultPort: String(port) }, '/', `127.0.0.1:${port}`, 401],
        ];
        for (const [options, target, host, status] of cases) {
            requestHead = '';
            responseStatus = status;
            const req = http.request(url, { method: 'connect', ...options });
            strictEqual(req.path, target);
            strictEqual(req.getHeader('host'), host);
            let retainedHead: Buffer | undefined;
            req.once('connect', (_res, _socket, head) => { retainedHead = head; });
            const result = await requestTunnel(req, 'connect', { header: 'proxy-agent' });

            ok(requestHead.startsWith(`CONNECT ${target} HTTP/1.1\r\n`));
            strictEqual(/^Host: (.*)$/im.exec(requestHead)?.[1], host);
            strictEqual(result.status, status);
            strictEqual(result.header, 'cno');
            strictEqual(result.head, 'TUNNEL');
            strictEqual(result.echo, 'echo:ping');
            strictEqual(retainedHead?.toString(), 'TUNNEL');
        }
    });
});

Deno.test({ name: 'http: client CONNECT treats first 1xx response as tunnel head boundary', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', () => {
            socket.write(
                'HTTP/1.1 100 Continue\r\nX-Info: yes\r\n\r\n' +
                'HTTP/1.1 200 Connection Established\r\nProxy-Agent: cno\r\n\r\nTUNNEL',
            );
            socket.once('data', (data) => {
                socket.end(`echo:${data.toString()}`);
            });
        });
    });
    await withTcpServer(server, async (port) => {
        const result = await requestTunnel(http.request({
            host: '127.0.0.1',
            port,
            method: 'CONNECT',
            path: 'example.com:443',
        }), 'connect', { information: true });

        strictEqual(result.status, 100);
        strictEqual(result.infoCount, 0);
        ok(result.head.startsWith('HTTP/1.1 200 Connection Established'), 'final response must remain in tunnel head');
        ok(result.head.endsWith('TUNNEL'), 'tunnel bytes must remain in head');
        strictEqual(result.echo, 'echo:ping');
    });
});

Deno.test({ name: 'http: CONNECT and upgrade responses are complete and attached to request', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.once('data', (data) => {
            const request = data.toString();
            if (request.startsWith('CONNECT ')) {
                socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
            } else {
                socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n');
            }
        });
    });
    await withTcpServer(server, async (port) => {
        for (const [method, event] of [['CONNECT', 'connect'], ['GET', 'upgrade']] as const) {
            const result = await new Promise<{ complete: boolean; attached: boolean }>((resolve, reject) => {
                const req = http.request({ host: '127.0.0.1', port, method, path: method === 'CONNECT' ? 'example.com:443' : '/', headers: method === 'GET' ? { Connection: 'Upgrade', Upgrade: 'test' } : undefined });
                req.once(event, (response: http.IncomingMessage, socket: Duplex) => {
                    resolve({ complete: response.complete, attached: req.res === response });
                    socket.destroy();
                });
                req.once('error', reject);
                req.end();
            });
            strictEqual(result.complete, true);
            strictEqual(result.attached, true);
        }
    });
});

// --- http: server 'close' fires only once, no request handler after close ---

Deno.test({ name: 'http: server.close callback fires and stops accepting', timeout: 10000 }, async () => {
    const server = http.createServer((_req, res) => res.end('x'));
    await listen(server);
    const port = serverPort(server);

    await close(server);

    const refused = await new Promise<boolean>((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        socket.once('connect', () => {
            socket.destroy();
            resolve(false);
        });
        socket.once('error', () => resolve(true));
    });
    ok(refused, 'connection must be refused after server closes');
});

Deno.test({ name: 'http: listener ref state survives startup and relisten', timeout: 15000 }, async () => {
    for (const mode of ['before', 'after', 'ref-again', 'relisten']) {
        const source = `
            import http from 'node:http';
            const mode = ${JSON.stringify(mode)};
            const server = http.createServer();
            if (mode === 'before') server.unref();
            server.listen(0, '127.0.0.1', () => {
                process.stdout.write('listening;');
                if (mode !== 'before') server.unref();
                if (mode === 'ref-again') {
                    server.ref();
                    setTimeout(() => {
                        process.stdout.write('alive;');
                        server.close();
                    }, 40).unref();
                } else if (mode === 'relisten') {
                    server.close(() => server.listen(0, '127.0.0.1', () => process.stdout.write('reopened;')));
                }
            });
        `;
        const child = new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
            args: ['eval', '--no-lock', source],
            stdout: 'piped',
            stderr: 'piped',
        }).spawn();
        const timeout = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* child already exited */ }
        }, 2500);
        try {
            const output = await child.output();
            const stdout = new TextDecoder().decode(output.stdout);
            const stderr = new TextDecoder().decode(output.stderr);
            strictEqual(output.success, true, `${mode}: stdout=${stdout} stderr=${stderr}`);
            strictEqual(stdout, mode === 'ref-again' ? 'listening;alive;'
                : mode === 'relisten' ? 'listening;reopened;' : 'listening;');
        } finally {
            clearTimeout(timeout);
        }
    }
});

Deno.test({ name: 'http: repeated listen preserves ownership and allows retry after close', timeout: 10000 }, async () => {
    await withTcpServer(net.createServer(), async occupiedPort => {
        const server = http.createServer((_req, res) => res.end('owned'));
        await listen(server);
        try {
            const port = serverPort(server);
            for (const target of [0, occupiedPort]) {
                throws(() => server.listen(target, '127.0.0.1'), { code: 'ERR_SERVER_ALREADY_LISTEN' });
                strictEqual(serverPort(server), port);
                strictEqual(server.listening, true);
            }
            strictEqual((await httpGet(`http://127.0.0.1:${port}/`)).body, 'owned');
            const closed = close(server);
            strictEqual(server.address(), null);
            const reopened = listen(server, port);
            await closed;
            await reopened;
            strictEqual(serverPort(server), port);
            strictEqual((await httpGet(`http://127.0.0.1:${port}/`)).body, 'owned');
        } finally {
            if (server.listening) await close(server);
        }
    });
});

Deno.test({ name: 'http: server.close lets an active response finish', timeout: 10000 }, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = http.createServer(async (_req, res) => {
        entered.resolve();
        await release.promise;
        res.end('complete');
    });
    await listen(server);
    const port = serverPort(server);

    const response = new Promise<string>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => body += chunk);
            res.on('end', () => resolve(body));
        });
        req.once('error', reject);
    });
    let closed = false;
    let closeDone: Promise<void> | null = null;
    const closeEvents: string[] = [];
    server.on('close', () => closeEvents.push('close'));
    try {
        await entered.promise;
        closeDone = new Promise<void>((resolve, reject) => {
            let reentered = false;
            const stop = promiseHooks.onInit(() => {
                stop();
                reentered = true;
                server.close();
            });
            try {
                server.close((err?: Error) => {
                    if (err) { reject(err); return; }
                    closed = true;
                    closeEvents.push('first');
                });
            } finally {
                stop();
            }
            strictEqual(reentered, true, 'the promise hook must reenter graceful close');
            server.close((err?: Error) => {
                strictEqual((err as NodeJS.ErrnoException)?.code, 'ERR_SERVER_NOT_RUNNING');
                closeEvents.push('second');
                resolve();
            });
        });
        closeEvents.push('returned');
        strictEqual(server.listening, false, 'close must stop reporting the server as listening immediately');
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        strictEqual(closed, false, 'close callback must wait for the active request');
        strictEqual(closeEvents.join(','), 'returned', 'close event and callbacks must wait for the active request');
        await listen(server, port);
        release.resolve();
        strictEqual(await response, 'complete');
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        strictEqual(closed, false, 'an old drain cannot close the new listener');
        strictEqual(serverPort(server), port);
        strictEqual(server.listening, true);
        await close(server);
        await closeDone;
        strictEqual(closed, true);
        strictEqual(closeEvents.join(','), 'returned,close,first,second', 'close must emit once before callbacks in registration order');
    } finally {
        release.resolve();
        if (server.listening) await close(server);
        if (closeDone) await closeDone.catch(() => {});
    }
});

// --- net: repeated resume() must not throw EALREADY -------------------------

Deno.test({ name: 'net: double resume() on a connected socket is idempotent', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        socket.resume();
        socket.resume(); // must not throw
        socket.pipe(socket);
    });
    await withTcpServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1', () => {
                sock.resume();
                sock.resume();
                sock.write('ping');
            });
            let buf = '';
            sock.on('data', (d) => {
                buf += d.toString();
                if (buf === 'ping') {
                    sock.end();
                    resolve();
                }
            });
            sock.on('error', reject);
            setTimeout(() => reject(new Error('timeout')), 3000);
        });
    });
});

// --- net: server + client echo over TCP ------------------------------------

Deno.test({ name: 'net: TCP echo round-trip reports local port after connect', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => socket.pipe(socket));
    await withTcpServer(server, async (port) => {
        let localPort = 0;
        const echoed = await new Promise<string>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            sock.once('connect', () => {
                const address = sock.address();
                if (address && typeof address === 'object' && 'port' in address) localPort = address.port;
                else reject(new Error('no address'));
            });
            let buf = '';
            sock.on('data', (d) => {
                buf += d.toString();
                sock.end();
            });
            sock.on('close', () => resolve(buf));
            sock.on('error', reject);
            sock.write('hello-tcp');
        });
        strictEqual(echoed, 'hello-tcp');
        ok(localPort > 0);
    });
});

// --- net: socket.setTimeout fires 'timeout' when idle ----------------------

Deno.test({ name: 'net: socket timeout fires on inactivity', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => {
        // deliberately never write; client has a timeout
    });
    await withTcpServer(server, async (port) => {
        const timedOut = await new Promise<boolean>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            sock.setTimeout(200, () => {
                sock.destroy();
                resolve(true);
            });
            sock.on('error', () => {}); // ignore ECONNRESET from destroy
            sock.on('close', () => resolve(false));
            setTimeout(() => reject(new Error('timeout did not fire')), 3000);
        });
        ok(timedOut, 'timeout event should fire');
    });
});

// --- Client Connection / shouldKeepAlive (Node wire vs getHeader) ----------

Deno.test({
    name: 'http: agent false sends Connection close without exposing getHeader',
    timeout: 10000,
}, async () => {
    let seenConn: string | undefined;
    let seenRawClose = false;
    const server = http.createServer((req, res) => {
        seenConn = typeof req.headers.connection === 'string'
            ? req.headers.connection.toLowerCase()
            : undefined;
        const raw = req.rawHeaders;
        for (let i = 0; i < raw.length; i += 2) {
            if (String(raw[i]).toLowerCase() === 'connection' && String(raw[i + 1]).toLowerCase() === 'close') {
                seenRawClose = true;
            }
        }
        res.end('ok');
    });
    await withHttpServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            const req = http.get({
                host: '127.0.0.1',
                port,
                agent: false,
            }, (res) => {
                strictEqual(req.getHeader('connection'), undefined);
                strictEqual(req.shouldKeepAlive, false);
                res.resume();
                res.on('end', () => resolve());
            });
            req.on('error', reject);
        });
        strictEqual(seenConn, 'close');
        ok(seenRawClose, 'server rawHeaders must include Connection: close');
    });
});

// --- Response Keep-Alive header + STATUS_CODES phrase ----------------------

Deno.test({
    name: 'http: keep-alive response carries Keep-Alive timeout and status phrase',
    timeout: 10000,
}, async () => {
    const server = http.createServer((_req, res) => {
        res.statusCode = 201;
        res.end('created');
    });
    await withHttpServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            http.get({ host: '127.0.0.1', port }, (res) => {
                strictEqual(res.statusCode, 201);
                strictEqual(res.statusMessage, 'Created');
                strictEqual(String(res.headers.connection ?? '').toLowerCase(), 'keep-alive');
                const ka = String(res.headers['keep-alive'] ?? '');
                ok(/timeout=\d+/i.test(ka), `Keep-Alive must include timeout=, got: ${ka}`);
                res.resume();
                res.on('end', () => resolve());
            }).on('error', reject);
        });
    });
});
