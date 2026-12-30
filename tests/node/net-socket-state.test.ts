import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as dgram from 'node:dgram';
import { rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listen, close, withServer } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function tcpAddress(server: net.Server): net.AddressInfo {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return address;
}

// Windows has no Unix-domain sockets on filesystem paths — libuv maps a pipe
// bind to CreateNamedPipe, which requires the `\\.\pipe\` namespace. Real Node
// v24.18 fails a tmpdir `.sock` path with `listen EACCES` on Windows too, so
// the path must be platform-specific rather than the code bent to accept one.
const isWindows = process.platform === 'win32';
function pipePathFor(tag: string): string {
    const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return isWindows
        ? `\\\\.\\pipe\\cno-net-${tag}-${unique}`
        : join(tmpdir(), `cno-net-${tag}-${unique}.sock`);
}
function unlinkPipe(pipePath: string): void {
    // Named pipes are kernel objects, removed with the last handle.
    if (isWindows) return;
    try { rmSync(pipePath); } catch { /* already gone */ }
}

// --- 1. readyState is open on connect --------------------------------------

Deno.test({ name: 'net: Socket readyState is open after connect', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.end());
    await withServer(server, async (port) => {
        const state = await new Promise<string>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            sock.on('connect', () => resolve(sock.readyState));
            sock.on('error', reject);
        });
        strictEqual(state, 'open', 'readyState must be open after connect');
    });
});

// --- 2. connect to refused port emits 'error' with ECONNREFUSED -------------

Deno.test({ name: 'net: refused connection emits ECONNREFUSED before close', timeout: 10000 }, async () => {
    // Bind a server, grab a port, close it, then connect -> guaranteed refuse.
    const probe = net.createServer();
    await listen(probe);
    const addr = tcpAddress(probe);
    const port = addr.port;
    await close(probe);

    const result = await new Promise<{ code: string; events: string[] }>((resolve, reject) => {
        const socket = net.createConnection(port, '127.0.0.1');
        const events: string[] = [];
        let code = '';
        socket.once('error', (error: Error & { code?: string }) => {
            code = error.code ?? '';
            events.push('error');
        });
        socket.once('connect', () => reject(new Error('unexpected connect')));
        socket.once('close', () => {
            events.push('close');
            resolve({ code, events });
        });
    });
    strictEqual(result.code, 'ECONNREFUSED');
    deepStrictEqual(result.events, ['error', 'close']);
});

// --- 3. bytesWritten accumulates and write callback precedes end -----------

Deno.test({ name: 'net: bytesWritten accumulates and write callback precedes end', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.resume());
    await withServer(server, async (port) => {
        let socket: net.Socket | undefined;
        try {
            const result = await withTimeout(new Promise<{ written: number; fired: boolean }>((resolve, reject) => {
                const sock = socket = net.connect(port, '127.0.0.1', () => {
                    let fired = false;
                    sock.write('aaaa', () => { fired = true; });
                    sock.write('bbbb');
                    sock.write('cccc');
                    sock.end(() => resolve({ written: sock.bytesWritten, fired }));
                });
                sock.on('error', reject);
            }), 3000, 'socket writes did not finish');
            strictEqual(result.written, 12, `expected 12 bytesWritten, got ${result.written}`);
            ok(result.fired, 'write callback must fire');
        } finally {
            socket?.destroy();
        }
    });
});

// --- 5. socket.end(data) sends data then closes gracefully ------------------

Deno.test({ name: 'net: socket.end(data) sends final data then closes', timeout: 10000 }, async () => {
    const server = net.createServer((s) => {
        let buf = '';
        s.on('data', (d) => (buf += d.toString()));
        s.on('end', () => {
            strictEqual(buf, 'final');
            s.end();
        });
    });
    await withServer(server, async (port) => {
        let socket: net.Socket | undefined;
        try {
            await withTimeout(new Promise<void>((resolve, reject) => {
                const sock = socket = net.connect(port, '127.0.0.1', () => {
                    sock.end('final', () => resolve());
                });
                sock.on('error', reject);
            }), 3000, 'socket.end(data) did not finish');
        } finally {
            socket?.destroy();
        }
    });
});

