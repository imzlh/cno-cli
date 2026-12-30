import { notStrictEqual, strictEqual, ok } from 'node:assert';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { close, listenPort } from '../_helpers/network';
import { withTimeout } from '../_helpers/timeout';

const ssl = import.meta.use('ssl');

function listenHttps(server: https.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', onError);
            const address = server.address();
            if (!address || typeof address === 'string') reject(new Error('no port'));
            else resolve(address.port);
        });
    });
}

async function withHttpsServer(server: https.Server, run: (port: number) => Promise<void>): Promise<void> {
    const port = await listenHttps(server);
    try {
        await run(port);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

async function waitForHttpsConnectionsEmpty(server: https.Server): Promise<void> {
    const deadline = Date.now() + 1000;
    let observedConnection = false;
    for (;;) {
        const connections = Reflect.get(server, '_httpsConnections') as Map<unknown, unknown>;
        if (connections.size > 0) observedConnection = true;
        else if (observedConnection) return;
        if (Date.now() >= deadline) throw new Error('HTTPS connection deadline did not close the socket');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

Deno.test('https: Agent preserves defaults and explicit pool options', () => {
    strictEqual(new https.Agent().maxSockets, Infinity);
    const agent = new https.Agent({ keepAlive: true, maxSockets: 5 });
    strictEqual(agent.options.keepAlive, true);
    strictEqual(agent.maxSockets, 5);
});

Deno.test({ name: 'https: request to a closed port emits error', timeout: 10000 }, async () => {
    const probe = net.createServer();
    const port = await listenPort(probe);
    await close(probe);

    const errored = await new Promise<boolean>((resolve) => {
        const req = https.request(`https://127.0.0.1:${port}/`, { agent: false, rejectUnauthorized: false }, () => resolve(false));
        req.once('error', () => resolve(true));
        req.end();
        setTimeout(() => resolve(false), 3000);
    });

    ok(errored, 'https.request to a closed port must error');
});

Deno.test({ name: 'https: createServer serves a real TLS response', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key }, (req, res) => {
        strictEqual(req.method, req.url?.slice(1));
        strictEqual(typeof req.socket?.remotePort, 'number');
        strictEqual(res.socket, req.socket);
        res.end('secure-ok');
    });
    strictEqual(server.address(), null);

    await withHttpsServer(server, async (port) => {
        for (const method of ['GET', 'PROPFIND', 'M-SEARCH']) {
            const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
                const req = https.request(`https://127.0.0.1:${port}/${method}`, { method, rejectUnauthorized: false }, (res) => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', (chunk: string) => { body += chunk; });
                    res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
                });
                req.once('error', reject);
                req.end();
            });

            strictEqual(result.status, 200);
            strictEqual(result.body, 'secure-ok');
        }
    });
});

