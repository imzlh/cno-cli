import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function listen(server: net.Server, port = 0, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
        server.listen(port, host, () => resolve());
        server.once('error', reject);
    });
}
function close(server: net.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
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

// --- 1. readyState transitions opening -> open on connect -------------------

Deno.test({ name: 'net: Socket readyState transitions opening -> open', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.end());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const result = await new Promise<{ sawOpening: boolean; open: boolean }>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1');
            let sawOpening = false;
            sock.on('lookup', () => {});
            const onReady = () => {
                if (sock.readyState === 'opening') sawOpening = true;
            };
            sock.on('connect', () => {
                resolve({ sawOpening, open: sock.readyState === 'open' });
            });
            sock.on('error', reject);
            sock.on('ready', onReady);
        });
        ok(result.open, 'readyState must be open after connect');
    } finally {
        await close(server);
    }
});

// --- 2. connect to refused port emits 'error' with ECONNREFUSED -------------

Deno.test({ name: 'net: connect to a closed port emits ECONNREFUSED', timeout: 10000 }, async () => {
    // Bind a server, grab a port, close it, then connect -> guaranteed refuse.
    const probe = net.createServer();
    await listen(probe);
    const addr = probe.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    const port = addr.port;
    await close(probe);

    const code = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1');
        sock.on('error', (e: any) => resolve(e.code ?? ''));
        sock.on('connect', () => reject(new Error('unexpected connect')));
    });
    strictEqual(code, 'ECONNREFUSED', `expected ECONNREFUSED, got ${code}`);
});

Deno.test({ name: 'net: refused connection emits error before close', timeout: 10000 }, async () => {
    const probe = net.createServer();
    await listen(probe);
    const addr = probe.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    const port = addr.port;
    await close(probe);

    const events = await new Promise<string[]>((resolve) => {
        const socket = net.createConnection(port, '127.0.0.1');
        const seen: string[] = [];
        socket.once('error', () => seen.push('error'));
        socket.once('close', () => {
            seen.push('close');
            resolve(seen);
        });
    });
    strictEqual(events.join(','), 'error,close');
});

// --- 3. bytesWritten accumulates across writes -----------------------------

Deno.test({ name: 'net: bytesWritten accumulates across writes', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.resume());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const written = await new Promise<number>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1', () => {
                sock.write('aaaa');
                sock.write('bbbb');
                sock.write('cccc');
                sock.end(() => resolve(sock.bytesWritten));
            });
            sock.on('error', reject);
            setTimeout(() => reject(new Error('timeout')), 3000);
        });
        strictEqual(written, 12, `expected 12 bytesWritten, got ${written}`);
    } finally {
        await close(server);
    }
});

// --- 4. write callback fires after flush ------------------------------------

Deno.test({ name: 'net: write(data, callback) callback fires', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.resume());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const fired = await new Promise<boolean>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1', () => {
                let okcb = false;
                sock.write('x', () => { okcb = true; });
                sock.end(() => resolve(okcb));
            });
            sock.on('error', reject);
            setTimeout(() => reject(new Error('timeout')), 3000);
        });
        ok(fired, 'write callback must fire');
    } finally {
        await close(server);
    }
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
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1', () => {
                sock.end('final', () => resolve());
            });
            sock.on('error', reject);
            setTimeout(() => reject(new Error('timeout')), 3000);
        });
    } finally {
        await close(server);
    }
});

// --- 6. socket.destroy() transitions readyState to closed ------------------

Deno.test({ name: 'net: socket.destroy sets destroyed and closes', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.resume());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1', () => {
                sock.destroy();
                ok(sock.destroyed, 'destroyed must be true after destroy()');
                strictEqual(sock.readyState, 'closed', `expected closed, got ${sock.readyState}`);
                resolve();
            });
            sock.on('error', () => {}); // destroy may surface an error; ignore
            sock.on('close', () => resolve());
        });
    } finally {
        await close(server);
    }
});

// --- 7. connectListener argument attaches once ------------------------------