// --- 6. socket.destroy() transitions readyState to closed ------------------

Deno.test({ name: 'net: socket.destroy sets destroyed and closes', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.resume());
    await withServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1', () => {
                sock.destroy();
                ok(sock.destroyed, 'destroyed must be true after destroy()');
                strictEqual(sock.readyState, 'closed', `expected closed, got ${sock.readyState}`);
                resolve();
            });
            sock.on('error', () => {}); // destroy may surface an error; ignore
            sock.on('close', () => resolve());
        });
    });
});

// --- 7. connectListener argument attaches once ------------------------------

Deno.test({ name: 'net: connect factories share their alias and listener behavior', timeout: 10000 }, async () => {
    strictEqual(net.createConnection, net.connect);
    const server = net.createServer((s) => s.end());
    await withServer(server, async (port) => {
        for (const factory of [net.connect, net.createConnection]) {
            for (const form of ['port', 'options'] as const) {
                const count = await new Promise<number>((resolve, reject) => {
                    let calls = 0;
                    const connected = () => { calls++; };
                    const sock = form === 'port'
                        ? factory(port, '127.0.0.1', connected)
                        : factory({ port, host: '127.0.0.1' }, connected);
                    sock.on('error', reject);
                    sock.on('close', () => resolve(calls));
                });
                strictEqual(count, 1, `${form} connectListener must fire exactly once`);
            }
        }
    });
});

Deno.test({ name: 'net: Unix pipe server supports ref unref and close', timeout: 10000 }, async () => {
    const pipePath = pipePathFor('unref');
    const server = net.createServer();
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(pipePath, () => resolve());
        });
        strictEqual(server.address(), pipePath, 'pipe address() is the bare path string');
        strictEqual(server.unref(), server);
        strictEqual(server.ref(), server);
        await close(server);
    } finally {
        unlinkPipe(pipePath);
    }
});

Deno.test({ name: 'net: Unix pipe socket unref allows process exit', timeout: 10000 }, async () => {
    const source = `
        import net from 'node:net';
        import { tmpdir } from 'node:os';
        import { join } from 'node:path';

        const pipePath = process.platform === 'win32'
            ? \`\\\\\\\\.\\\\pipe\\\\cno-net-pipe-unref-\${process.pid}\`
            : join(tmpdir(), \`cno-net-pipe-unref-\${process.pid}.sock\`);
        const server = net.createServer((socket) => socket.unref());
        server.listen(pipePath, () => {
            server.unref();
            const client = net.createConnection(pipePath, () => {
                process.stdout.write('connected');
            });
            client.on('error', (error) => {
                process.stderr.write(String(error?.code ?? error));
                process.exitCode = 1;
            });
            client.unref();
        });
    `;
    const child = new Deno.Command(Deno.execPath().replace(/ \\(deleted\\)$/, ''), {
        args: ['eval', source],
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    const timeoutId = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
    }, 3000);

    const output = await child.output();
    clearTimeout(timeoutId);

    const stdout = new TextDecoder().decode(output.stdout);
    const stderr = new TextDecoder().decode(output.stderr);
    strictEqual(output.success, true, `child should exit after unref; stdout=${stdout} stderr=${stderr}`);
    strictEqual(stdout, 'connected');
});

Deno.test({ name: 'net: socket readable event supports read() consumption', timeout: 10000 }, async () => {
    const server = net.createServer((s) => {
        s.end('readable-data');
    });
    await withServer(server, async (port) => {
        const body = await new Promise<string>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            const chunks: Buffer[] = [];
            sock.on('readable', () => {
                let chunk: Buffer | null;
                while ((chunk = sock.read() as Buffer | null) !== null) {
                    chunks.push(chunk);
                }
            });
            sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            sock.on('error', reject);
        });
        strictEqual(body, 'readable-data');
    });
});