Deno.test({ name: 'https: server.close lets an active response finish', timeout: 15000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = https.createServer({ cert, key }, async (_req, res) => {
        entered.resolve();
        await release.promise;
        res.end('complete');
    });

    const port = await listenHttps(server);

    let closeDone: Promise<void> | null = null;
    let closed = false;
    try {
        const response = new Promise<string>((resolve, reject) => {
            const req = https.get(`https://127.0.0.1:${port}/`, { rejectUnauthorized: false }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => body += chunk);
                res.on('end', () => resolve(body));
            });
            req.once('error', reject);
        });

        await entered.promise;
        closeDone = new Promise<void>((resolve, reject) => {
            server.close((err?: Error) => {
                if (err) { reject(err); return; }
                closed = true;
                resolve();
            });
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        strictEqual(closed, false, 'close callback must wait for the active HTTPS request');
        release.resolve();
        strictEqual(await response, 'complete');
        await closeDone;
        strictEqual(closed, true);
    } finally {
        release.resolve();
        if (closeDone) await closeDone.catch(() => {});
        else if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

Deno.test({ name: 'https: server.close drains dispatched responses without waiting for partial headers', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    for (const pipelined of [false, true]) {
        const release = Promise.withResolvers<void>();
        const server = https.createServer({ cert, key }, async (_request, response) => {
            await release.promise;
            response.end('complete');
        });
        const port = await listenHttps(server);
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
            const first = pipelined ? 'GET /first HTTP/1.1\r\nHost: local\r\n\r\n' : '';
            socket.write(first + 'GET /partial HTTP/1.1\r\nHost: loc');
        });
        const ended = Promise.withResolvers<void>();
        let data = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => { data += chunk; });
        socket.once('error', ended.reject);
        socket.once('end', () => ended.resolve());
        try {
            const states = Reflect.get(server, '_httpsConnections');
            const deadline = Date.now() + 2000;
            while (states.values().next().value?.incoming?.url !== '/partial') {
                if (Date.now() >= deadline) throw new Error('HTTPS parser did not receive partial headers');
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            release.resolve();
            await withTimeout(Promise.all([closed, ended.promise]), 2000, 'HTTPS partial header shutdown');
            strictEqual(data.endsWith('\r\n\r\ncomplete'), pipelined);
            strictEqual(states.size, 0);
        } finally {
            release.resolve();
            socket.destroy();
            server.closeAllConnections();
            if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }
});

Deno.test({ name: 'https: request honors custom lookup with global agent and without agent', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key }, (req, res) => {
        ok(String(req.headers.host).startsWith('example.test'));
        res.end(`lookup-${req.method}-ok`);
    });

    await withHttpsServer(server, async (port) => {
        for (const withoutAgent of [false, true]) {
            const seen: string[] = [];
            const method = withoutAgent ? 'GET' : 'POST';
            const body = await new Promise<string>((resolve, reject) => {
                const options: https.RequestOptions = {
                    host: 'example.test',
                    port,
                    rejectUnauthorized: false,
                    lookup(hostname, options, callback) {
                        seen.push(`${hostname}:${options.family}`);
                        callback(null, '127.0.0.1', 4);
                    },
                };
                if (withoutAgent) options.agent = false;
                else options.method = method;
                const req = https.request(options, (res) => {
                    let data = '';
                    res.setEncoding('utf8');
                    res.on('data', (chunk: string) => { data += chunk; });
                    res.on('end', () => resolve(data));
                });
                req.once('error', reject);
                strictEqual(req.method, method);
                if (!withoutAgent) strictEqual(req.agent, https.globalAgent);
                req.end();
            });

            strictEqual(body, `lookup-${method}-ok`);
            strictEqual(seen.join(','), 'example.test:4');
        }
    });
});

Deno.test({ name: 'https: server parser preserves split header fields and values', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let observed = false;
    const server = https.createServer({ cert, key }, (req, res) => {
        observed = true;
        strictEqual(req.url, '/split');
        strictEqual(req.headers['x-custom-header'], 'value-one');
        const headerIndex = req.rawHeaders.indexOf('X-Custom-Header');
        ok(headerIndex !== -1 && headerIndex % 2 === 0, 'rawHeaders must keep the original split header name');
        strictEqual(req.rawHeaders[headerIndex + 1], 'value-one');
        res.end('ok');
    });

    await withHttpsServer(server, async (port) => {
        const body = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, async () => {
                try {
                    socket.write('GET /sp');
                    await new Promise(resolve => setTimeout(resolve, 15));
                    server.closeIdleConnections();
                    socket.write('lit HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Cus');
                    await new Promise((r) => setTimeout(r, 10));
                    socket.write('tom-Header: value-');
                    await new Promise((r) => setTimeout(r, 10));
                    socket.write('one\r\nConnection: close\r\n\r\n');
                } catch (err) {
                    reject(err);
                }
            });
            let data = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                data += chunk;
                const bodyStart = data.indexOf('\r\n\r\n');
                if (bodyStart !== -1 && data.slice(bodyStart + 4).includes('ok')) {
                    socket.destroy();
                    resolve(data);
                }
            });
            socket.on('error', reject);
            socket.on('end', () => resolve(data));
        });

        ok(observed, 'server must receive the split-header request');
        ok(body.includes('ok'), 'client must receive the response body');
    });
});