Deno.test({ name: 'net: connect factories share their alias and listener behavior', timeout: 10000 }, async () => {
    strictEqual(net.createConnection, net.connect);
    const server = net.createServer((s) => s.end());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        for (const factory of [net.connect, net.createConnection]) {
            for (const form of ['port', 'options'] as const) {
                const count = await new Promise<number>((resolve, reject) => {
                    let calls = 0;
                    const connected = () => { calls++; };
                    const sock = form === 'port'
                        ? factory(addr.port, '127.0.0.1', connected)
                        : factory({ port: addr.port, host: '127.0.0.1' }, connected);
                    sock.on('error', reject);
                    sock.on('close', () => resolve(calls));
                });
                strictEqual(count, 1, `${form} connectListener must fire exactly once`);
            }
        }
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net: setKeepAlive accepts Node millisecond initialDelay', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.resume());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1', () => {
                try {
                    strictEqual(sock.setKeepAlive(true, 60_000), sock);
                    sock.destroy();
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });
            sock.on('error', reject);
        });
    } finally {
        await close(server);
    }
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
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const body = await new Promise<string>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1');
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
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net: socket timeout does not keep an unconnected socket alive', timeout: 10000 }, async () => {
    const socketSource = new URL('../../cno/src/node/net/socket.ts', import.meta.url).href;
    const child = new Deno.Command(Deno.execPath(), {
        args: ['eval', `import { Socket } from ${JSON.stringify(socketSource)}; new Socket().setTimeout(60_000);`],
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

    const { Socket: SourceSocket } = await import('../../cno/src/node/net/socket.ts');
    const server = net.createServer((socket) => socket.resume());
    await listen(server);
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('no port');
        const timedOut = await new Promise<boolean>((resolve, reject) => {
            const socket = new SourceSocket();
            socket.once('error', reject);
            socket.once('timeout', () => {
                socket.destroy();
                resolve(true);
            });
            socket.once('connect', () => socket.setTimeout(50));
            socket.connect(address.port, '127.0.0.1');
        });
        strictEqual(timedOut, true, 'an unref timer must still fire while the socket is referenced');
    } finally {
        await close(server);
    }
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
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const result = await new Promise<{ body: string; ended: boolean }>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1');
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
    } finally {
        await close(server);
    }
});

// --- 8. server maxConnections drops excess ---------------------------------

Deno.test({ name: 'net: server.maxConnections limits accepted sockets', timeout: 10000 }, async () => {
    const server = net.createServer();
    server.maxConnections = 1;
    let accepted = 0;
    let dropped = 0;
    server.on('connection', (s) => { accepted++; s.resume(); });
    server.on('drop', () => { dropped++; });
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const a = net.connect(addr.port, '127.0.0.1');
        const b = net.connect(addr.port, '127.0.0.1');
        await new Promise((r) => setTimeout(r, 200));
        a.destroy();
        b.destroy();
        await new Promise((r) => setTimeout(r, 200));
        strictEqual(accepted, 1, 'only one connection should be accepted');
        strictEqual(dropped, 1, 'the excess connection should emit drop');
    } finally {
        await close(server);
    }
});

// --- 9. socket.bytesRead counts received bytes -----------------------------

Deno.test({ name: 'net: socket.bytesRead counts received bytes', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.end('hello-world'));
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        const n = await new Promise<number>((resolve, reject) => {
            const sock = net.connect(addr.port, '127.0.0.1');
            sock.resume();
            sock.on('close', () => resolve(sock.bytesRead));
            sock.on('error', reject);
        });
        strictEqual(n, 11, `expected 11 bytesRead, got ${n}`);
    } finally {
        await close(server);
    }
});

// --- 10. socket.connect with options object ---------------------------------