Deno.test({ name: 'net: socket timeout does not keep an unconnected socket alive', timeout: 10000 }, async () => {
    const child = new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
        args: ['--no-lock', 'eval', "import { Socket } from 'node:net'; new Socket().setTimeout(60_000);"],
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    let timedOut = false;
    const timeout = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* The child may have exited. */ }
    }, 1500);
    const output = await child.output();
    clearTimeout(timeout);

    strictEqual(output.success, true, new TextDecoder().decode(output.stderr));
    strictEqual(timedOut, false, 'Socket#setTimeout kept the child process alive');

    const server = net.createServer((socket) => socket.resume());
    await withServer(server, async (port) => {
        const timedOut = await new Promise<boolean>((resolve, reject) => {
            const socket = new net.Socket();
            socket.once('error', reject);
            socket.once('timeout', () => {
                socket.destroy();
                resolve(true);
            });
            socket.once('connect', () => socket.setTimeout(50));
            socket.connect(port, '127.0.0.1');
        });
        strictEqual(timedOut, true, 'an unref timer must still fire while the socket is referenced');
    });
});

Deno.test({ name: 'net: readable data survives a read() deferred past EOF', timeout: 10000 }, async () => {
    // The socket's EOF handler clears `socket.readable` right after push(null).
    // Duplex.read() used to refuse to hand back already-buffered chunks once
    // that flag was false, so a consumer that read on a later macrotask than
    // the 'readable' emit saw an empty body and never got 'end' — silent data
    // loss with no error anywhere.
    const server = net.createServer((s) => {
        s.end('deferred-payload');
    });
    await withServer(server, async (port) => {
        const result = await new Promise<{ body: string; ended: boolean }>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            const chunks: Buffer[] = [];
            let ended = false;
            let deferred = false;
            sock.on('readable', () => {
                if (!deferred) {
                    // Deliberately do not read now — read on a later macrotask.
                    deferred = true;
                    setTimeout(() => {
                        let chunk: Buffer | null;
                        while ((chunk = sock.read() as Buffer | null) !== null) chunks.push(chunk);
                    }, 30);
                    return;
                }
                let chunk: Buffer | null;
                while ((chunk = sock.read() as Buffer | null) !== null) chunks.push(chunk);
            });
            sock.on('end', () => { ended = true; });
            sock.on('close', () => resolve({ body: Buffer.concat(chunks).toString('utf8'), ended }));
            sock.on('error', reject);
        });

        strictEqual(result.body, 'deferred-payload');
        ok(result.ended, "'end' must fire once the buffer drains");
    });
});

// --- 8. server maxConnections drops excess ---------------------------------

Deno.test({ name: 'net: server.maxConnections limits accepted sockets', timeout: 10000 }, async () => {
    const server = net.createServer();
    server.maxConnections = 1;
    let accepted = 0;
    let dropped = 0;
    let resolveAccepted!: () => void;
    let resolveDropped!: () => void;
    const acceptedEvent = new Promise<void>((resolve) => { resolveAccepted = resolve; });
    const droppedEvent = new Promise<void>((resolve) => { resolveDropped = resolve; });
    server.on('connection', (s) => { accepted++; s.resume(); resolveAccepted(); });
    server.on('drop', () => { dropped++; resolveDropped(); });
    await withServer(server, async (port) => {
        const clients = [net.connect(port, '127.0.0.1'), net.connect(port, '127.0.0.1')];
        for (const client of clients) client.on('error', () => {});
        const closed = clients.map((client) => new Promise<void>((resolve) => client.once('close', () => resolve())));
        try {
            await withTimeout(Promise.all([acceptedEvent, droppedEvent]), 3000, 'connection/drop events did not arrive');
            strictEqual(accepted, 1, 'only one connection should be accepted');
            strictEqual(dropped, 1, 'the excess connection should emit drop');
        } finally {
            for (const client of clients) client.destroy();
            await withTimeout(Promise.all(closed), 3000, 'client sockets did not close');
        }
    });
});