Deno.test({ name: 'https: headersTimeout closes an incomplete request head', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let dispatched = false;
    const server = https.createServer({ cert, key, headersTimeout: 120, requestTimeout: 1500 }, () => {
        dispatched = true;
    });
    await withHttpsServer(server, async port => {
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
        socket.on('error', () => {});
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(new Promise<void>((resolve, reject) => {
                socket.once('secureConnect', resolve);
                socket.once('error', reject);
            }), 3000, 'TLS connect');
            socket.write('G');
            await waitForHttpsConnectionsEmpty(server);
            strictEqual(dispatched, false);
            strictEqual(response.split('\r\n', 1)[0], 'HTTP/1.1 408 Request Timeout', `received ${JSON.stringify(response)}`);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'https: headersTimeout clears after complete headers', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key, headersTimeout: 120, requestTimeout: 0 }, (req, res) => {
        req.resume();
        req.once('end', () => res.end('BODY'));
    });
    await withHttpsServer(server, async port => {
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
        socket.on('error', () => {});
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(new Promise<void>((resolve, reject) => {
                socket.once('secureConnect', resolve);
                socket.once('error', reject);
            }), 3000, 'TLS connect');
            socket.write('POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\nConnection: close\r\n\r\n');
            await new Promise(resolve => setTimeout(resolve, 250));
            socket.write('d');
            await new Promise(resolve => setTimeout(resolve, 250));
            socket.write('ata');
            await withTimeout(new Promise<void>((resolve, reject) => {
                if (response.includes('BODY')) return resolve();
                socket.on('data', () => { if (response.includes('BODY')) resolve(); });
                socket.once('error', reject);
            }), 3000, 'HTTPS response after delayed body');
            ok(response.startsWith('HTTP/1.1 200'), response);
            ok(response.endsWith('BODY'), response);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'https: requestTimeout closes an incomplete request body', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let dispatched = false;
    const server = https.createServer({ cert, key, headersTimeout: 0, requestTimeout: 120 }, req => {
        dispatched = true;
        req.resume();
    });
    await withHttpsServer(server, async port => {
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
        socket.on('error', () => {});
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(new Promise<void>((resolve, reject) => {
                socket.once('secureConnect', resolve);
                socket.once('error', reject);
            }), 3000, 'TLS connect');
            socket.write('POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhe');
            await withTimeout(new Promise<void>(resolve => {
                const check = () => dispatched ? resolve() : setTimeout(check, 5);
                check();
            }), 500, 'HTTPS request dispatch');
            await waitForHttpsConnectionsEmpty(server);
            strictEqual(dispatched, true);
            ok(response.startsWith('HTTP/1.1 408 Request Timeout'), response);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'https: requestTimeout preserves an early completed response', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key, headersTimeout: 0, requestTimeout: 250 }, (req, res) => {
        req.resume();
        res.end('early');
    });
    await withHttpsServer(server, async port => {
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
        socket.on('error', () => {});
        let response = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => { response += chunk; });
        try {
            await withTimeout(new Promise<void>((resolve, reject) => {
                socket.once('secureConnect', resolve);
                socket.once('error', reject);
            }), 3000, 'TLS connect');
            socket.write('POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\n\r\nhe');
            await waitForHttpsConnectionsEmpty(server);
            ok(response.startsWith('HTTP/1.1 200'), response);
            ok(response.endsWith('early'), response);
            strictEqual(response.split('HTTP/1.1 ').length - 1, 1, response);
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'https: server handles sequential requests on one TLS connection', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const urls: string[] = [];
    const timeoutListeners: number[] = [];
    const deadlines: number[] = [];
    let firstSocket: net.Socket | undefined;
    const server = https.createServer({ cert, key, keepAliveTimeout: 100, keepAliveTimeoutBuffer: 25 }, (req, res) => {
        urls.push(req.url || '');
        timeoutListeners.push(req.socket.listenerCount('timeout'));
        deadlines.push(req.socket.timeout ?? 0);
        if (!firstSocket) firstSocket = req.socket;
        else strictEqual(req.socket, firstSocket);

        const body = req.url === '/one' ? 'one' : 'two';
        res.setHeader('Content-Length', String(body.length));
        if (req.url === '/one') res.end(body);
        else res.setTimeout(30, () => res.end(body));
    });
    server.setTimeout(10000);

    await withHttpsServer(server, async (port) => {
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
            socket.write('GET /one HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
        });
        const done = Promise.withResolvers<void>();
        let data = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => { data += chunk; });
        socket.on('error', done.reject);
        socket.on('close', () => done.resolve());
        server.once('timeout', idleSocket => {
            deadlines.push(idleSocket.timeout ?? 0);
            socket.write('GET /two HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
        });
        try {
            await withTimeout(done.promise, 3000, 'HTTPS idle close');
            strictEqual(socket.readableEnded, true);
            strictEqual(socket.writableFinished, true);
            strictEqual(urls.join(','), '/one,/two');
            strictEqual(timeoutListeners.join(','), '1,1');
            strictEqual(deadlines.join(','), '10000,125,10000');
            ok(/keep-alive: timeout=0\r\n/i.test(data));
            ok(data.includes('\r\n\r\none') && data.includes('\r\n\r\ntwo'));
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'https: pipelined responses stay in request order', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const events: string[] = [];
    const server = https.createServer({ cert, key }, (req, res) => {
        events.push(`start:${req.url}`);
        const body = req.url === '/slow' ? 'slow' : 'fast';
        res.setHeader('Content-Length', String(body.length));
        if (req.url === '/slow') {
            setTimeout(() => {
                events.push('end:/slow');
                res.end(body);
            }, 30);
        } else {
            events.push('end:/fast');
            res.end(body);
        }
    });

    await withHttpsServer(server, async (port) => {
        const data = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write(
                    'GET /slow HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n' +
                    'GET /fast HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
                );
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                received += chunk;
                if (received.includes('\r\n\r\nslow') && received.includes('\r\n\r\nfast')) {
                    socket.destroy();
                    resolve(received);
                }
            });
            socket.on('error', reject);
            socket.on('end', () => resolve(received));
        });

        const slowIndex = data.indexOf('\r\n\r\nslow');
        const fastIndex = data.indexOf('\r\n\r\nfast');
        ok(slowIndex !== -1, 'first response body must be delivered');
        ok(fastIndex !== -1, 'second response body must be delivered');
        ok(slowIndex < fastIndex, 'pipelined responses must preserve request order');
        ok(
            events.indexOf('start:/fast') !== -1 && events.indexOf('start:/fast') < events.indexOf('end:/slow'),
            'next pipelined listener must start before the previous slow response finishes',
        );
    });
});

Deno.test({ name: 'https: server closes TLS connection after Connection close request', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key }, (_req, res) => {
        res.end('bye');
    });

    await withHttpsServer(server, async (port) => {
        const data = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write('GET /close HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                received += chunk;
            });
            socket.on('end', () => resolve(received));
            socket.on('error', reject);
        });

        ok(data.toLowerCase().includes('connection: close'), 'response must advertise close');
        ok(data.includes('\r\n\r\nbye'), 'response body must be delivered before close');
    });
});