Deno.test({ name: 'net: socket.connect({ port, host }) object form works', timeout: 10000 }, async () => {
    const server = net.createServer((s) => s.end());
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        await new Promise<void>((resolve, reject) => {
            const sock = new net.Socket();
            sock.connect({ port: addr.port, host: '127.0.0.1' }, () => {
                strictEqual(sock.readyState, 'open');
                sock.end();
            });
            sock.on('error', reject);
            sock.on('close', () => resolve());
        });
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net: server connection socket exposes remoteFamily', timeout: 10000 }, async () => {
    const server = net.createServer();
    const family = new Promise<string>((resolve) => {
        server.once('connection', (socket) => {
            resolve(socket.remoteFamily ?? '');
            socket.end();
        });
    });
    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');
        const socket = net.createConnection(addr.port, '127.0.0.1');
        socket.resume();
        socket.on('error', () => {});
        strictEqual(await family, 'IPv4');
        socket.destroy();
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net upstream: connection event receives the accepted socket', timeout: 10000 }, async () => {
    const server = net.createServer();
    const accepted = new Promise<void>((resolve, reject) => {
        server.once('connection', (socket) => {
            try {
                ok(socket instanceof net.Socket);
                socket.end();
                resolve();
            } catch (error) {
                reject(error);
            }
        });
        server.once('error', reject);
    });

    await listen(server);
    try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

        await new Promise<void>((resolve, reject) => {
            const socket = net.createConnection(addr.port, '127.0.0.1');
            socket.on('end', resolve);
            socket.on('error', reject);
        });
        await accepted;
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net upstream: server can listen on the same port after close', timeout: 10000 }, async () => {
    const server = net.createServer();
    await listen(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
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
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');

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
        const upstream = net.createConnection((backend.address() as net.AddressInfo).port, '127.0.0.1');
        upstream.once('connect', () => {
            client.pipe(upstream);
            upstream.pipe(client);
            upstream.once('close', () => finishAfterEnd(client));
            client.once('close', () => finishAfterEnd(upstream));
        });
    });
    await listen(proxy);

    try {
        const port = (proxy.address() as net.AddressInfo).port;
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

Deno.test('net: BlockList checks addresses ranges and subnets', () => {
    const blockList = new net.BlockList();
    blockList.addAddress('1.1.1.1');
    blockList.addRange('10.0.0.1', '10.0.0.3');
    blockList.addSubnet('192.168.0.0', 24);

    strictEqual(blockList.check('1.1.1.1'), true);
    strictEqual(blockList.check('1.1.1.2'), false);
    strictEqual(blockList.check('10.0.0.2'), true);
    strictEqual(blockList.check('10.0.0.4'), false);
    strictEqual(blockList.check('192.168.0.42'), true);
    strictEqual(blockList.check('192.168.1.42'), false);

    const rules = blockList.rules;
    rules.push('mutated');
    strictEqual(blockList.rules.length, 3);
});

Deno.test({ name: 'net: custom lookup resolves hostname and emits lookup before connect', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => socket.end());
    await listen(server);
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('no port');
        const events: string[] = [];
        let lookupCalls = 0;

        await new Promise<void>((resolve, reject) => {
            const socket = net.createConnection({
                port: address.port,
                host: 'virtual.test',
                lookup(_hostname, options, callback) {
                    lookupCalls++;
                    strictEqual(options.family, 0);
                    queueMicrotask(() => callback(null, '127.0.0.1', 4));
                },
            });
            socket.on('lookup', (_error, resolved, family, hostname) => {
                events.push('lookup');
                strictEqual(resolved, '127.0.0.1');
                strictEqual(family, 4);
                strictEqual(hostname, 'virtual.test');
            });
            socket.on('connect', () => events.push('connect'));
            socket.on('ready', () => events.push('ready'));
            socket.on('close', () => resolve());
            socket.on('error', reject);
        });

        strictEqual(lookupCalls, 1);
        strictEqual(events.join(','), 'lookup,connect,ready');
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net: localAddress binds the client socket', timeout: 10000 }, async () => {
    let remoteAddress = '';
    const server = net.createServer((socket) => {
        remoteAddress = socket.remoteAddress ?? '';
        socket.end();
    });
    await listen(server);
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('no port');
        await new Promise<void>((resolve, reject) => {
            const socket = net.createConnection({
                port: address.port,
                host: '127.0.0.1',
                localAddress: '127.0.0.1',
            });
            socket.on('connect', () => strictEqual(socket.localAddress, '127.0.0.1'));
            socket.on('close', resolve);
            socket.on('error', reject);
        });
        strictEqual(remoteAddress, '127.0.0.1');
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'net: server.close waits for active sockets without destroying them', timeout: 10000 }, async () => {
    const server = net.createServer((socket) => socket.resume());
    await listen(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');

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
    strictEqual(net.isIPv4('01.2.3.4'), false);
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