// --- 9. socket.bytesRead counts received bytes -----------------------------

Deno.test({ name: 'net: socket.bytesRead counts received bytes', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.end('hello-world'));
    await withServer(server, async (port) => {
        const n = await new Promise<number>((resolve, reject) => {
            const sock = net.connect(port, '127.0.0.1');
            sock.resume();
            sock.on('close', () => resolve(sock.bytesRead));
            sock.on('error', reject);
        });
        strictEqual(n, 11, `expected 11 bytesRead, got ${n}`);
    });
});

// --- 10. socket.connect with options object ---------------------------------

Deno.test({ name: 'net: socket.connect({ port, host }) object form works', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.end());
    await withServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            const sock = new net.Socket();
            sock.connect({ port, host: '127.0.0.1' }, () => {
                strictEqual(sock.readyState, 'open');
                sock.end();
            });
            sock.on('error', reject);
            sock.on('close', () => resolve());
        });
    });
});

Deno.test({ name: 'net upstream: connection event receives the accepted socket', timeout: 10000 }, async () => {
    const server = net.createServer();
    const accepted = new Promise<void>((resolve, reject) => {
        server.once('connection', (socket) => {
            try {
                ok(socket instanceof net.Socket);
                strictEqual(socket.remoteFamily, 'IPv4');
                socket.end();
                resolve();
            } catch (error) {
                reject(error);
            }
        });
        server.once('error', reject);
    });

    await withServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            const socket = net.createConnection(port, '127.0.0.1');
            socket.on('end', resolve);
            socket.on('error', reject);
        });
        await accepted;
    });
});

Deno.test({ name: 'net upstream: server can listen on the same port after close', timeout: 10000 }, async () => {
    const server = net.createServer();
    await listen(server);
    const addr = tcpAddress(server);
    const { port } = addr;

    await close(server);
    await listen(server, port);
    await close(server);
});

Deno.test({ name: 'net upstream: concurrent sockets do not share read buffers', timeout: 10000 }, async () => {
    const socketCount = 6;
    const serverSocketsClosed: Array<Promise<void>> = [];
    const server = net.createServer((socket) => {
        serverSocketsClosed.push(new Promise((resolve) => socket.once('close', resolve)));
        socket.on('data', (data) => {
            socket.write(data);
        });
    });

    await listen(server);
    try {
        const addr = tcpAddress(server);

        const clients = Array.from({ length: socketCount }, (_, index) => {
            const socket = net.createConnection(addr.port, '127.0.0.1');
            const expected = `${index}`.repeat(3);
            const events: string[] = [];

            const done = new Promise<string[]>((resolve, reject) => {
                socket.on('data', (data) => {
                    events.push(data.toString());
                    if (events.length === 1) socket.write(expected);
                    if (events.length === 2) {
                        socket.end();
                        resolve(events);
                    }
                });
                socket.on('error', reject);
            });

            return { socket, expected, done };
        });

        for (const client of clients) {
            client.socket.write(client.expected);
        }

        const results = await Promise.all(clients.map((client) => client.done));
        for (let i = 0; i < socketCount; i++) {
            strictEqual(results[i].join(','), `${clients[i].expected},${clients[i].expected}`);
        }
    } finally {
        for (const promise of serverSocketsClosed) await promise;
        await close(server);
    }
});