Deno.test({ name: 'https: request listener runs before slow body completes', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let listenerStartedBeforeBody = false;
    let bodyFinished = false;
    const timeouts: string[] = [];
    const server = https.createServer({ cert, key }, (req, res) => {
        listenerStartedBeforeBody = !bodyFinished;
        req.setTimeout(10000, () => timeouts.push('request'));
        res.setTimeout(10000, () => timeouts.push('response'));
        req.socket.emit('timeout');
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => {
            body += chunk;
        });
        req.on('end', () => {
            bodyFinished = true;
            req.socket.emit('timeout');
            strictEqual(body, 'hello');
            res.setHeader('Content-Length', '2');
            res.end('ok');
        });
    });
    server.setTimeout(10000, () => timeouts.push('server'));

    await withHttpsServer(server, async (port) => {
        const data = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, async () => {
                try {
                    socket.write('POST /slow-body HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhe');
                    await new Promise((r) => setTimeout(r, 30));
                    socket.write('llo');
                } catch (err) {
                    reject(err);
                }
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                received += chunk;
            });
            socket.on('end', () => resolve(received));
            socket.on('error', reject);
        });

        ok(listenerStartedBeforeBody, 'request listener must run before the request body completes');
        strictEqual(timeouts.join(','), 'request,response,server,response,server');
        ok(data.includes('\r\n\r\nok'), 'response body must be delivered');
    });
});