Deno.test({ name: 'net: bidirectional pipe closes after short response', timeout: 10000 }, async () => {
    const backend = net.createServer((socket) => {
        socket.once('data', (data) => socket.end(`echo:${data.toString()}`));
    });
    await listen(backend);

    let completed = 0;
    let resolvePipeDone: () => void = () => {};
    const pipeDone = new Promise<void>((resolve) => {
        resolvePipeDone = resolve;
    });
    const finishAfterEnd = (socket: net.Socket) => {
        socket.end(() => {
            completed++;
            resolvePipeDone();
        });
    };
    const proxy = net.createServer((client) => {
        const upstream = net.createConnection(tcpAddress(backend).port, '127.0.0.1');
        upstream.once('connect', () => {
            client.pipe(upstream);
            upstream.pipe(client);
            upstream.once('close', () => finishAfterEnd(client));
            client.once('close', () => finishAfterEnd(upstream));
        });
    });
    await listen(proxy);

    try {
        const port = tcpAddress(proxy).port;
        const body = await new Promise<string>((resolve, reject) => {
            const socket = net.createConnection(port, '127.0.0.1');
            const chunks: Buffer[] = [];
            socket.on('connect', () => socket.write('x'));
            socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            socket.on('error', reject);
        });
        strictEqual(body, 'echo:x');
        await pipeDone;
        strictEqual(completed, 1);
    } finally {
        await close(proxy);
        await close(backend);
    }
});