Deno.test({ name: 'https: an unhandled timeout aborts an incomplete upload', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const closed = Promise.withResolvers<void>();
    const events: string[] = [];
    const server = https.createServer({ cert, key }, req => {
        req.on('aborted', () => events.push('aborted'));
        req.on('error', (error: NodeJS.ErrnoException) => events.push(String(error.code)));
        req.on('close', () => closed.resolve());
        req.setTimeout(30);
    });
    await withHttpsServer(server, async port => {
        const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
            socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nhe');
        });
        socket.on('error', closed.reject);
        try {
            await withTimeout(closed.promise, 3000, 'incomplete HTTPS upload');
            strictEqual(events.join(','), 'aborted,ECONNRESET');
        } finally {
            socket.destroy();
        }
    });
});

Deno.test({ name: 'https: server emits clientError on malformed request', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key }, (_req, res) => {
        res.end('ok');
    });
    let sawClientError = false;
    let resolveClientError!: () => void;
    const clientErrorSeen = new Promise<void>((resolve) => {
        resolveClientError = resolve;
    });
    server.on('clientError', (err: Error, socket: tls.TLSSocket) => {
        sawClientError = true;
        ok(err instanceof Error);
        ok(socket instanceof tls.TLSSocket);
        resolveClientError();
    });

    await withHttpsServer(server, async (port) => {
        const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write('GET /bad HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: nope\r\n\r\n');
                resolve(socket);
            });
            socket.on('error', reject);
        });
        await clientErrorSeen;
        socket.destroy();

        ok(sawClientError, 'malformed HTTPS request must trigger clientError');
    });
});

Deno.test({ name: 'https: oversized request headers return 431 before dispatch', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let handled = false;
    let parseError: Error | undefined;
    const server = https.createServer({ cert, key, maxHeaderSize: 96 }, (_req, res) => {
        handled = true;
        res.end('unexpected');
    });
    server.once('clientError', (error: Error) => { parseError = error; });
    strictEqual(server.maxHeaderSize, 96);

    await withHttpsServer(server, async (port) => {
        const response = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write(
                    'GET /oversized HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Large: '
                    + 'x'.repeat(128) + '\r\n\r\n',
                );
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => { received += chunk; });
            socket.once('end', () => resolve(received));
            socket.once('error', reject);
        });

        ok(response.startsWith('HTTP/1.1 431 Request Header Fields Too Large'));
        ok(parseError instanceof Error);
        strictEqual((parseError as Error & { code?: string }).code, 'HPE_HEADER_OVERFLOW');
        strictEqual(handled, false, 'oversized request must not reach the listener');
    });
});

Deno.test({ name: 'https: maxHeaderSize counts exact request bytes with OWS and split TLS writes', timeout: 15000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    for (const field of ['X:', 'X:   ', 'X:a', 'X:   alpha  ']) {
        const request = `GET / HTTP/1.1\r\nHost: local\r\n${field}\r\nConnection: close\r\n\r\n`;
        const exactSize = Buffer.byteLength(request);
        for (const [limit, expected] of [[exactSize, 200], [exactSize - 1, 431]] as const) {
            let handled = false;
            const server = https.createServer({ cert, key, maxHeaderSize: limit }, (_req, res) => {
                handled = true;
                strictEqual(_req.headers.x, field.slice(2).trimStart());
                res.end('ok');
            });
            await withHttpsServer(server, async port => {
                const response = await new Promise<string>((resolve, reject) => {
                    const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                        const split = request.indexOf(':') + 2;
                        socket.write(request.slice(0, split));
                        setTimeout(() => socket.end(request.slice(split)), 5);
                    });
                    let received = '';
                    socket.setEncoding('utf8');
                    socket.on('data', (chunk: string) => { received += chunk; });
                    socket.once('end', () => resolve(received));
                    socket.once('error', reject);
                });
                ok(response.startsWith(`HTTP/1.1 ${expected}`), `${field} limit ${limit} expected ${expected}: ${JSON.stringify(response)}`);
                strictEqual(handled, expected === 200, `${field} dispatch at limit ${limit}`);
            });
        }
    }
});

Deno.test({ name: 'https: maxHeadersCount rejects excess request headers', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let handled = false;
    const server = https.createServer({ cert, key }, (_req, res) => {
        handled = true;
        res.end('unexpected');
    });
    server.maxHeadersCount = 1;

    await withHttpsServer(server, async (port) => {
        const response = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write('GET /many HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Extra: value\r\n\r\n');
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => { received += chunk; });
            socket.once('end', () => resolve(received));
            socket.once('error', reject);
        });

        ok(response.startsWith('HTTP/1.1 431 Request Header Fields Too Large'));
        strictEqual(handled, false, 'request with excess headers must not reach the listener');
    });
});