Deno.test({ name: 'net: family defaults and overrides control lookup and address fallback', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => socket.end());
    await listen(server);
    const originalFamily = net.getDefaultAutoSelectFamily();
    const originalTimeout = net.getDefaultAutoSelectFamilyAttemptTimeout();
    try {
        const address = tcpAddress(server);
        strictEqual(originalFamily, true);
        strictEqual(originalTimeout, 250);
        net.setDefaultAutoSelectFamilyAttemptTimeout(1);
        strictEqual(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10);
        throws(() => net.setDefaultAutoSelectFamily(1 as unknown as boolean), { code: 'ERR_INVALID_ARG_TYPE' });
        throws(() => net.setDefaultAutoSelectFamilyAttemptTimeout('20' as unknown as number), { code: 'ERR_INVALID_ARG_TYPE' });
        for (const timeout of [0, 1.5, NaN, 2147483648]) {
            throws(() => net.setDefaultAutoSelectFamilyAttemptTimeout(timeout), { code: 'ERR_OUT_OF_RANGE' });
        }
        strictEqual(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10);
        net.setDefaultAutoSelectFamilyAttemptTimeout(100);

        const candidates = [
            { address: '::1', family: 6 },
            { address: '127.0.0.1', family: 4 },
        ];
        const attempted = ['::1', '127.0.0.1'];
        const cases: Array<{ defaultFamily: boolean; options: Partial<net.TcpSocketConnectOpts>; all: boolean }> = [
            { defaultFamily: false, options: {}, all: false },
            { defaultFamily: false, options: { autoSelectFamily: true }, all: true },
            { defaultFamily: true, options: { autoSelectFamily: false }, all: false },
            { defaultFamily: true, options: { family: 4 }, all: false },
            { defaultFamily: true, options: { localAddress: '127.0.0.1' }, all: false },
            { defaultFamily: true, options: {}, all: true },
        ];
        for (const scenario of cases) {
            net.setDefaultAutoSelectFamily(scenario.defaultFamily);
            const events: string[] = [];
            const attempts: string[] = [];
            const failures: string[] = [];
            let lookupCalls = 0;

            await new Promise<void>((resolve, reject) => {
                const socket = net.createConnection({
                    ...scenario.options,
                    port: address.port,
                    host: 'virtual.test',
                    lookup(_hostname, options, callback) {
                        lookupCalls++;
                        strictEqual(options.family, scenario.options.family ?? 0);
                        strictEqual(options.all, scenario.all ? true : undefined);
                        queueMicrotask(() => {
                            if (scenario.all) callback(null, candidates);
                            else callback(null, '127.0.0.1', 4);
                        });
                    },
                });
                socket.on('lookup', (_error, resolved, family, hostname) => {
                    events.push('lookup');
                    ok(candidates.some(candidate => candidate.address === resolved && candidate.family === family));
                    strictEqual(hostname, 'virtual.test');
                });
                socket.on('connectionAttempt', (resolved, port) => {
                    strictEqual(port, address.port);
                    attempts.push(resolved);
                });
                socket.on('connectionAttemptFailed', (resolved, port, _family, error) => {
                    strictEqual(port, address.port);
                    ok(error.code);
                    failures.push(resolved);
                });
                socket.on('connect', () => {
                    events.push('connect');
                    deepStrictEqual(socket.autoSelectFamilyAttemptedAddresses, scenario.all
                        ? attempted.map(ip => `${ip}:${address.port}`)
                        : undefined);
                });
                socket.on('ready', () => events.push('ready'));
                socket.on('close', () => resolve());
                socket.on('error', reject);
            });

            strictEqual(lookupCalls, 1);
            deepStrictEqual(attempts, scenario.all ? attempted : ['127.0.0.1']);
            deepStrictEqual(failures, scenario.all ? attempted.slice(0, -1) : []);
            deepStrictEqual(events, [...Array(scenario.all ? candidates.length : 1).fill('lookup'), 'connect', 'ready']);
        }

        let refusedV6: dgram.Socket | undefined;
        let refusedPort = 0;
        for (let attempt = 0; attempt < 5; attempt++) {
            const candidate = dgram.createSocket({ type: 'udp6', ipv6Only: true });
            try {
                await new Promise<void>((resolve, reject) => {
                    candidate.once('error', reject);
                    candidate.bind({ port: 0, address: '::1' }, resolve);
                });
            } catch (error) {
                try { candidate.close(); } catch { /* not bound */ }
                throw error;
            }
            const candidatePort = (candidate.address() as net.AddressInfo).port;
            if (candidatePort !== address.port) {
                refusedV6 = candidate;
                refusedPort = candidatePort;
                break;
            }
            await new Promise<void>(resolve => candidate.close(() => resolve()));
        }
        if (!refusedV6) throw new Error('could not reserve a distinct UDP port for refused TCP attempts');
        const refusedV4 = dgram.createSocket('udp4');
        try {
            await new Promise<void>((resolve, reject) => {
                refusedV4.once('error', reject);
                refusedV4.bind({ port: refusedPort, address: '127.0.0.1' }, resolve);
            });
            await new Promise<void>((resolve, reject) => {
                const socket = net.createConnection({
                    host: 'refused.test',
                    port: refusedPort,
                    lookup(_hostname, _options, callback) {
                        queueMicrotask(() => callback(null, candidates.slice(0, 2)));
                    },
                });
                let errorCount = 0;
                let seenError: (AggregateError & { code?: string }) | undefined;
                socket.on('connect', () => reject(new Error('unexpected connection')));
                socket.on('error', (error: AggregateError & { code?: string }) => {
                    errorCount++;
                    seenError = error;
                });
                socket.on('close', () => {
                    try {
                        strictEqual(errorCount, 1);
                        ok(seenError instanceof AggregateError);
                        strictEqual(seenError.code, 'ECONNREFUSED');
                        deepStrictEqual(seenError.errors.map(failure => [failure.code, failure.address, failure.port]), [
                            ['ECONNREFUSED', '::1', refusedPort],
                            ['ECONNREFUSED', '127.0.0.1', refusedPort],
                        ]);
                        resolve();
                    } catch (error) {
                        reject(error);
                    }
                });
            });
        } finally {
            await Promise.all([refusedV6, refusedV4].map(socket => new Promise<void>(resolve => {
                try { socket.close(() => resolve()); } catch { resolve(); }
            })));
        }
    } finally {
        net.setDefaultAutoSelectFamily(originalFamily);
        net.setDefaultAutoSelectFamilyAttemptTimeout(originalTimeout);
        await close(server);
    }
});

Deno.test({ name: 'net: localAddress binds the client socket', timeout: 10000 }, async () => {
    let remoteAddress = '';
    const server = net.createServer((socket) => {
        remoteAddress = socket.remoteAddress ?? '';
        socket.end();
    });
    await withServer(server, async (port) => {
        await new Promise<void>((resolve, reject) => {
            const socket = net.createConnection({
                port,
                host: '127.0.0.1',
                localAddress: '127.0.0.1',
            });
            socket.on('connect', () => strictEqual(socket.localAddress, '127.0.0.1'));
            socket.on('close', resolve);
            socket.on('error', reject);
        });
        strictEqual(remoteAddress, '127.0.0.1');
    });
});

Deno.test({ name: 'net: server.close waits for active sockets without destroying them', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => socket.resume());
    await listen(server);
    const address = tcpAddress(server);

    const client = net.createConnection(address.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
    });

    let closed = false;
    const closePromise = new Promise<void>((resolve, reject) => {
        server.close((error) => {
            if (error) reject(error);
            else {
                closed = true;
                resolve();
            }
        });
    });
    strictEqual(server.listening, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    strictEqual(closed, false);
    strictEqual(client.destroyed, false);

    client.end();
    await closePromise;
});

Deno.test({ name: 'net: object path form connects to Unix sockets', timeout: 10000 }, async () => {
    const pipePath = pipePathFor('object-path');
    const server = net.createServer((socket) => socket.end('ok'));
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen({ path: pipePath }, resolve);
        });
        const body = await new Promise<string>((resolve, reject) => {
            const chunks: Buffer[] = [];
            const socket = net.createConnection({ path: pipePath });
            socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            socket.on('end', () => resolve(Buffer.concat(chunks).toString()));
            socket.on('error', reject);
        });
        strictEqual(body, 'ok');
    } finally {
        await close(server);
        unlinkPipe(pipePath);
    }
});

Deno.test('net: IP validators and SocketAddress reject malformed input', () => {
    for (const address of ['0.0.0.0', '9.10.99.100', '199.200.249.250', '255.255.255.255']) {
        strictEqual(net.isIPv4(address), true, address);
        strictEqual(net.isIP(address), 4, address);
    }
    for (const address of ['01.2.3.4', '256.0.0.1', '1.2.3', '1.2.3.4.5', '1..3.4',
        '1.2.3.4\n', '1.2.3.4\r', '1.2.3.4\r\n', '1.2.3.4\u2028', '1.2.3.4\u2029']) {
        strictEqual(net.isIPv4(address), false, JSON.stringify(address));
        strictEqual(net.isIP(address), 0, JSON.stringify(address));
    }
    const noCoercion = { [Symbol.toPrimitive]() { throw new Error('must not coerce an IP address'); } };
    for (const address of [new String('1.2.3.4'), noCoercion]) {
        strictEqual(Reflect.apply(net.isIPv4, net, [address]), false);
        strictEqual(Reflect.apply(net.isIP, net, [address]), 0);
    }
    strictEqual(net.isIPv6('1:2:3'), false);
    strictEqual(net.isIPv6('1::2::3'), false);
    strictEqual(net.isIPv6('192.0.2.1::'), false);
    strictEqual(net.isIPv6('192.0.2.1::1'), false);
    strictEqual(net.isIPv6('::ffff:192.0.2.1'), true);
    strictEqual(net.isIPv6('fe80::1%eth0'), true);
    throws(() => new net.SocketAddress({ address: '::1', family: 'ipv4' }));
    throws(() => new net.SocketAddress({ address: '127.0.0.1', family: 'ipv6' }));
});