Deno.test({ name: 'https: null maxHeadersCount leaves header count unlimited', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let handled = false;
    const server = https.createServer({ cert, key, maxHeaderSize: 65536 }, (_req, res) => {
        handled = true;
        res.end('ok');
    });
    strictEqual(server.maxHeadersCount, null);
    const headers = Array.from({ length: 999 }, (_, index) => `X-${index}: a\r\n`).join('');

    await withHttpsServer(server, async (port) => {
        const response = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write(`GET /many HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}\r\n`);
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => { received += chunk; });
            socket.once('end', () => resolve(received));
            socket.once('error', reject);
        });

        ok(response.startsWith('HTTP/1.1 200'));
        strictEqual(handled, true);
    });
});

Deno.test({ name: 'https: listener error after headers closes TLS socket', timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = https.createServer({ cert, key }, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        throw new Error('boom after headers');
    });
    let sawServerError = false;
    server.on('error', (err: Error) => {
        sawServerError = true;
        strictEqual(err.message, 'boom after headers');
    });

    await withHttpsServer(server, async (port) => {
        const data = await new Promise<string>((resolve, reject) => {
            const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
                socket.write('GET /boom HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
            });
            let received = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk: string) => {
                received += chunk;
            });
            socket.on('end', () => resolve(received));
            socket.on('close', () => resolve(received));
            socket.on('error', reject);
        });

        ok(sawServerError, 'server error must be observable');
        ok(data.includes('HTTP/1.1 200'), 'partial response headers must be flushed before abort');
    });
});

// --- TLS options reaching the transport ------------------------------------

type HttpsServeResult = { server: https.Server; port: number };

async function serveHttps(options: Parameters<typeof https.createServer>[0]): Promise<HttpsServeResult> {
    const server = https.createServer(options ?? {}, (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('served');
    });
    server.on('tlsClientError', () => {});
    const port = await listenHttps(server);
    return { server, port };
}

type HttpsOutcome = {
    status: number | null;
    body: string | null;
    error: string | null;
    socket: net.Socket | null;
    reusedSocket: boolean;
};

function requestHttps(options: Record<string, unknown>, onResponse?: () => void): Promise<HttpsOutcome> {
    return new Promise((resolve) => {
        const outcome: HttpsOutcome = { status: null, body: null, error: null, socket: null, reusedSocket: false };
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(outcome);
        };
        const timer = setTimeout(() => { outcome.error = outcome.error ?? 'timeout'; finish(); }, 8000);
        const req = https.request(options as Parameters<typeof https.request>[0], (res) => {
            outcome.status = res.statusCode ?? null;
            outcome.socket = res.socket;
            outcome.reusedSocket = req.reusedSocket;
            onResponse?.();
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => { body += chunk; });
            res.on('end', () => { outcome.body = body; finish(); });
            res.on('error', (err: Error) => { outcome.error = String(err.message); finish(); });
        });
        req.on('error', (err: Error) => { outcome.error = String(err.message); finish(); });
        req.end();
    });
}

Deno.test({ name: 'https: an explicit ca on the request verifies the peer', timeout: 20000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const { server, port } = await serveHttps({ cert, key });
    try {
        const outcome = await requestHttps({ host: '127.0.0.1', port, path: '/', ca: cert, servername: 'localhost' });
        strictEqual(outcome.status, 200, `request failed: ${outcome.error}`);
        strictEqual(outcome.body, 'served');
    } finally { server.close(); }
});

Deno.test({ name: 'https: an untrusted certificate is rejected by default', timeout: 20000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const { server, port } = await serveHttps({ cert, key });
    try {
        const outcome = await requestHttps({ host: '127.0.0.1', port, path: '/', servername: 'localhost' });
        strictEqual(outcome.status, null, 'a self-signed certificate must not be served by default');
        ok(outcome.error, 'the failure must surface as an error');
    } finally { server.close(); }
});