Deno.test('net: SocketAddress defaults and normalizes constructor fields', () => {
    const SocketAddress = net.SocketAddress as new (options?: unknown) => net.SocketAddress;
    const defaults = { address: '127.0.0.1', port: 0, family: 'ipv4', flowlabel: 0 };
    const cases = [
        { options: void 0, expected: defaults },
        { options: {}, expected: defaults },
        {
            options: { address: void 0, port: void 0, family: void 0, flowlabel: void 0 },
            expected: defaults,
        },
        { options: { family: 'ipv6' }, expected: { address: '::', port: 0, family: 'ipv6', flowlabel: 0 } },
        { options: { family: 'IPV6' }, expected: { address: '::', port: 0, family: 'ipv6', flowlabel: 0 } },
        {
            options: { address: '127.0.0.1', family: 'IPv4', port: '123', flowlabel: 12 },
            expected: { address: '127.0.0.1', port: 123, family: 'ipv4', flowlabel: 0 },
        },
        {
            options: { address: '127.0.0.1', family: 'IPV4', port: 123 },
            expected: { address: '127.0.0.1', port: 123, family: 'ipv4', flowlabel: 0 },
        },
        {
            options: { address: '::1', family: 'IPv6', port: '65535', flowlabel: 0xfffff },
            expected: { address: '::1', port: 65535, family: 'ipv6', flowlabel: 0xfffff },
        },
        {
            options: { address: '0:0:0:0:0:0:0:1', family: 'ipv6' },
            expected: { address: '::1', port: 0, family: 'ipv6', flowlabel: 0 },
        },
        {
            options: { address: '::ffff:c000:201', family: 'ipv6' },
            expected: { address: '::ffff:192.0.2.1', port: 0, family: 'ipv6', flowlabel: 0 },
        },
        {
            options: { address: '::c000:201', family: 'ipv6' },
            expected: { address: '::192.0.2.1', port: 0, family: 'ipv6', flowlabel: 0 },
        },
        {
            options: { address: 'fe80:0:0:0:0:0:0:1%lo', family: 'ipv6' },
            expected: { address: 'fe80::1', port: 0, family: 'ipv6', flowlabel: 0 },
        },
        {
            options: { address: '::2', family: 'ipv6' },
            expected: { address: '::2', port: 0, family: 'ipv6', flowlabel: 0 },
        },
        {
            options: { address: '::0.0.1.0', family: 'ipv6' },
            expected: { address: '::100', port: 0, family: 'ipv6', flowlabel: 0 },
        },
    ];
    for (const { options, expected } of cases) {
        const address = new SocketAddress(options);
        deepStrictEqual({
            address: address.address,
            port: address.port,
            family: address.family,
            flowlabel: address.flowlabel,
        }, expected);
    }
});

Deno.test('net: SocketAddress rejects invalid options and explicit null fields', () => {
    const SocketAddress = net.SocketAddress as new (options?: unknown) => net.SocketAddress;
    for (const options of [null, 1, '127.0.0.1', false, () => {}, []]) {
        throws(() => new SocketAddress(options), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
    }
    const cases = [
        { options: { family: null }, name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' },
        { options: { address: null }, name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' },
        { options: { port: null }, name: 'RangeError', code: 'ERR_SOCKET_BAD_PORT' },
        { options: { flowlabel: null }, name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' },
        { options: { family: 'IPV4' }, name: 'Error', code: 'ERR_INVALID_ADDRESS' },
    ];
    for (const { options, name, code } of cases) {
        throws(() => new SocketAddress(options), { name, code });
    }
});

Deno.test('net: SocketAddress snapshots options before validating them', () => {
    const SocketAddress = net.SocketAddress as new (options?: unknown) => net.SocketAddress;
    const accessorError = new Error('SocketAddress flowlabel accessor');
    for (const failInAccessor of [false, true]) {
        const reads: string[] = [];
        const options = {
            get family() {
                reads.push('family');
                return failInAccessor ? null : 'ipv6';
            },
            get address() {
                reads.push('address');
                return failInAccessor ? null : '::1';
            },
            get port() {
                reads.push('port');
                return failInAccessor ? -1 : 123;
            },
            get flowlabel() {
                reads.push('flowlabel');
                if (failInAccessor) throw accessorError;
                return 12;
            },
        };
        if (failInAccessor) {
            throws(() => new SocketAddress(options), (error) => error === accessorError);
        } else {
            const address = new SocketAddress(options);
            strictEqual(address.address, '::1');
            strictEqual(address.port, 123);
            strictEqual(address.family, 'ipv6');
            strictEqual(address.flowlabel, 12);
        }
        deepStrictEqual(reads, ['family', 'address', 'port', 'flowlabel']);
    }
});