for (const { name, options, status, message } of [
    {
        name: 'https: Agent options reach the TLS layer',
        options: (cert: string) => ({ ca: cert, keepAlive: true }),
        status: 200,
        message: 'agent ca was not honoured',
    },
    {
        name: 'https: rejectUnauthorized:false on the Agent is honoured',
        options: () => ({ rejectUnauthorized: false, keepAlive: true }),
        status: 200,
        message: 'agent rejectUnauthorized was dropped',
    },
    {
        name: 'https: an Agent must not downgrade verification for an untrusted peer',
        options: () => ({ keepAlive: true }),
        status: null,
        message: 'a self-signed peer must not be served',
    },
]) {
    Deno.test({ name, timeout: 20000 }, async () => {
        const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
        const { server, port } = await serveHttps({ cert, key });
        const agent = new https.Agent(options(cert));
        try {
            const outcome = await requestHttps({ host: '127.0.0.1', port, path: '/', agent, servername: 'localhost' });
            strictEqual(outcome.status, status, status === null ? message : `${message}: ${outcome.error}`);
            if (status === null) ok(outcome.error, 'the failure must surface as an error');
        } finally {
            try { agent.destroy(); } catch { /* already closed */ }
            server.close();
        }
    });
}

Deno.test({ name: 'https: keep-alive reuses one TLS agent across sequential requests', timeout: 25000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const { server, port } = await serveHttps({ cert, key });
    const agent = new https.Agent({ ca: cert, keepAlive: true, maxSockets: 1 });
    try {
        for (const path of ['/one', '/two', '/three']) {
            const outcome = await requestHttps({ host: '127.0.0.1', port, path, agent, servername: 'localhost' });
            strictEqual(outcome.status, 200, `${path} failed: ${outcome.error}`);
            strictEqual(outcome.body, 'served');
        }
    } finally {
        try { agent.destroy(); } catch { /* already closed */ }
        server.close();
    }
});

Deno.test({ name: 'https: keep-alive isolates TLS verification policies and reuses equivalent trust material', timeout: 25000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const { server, port } = await serveHttps({ cert, key });
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
    const mutableAgent = new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false });
    const options = { host: '127.0.0.1', port, path: '/', agent, servername: 'localhost' };
    try {
        const relaxed = await requestHttps({ ...options, rejectUnauthorized: false });
        strictEqual(relaxed.status, 200, `relaxed request failed: ${relaxed.error}`);
        for (const policy of [{}, { rejectUnauthorized: true }]) {
            const strict = await requestHttps({ ...options, ...policy });
            strictEqual(strict.status, null, 'strict verification must not reuse an unverified connection');
            ok(strict.error && strict.error !== 'timeout', `strict verification did not fail promptly: ${strict.error}`);
        }

        const trusted = await requestHttps({ ...options, ca: Buffer.from(cert) });
        strictEqual(trusted.status, 200, `trusted request failed: ${trusted.error}`);
        notStrictEqual(trusted.socket, relaxed.socket);
        const equivalent = await requestHttps({ ...options, ca: Buffer.from(cert) });
        strictEqual(equivalent.status, 200, `equivalent CA request failed: ${equivalent.error}`);
        strictEqual(equivalent.socket, trusted.socket);
        strictEqual(equivalent.reusedSocket, true);

        const wrongName = await requestHttps({ ...options, ca: Buffer.from(cert), servername: 'other.example' });
        strictEqual(wrongName.status, null, 'a different servername must perform its own identity check');
        ok(wrongName.error && wrongName.error !== 'timeout', `hostname verification did not fail promptly: ${wrongName.error}`);
        const rejected = await requestHttps({
            ...options,
            ca: Buffer.from(cert),
            checkServerIdentity: () => new Error('TLS pool identity rejected'),
        });
        strictEqual(rejected.status, null, 'a per-request identity check must not reuse the trusted connection');
        strictEqual(rejected.error, 'TLS pool identity rejected');

        const originalPolicy = await requestHttps({ ...options, ca: Buffer.from(cert) });
        strictEqual(originalPolicy.status, 200, `original trusted policy failed: ${originalPolicy.error}`);
        strictEqual(originalPolicy.socket, trusted.socket);
        strictEqual(originalPolicy.reusedSocket, true);

        const mutableOptions = { ...options, agent: mutableAgent };
        const originalName = mutableAgent.getName({ ...mutableOptions, rejectUnauthorized: false });
        const freed = new Promise<net.Socket>(resolve => mutableAgent.once('free', resolve));
        const beforeMutation = await requestHttps(mutableOptions, () => {
            mutableAgent.options.rejectUnauthorized = true;
        });
        strictEqual(beforeMutation.status, 200, `agent default request failed: ${beforeMutation.error}`);
        strictEqual(await withTimeout(freed, 1000, 'HTTPS policy socket return'), beforeMutation.socket);
        strictEqual(mutableAgent.freeSockets[originalName]?.[0], beforeMutation.socket);
        for (const policy of [{}, { rejectUnauthorized: true }]) {
            const strict = await requestHttps({ ...mutableOptions, ...policy });
            strictEqual(strict.status, null, 'an active socket must retain its original verification policy');
            ok(strict.error && strict.error !== 'timeout', `mutated agent did not verify promptly: ${strict.error}`);
        }
        strictEqual(mutableAgent.freeSockets[originalName]?.[0], beforeMutation.socket);

        const other = ssl.createSelfSignedCert({ commonName: 'other.example', days: 1 });
        const mutableCa = [Buffer.from(cert)];
        const mutableCaAgent = new https.Agent({ keepAlive: true, maxSockets: 1, ca: mutableCa });
        const mutableCaOptions = { ...options, agent: mutableCaAgent };
        try {
            const trustedByArray = await requestHttps(mutableCaOptions);
            strictEqual(trustedByArray.status, 200, `array CA request failed: ${trustedByArray.error}`);
            const arrayName = mutableCaAgent.getName({ ...mutableCaOptions, ca: mutableCa });
            mutableCa[0] = Buffer.from(other.cert);
            const rotated = await requestHttps(mutableCaOptions);
            strictEqual(rotated.status, null, 'mutating CA material must not relabel the existing socket');
            ok(rotated.error && rotated.error !== 'timeout', `rotated CA did not fail promptly: ${rotated.error}`);
            strictEqual(mutableCaAgent.freeSockets[arrayName]?.[0], trustedByArray.socket);
        } finally {
            mutableCaAgent.destroy();
        }
    } finally {
        const closed = [...Object.values(mutableAgent.sockets), ...Object.values(mutableAgent.freeSockets)]
            .flat().map(socket => new Promise<void>(resolve => socket.once('close', () => resolve())));
        mutableAgent.destroy();
        agent.destroy();
        await withTimeout(Promise.all(closed), 1000, 'HTTPS Agent cleanup');
        await new Promise<void>(resolve => server.close(() => resolve()));
        for (const table of [mutableAgent.sockets, mutableAgent.freeSockets, mutableAgent.requests]) {
            strictEqual(Object.keys(table).length, 0);
        }
        strictEqual(mutableAgent.totalSocketCount, 0);
    }
});

Deno.test({ name: 'https: URL requests reuse the TLS Agent socket', timeout: 25000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const server = https.createServer({ cert, key }, (_req, res) => res.end('served'));
    const agent = new https.Agent({ ca: cert, keepAlive: true, maxSockets: 1 });
    const port = await listenHttps(server);
    try {
        const reused: boolean[] = [];
        const url = `https://127.0.0.1:${port}/`;
        for (let i = 0; i < 3; i++) {
            await new Promise<void>((resolve, reject) => {
                const req = https.get(url, { agent, servername: 'localhost' }, res => {
                    reused.push(req.reusedSocket);
                    res.resume();
                    res.once('end', resolve);
                });
                req.once('error', reject);
            });
        }
        strictEqual(reused.join(','), 'false,true,true');
    } finally {
        agent.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

Deno.test({ name: 'https: requestCert with rejectUnauthorized refuses a client with no certificate', timeout: 20000 }, async () => {
    // The https server forwards these to the TLS server, which ran with
    // SSL_VERIFY_NONE: an anonymous client was served a 200.
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const { server, port } = await serveHttps({ cert, key, ca: cert, requestCert: true, rejectUnauthorized: true });
    try {
        const outcome = await requestHttps({ host: '127.0.0.1', port, path: '/', ca: cert, servername: 'localhost' });
        strictEqual(outcome.status, null, 'a client with no certificate must not be served');
        ok(outcome.error, 'the failure must surface as an error');
    } finally { server.close(); }
});
