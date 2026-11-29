import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { connect, listen } from 'bun';

// Inner deadlines stay well below the enclosing test timeouts (AGENT.md).

async function until(condition: () => boolean, label: string, budgetMs = 3000): Promise<void> {
    const deadline = Date.now() + budgetMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`condition not met in time: ${label}`);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

const decode = (chunk: unknown): string => Buffer.from(chunk as Uint8Array).toString();

Deno.test({ name: 'bun.net: echo between Bun.listen and Bun.connect', timeout: 10000 }, async () => {
    let opened = 0;
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
            open() {
                opened++;
            },
            data(socket, chunk) {
                socket.write(chunk);
            },
        },
    });
    ok(listener.port > 0);
    strictEqual(listener.hostname, '127.0.0.1');

    let closed = false;
    const received: string[] = [];
    try {
        const socket = await connect({
            hostname: '127.0.0.1',
            port: listener.port,
            data: { tag: 'client' },
            socket: {
                binaryType: 'uint8array',
                open(sock) {
                    strictEqual(sock.data.tag, 'client');
                    strictEqual(sock.remoteAddress, '127.0.0.1');
                    strictEqual(sock.remotePort, listener.port);
                    strictEqual(sock.readyState, 1);
                    sock.write('ping');
                },
                data(_socket, chunk) {
                    received.push(decode(chunk));
                    if (received.length === 1) _socket.end();
                },
                close(sock) {
                    strictEqual(sock.readyState, -1);
                    closed = true;
                },
            },
        });
        await until(() => closed, 'client close');
        deepStrictEqual(received, ['ping']);
        ok(opened >= 1);
        strictEqual(socket.readyState, -1);
        strictEqual(socket.write('after close'), -1);
    } finally {
        listener.stop();
    }
});

Deno.test({ name: 'bun.net: Socket writes use intrinsic view brands and windows', timeout: 10000 }, async () => {
    const received: number[] = [];
    let serverEnded = false;
    let clientClosed = false;
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
            data(_socket, chunk) {
                received.push(...chunk as Uint8Array);
            },
            end() {
                serverEnded = true;
            },
        },
    });

    try {
        await connect({
            hostname: '127.0.0.1',
            port: listener.port,
            socket: {
                data() {},
                open(socket) {
                    const source = new Uint8Array([10, 11, 12, 13, 14, 15]);
                    const typed = new Uint8Array(source.buffer, 1, 2);
                    const data = new DataView(source.buffer, 3, 2);
                    const ending = new Uint8Array(new Uint8Array([20, 21, 22, 23]).buffer, 1, 2);
                    for (const view of [typed, data, ending]) {
                        for (const property of ['buffer', 'byteOffset', 'byteLength']) {
                            Object.defineProperty(view, property, {
                                get() { throw new Error(`shadowed ${property}`); },
                            });
                        }
                    }

                    const detached = new ArrayBuffer(4);
                    const detachedTyped = new Uint8Array(detached, 1, 2);
                    const detachedData = new DataView(detached, 1, 2);
                    structuredClone(detached, { transfer: [detached] });

                    const originalIsView = ArrayBuffer.isView;
                    try {
                        ArrayBuffer.isView = (() => { throw new Error('replacement called'); }) as typeof ArrayBuffer.isView;
                        strictEqual(socket.write(typed), 2);
                        strictEqual(socket.write(data), 2);
                        throws(() => socket.write(new Proxy(new Uint8Array([30]), {}) as never), TypeError);
                        throws(() => socket.write(new Proxy(new DataView(new ArrayBuffer(1)), {}) as never), TypeError);
                        strictEqual(socket.write(detachedTyped), 0);
                        strictEqual(socket.write(detachedData), 0);
                        strictEqual(socket.end(ending), 2);
                    } finally {
                        ArrayBuffer.isView = originalIsView;
                    }
                },
                close() {
                    clientClosed = true;
                },
            },
        });
        await until(() => serverEnded && clientClosed, 'intrinsic view writes close');
        deepStrictEqual(received, [11, 12, 13, 14, 21, 22]);
    } finally {
        listener.stop(true);
    }
});

Deno.test({ name: 'bun.net: binaryType controls data chunk shapes', timeout: 10000 }, async () => {
    for (const binaryType of ['arraybuffer', 'buffer', 'uint8array', undefined] as const) {
        const listener = listen({
            hostname: '127.0.0.1',
            port: 0,
            socket: { data(socket, chunk) { socket.write('x'); } },
        });
        let shape: string | undefined;
        let closed = false;
        try {
            await connect({
                hostname: '127.0.0.1',
                port: listener.port,
                socket: {
                    binaryType,
                    open(sock) {
                        sock.write('i');
                    },
                    data(_socket, chunk) {
                        shape = chunk instanceof ArrayBuffer
                            ? 'arraybuffer'
                            : Buffer.isBuffer(chunk)
                            ? 'buffer'
                            : chunk instanceof Uint8Array
                            ? 'uint8array'
                            : 'other';
                        _socket.end();
                    },
                    close() {
                        closed = true;
                    },
                },
            });
            await until(() => closed, `close for ${String(binaryType)}`);
            strictEqual(shape, binaryType ?? 'buffer');
        } finally {
            listener.stop();
        }
    }
});

Deno.test({ name: 'bun.net: allowHalfOpen keeps the server socket writable after client FIN', timeout: 10000 }, async () => {
    let serverSawEnd = false;
    let serverReadyStateAfterEnd: number | undefined;
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        allowHalfOpen: true,
        socket: {
            data(socket, chunk) {
                socket.write(Buffer.from(chunk).toString());
            },
            end(socket) {
                serverSawEnd = true;
                serverReadyStateAfterEnd = socket.readyState;
                socket.write('-ok');
                socket.end();
            },
        },
    });
    const received: string[] = [];
    let closed = false;
    try {
        await connect({
            hostname: '127.0.0.1',
            port: listener.port,
            socket: {
                open(sock) {
                    sock.write('abc');
                },
                data(sock, chunk) {
                    received.push(decode(chunk));
                    if (received.length === 1) sock.end();
                },
                close() {
                    closed = true;
                },
            },
        });
        await until(() => closed, 'client close');
        ok(serverSawEnd);
        strictEqual(serverReadyStateAfterEnd, 1);
        strictEqual(received.join(''), 'abc-ok');
    } finally {
        listener.stop();
    }
});

Deno.test({ name: 'bun.net: connect failure routes connectError then rejects', timeout: 10000 }, async () => {
    let connectError: unknown;
    let rejected = false;
    try {
        // Port 1 on loopback is refused by the kernel in test environments.
        await connect({
            hostname: '127.0.0.1',
            port: 1,
            socket: {
                connectError(_socket, error) {
                    connectError = error;
                },
            },
        });
    } catch (error) {
        rejected = true;
        ok(error instanceof Error);
    }
    ok(rejected, 'Bun.connect should have rejected');
    ok(connectError instanceof Error, 'connectError handler must fire before the rejection');
});

Deno.test({ name: 'bun.net: shutdown(true) terminates the connection (documented deviation)', timeout: 10000 }, async () => {
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { data(socket, chunk) { socket.write(chunk); } },
    });
    try {
        let echoed = false;
        const socket = await connect({
            hostname: '127.0.0.1',
            port: listener.port,
            socket: {
                open(sock) { sock.write('ping'); },
                data() { echoed = true; },
            },
        });
        await until(() => echoed, 'echo received');
        socket.shutdown(true);
        await until(() => socket.readyState === -1, 'socket closed');
        strictEqual(socket.write('after shutdown(true)'), -1);
    } finally {
        listener.stop();
    }
});

Deno.test({ name: 'bun.net: stop(true) terminates active connections', timeout: 10000 }, async () => {
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { data(socket, chunk) { socket.write(chunk); } },
    });
    let serverClosed = false;
    const sockets: unknown[] = [];
    const client = await connect({
        hostname: '127.0.0.1',
        port: listener.port,
        socket: {
            data(sock, chunk) {
                sockets.push(chunk);
            },
            close() {
                serverClosed = true;
            },
        },
    });
    strictEqual(client.readyState, 1);
    listener.stop(true);
    await until(() => serverClosed, 'client close after stop(true)');
    strictEqual(client.readyState, -1);
});

Deno.test({ name: 'bun.net: reload replaces handlers for later connections', timeout: 10000 }, async () => {
    const replies: string[] = [];
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { data(socket) { socket.write('old'); } },
    });
    listener.reload({ socket: { data(socket) { socket.write('new'); } } });
    let closed = false;
    try {
        await connect({
            hostname: '127.0.0.1',
            port: listener.port,
            socket: {
                open(sock) { sock.write('go'); },
                data(_socket, chunk) {
                    replies.push(decode(chunk));
                    _socket.end();
                },
                close() {
                    closed = true;
                },
            },
        });
        await until(() => closed, 'client close after reload');
        deepStrictEqual(replies, ['new']);
    } finally {
        listener.stop();
    }
});

Deno.test({ name: 'bun.net: Socket and Listener expose branded prototype surfaces', timeout: 10000 }, async () => {
    let serverSocket: any;
    let serverClosed = false;
    let clientClosed = false;
    const listener = listen({
        hostname: '127.0.0.1',
        port: 0,
        data: { side: 'listener' },
        socket: {
            open(socket) {
                serverSocket = socket;
            },
            data(socket) {
                listener.stop();
                strictEqual(socket.listener, listener);
                strictEqual(socket.write('pong'), 4);
                strictEqual(socket.end(), 0);
            },
            close() {
                serverClosed = true;
            },
        },
    });

    strictEqual(Object.prototype.toString.call(listener), '[object Listener]');
    deepStrictEqual(Reflect.ownKeys(listener), []);
    throws(() => Reflect.apply(listener.stop, {}, []), TypeError);
    throws(() => Reflect.apply(listener.reload, {}, [{ socket: { data() {} } }]), TypeError);

    const received: string[] = [];
    const client = await connect({
        hostname: '127.0.0.1',
        port: listener.port,
        socket: {
            open(socket) {
                strictEqual(Object.prototype.toString.call(socket), '[object TCPSocket]');
                deepStrictEqual(Reflect.ownKeys(socket), []);
                strictEqual(Object.hasOwn(socket, 'listener'), false);
                strictEqual(socket.listener, undefined);
                strictEqual('setBinaryType' in socket, false);
                strictEqual(typeof socket.reload, 'function');
                throws(() => Reflect.apply(socket.write, {}, ['x']), TypeError);
                throws(() => Reflect.apply(socket.flush, {}, []), TypeError);
                socket.reload({
                    socket: {
                        data(_socket, chunk) {
                            received.push(decode(chunk));
                        },
                        close() {
                            clientClosed = true;
                        },
                    },
                });
                socket.write('ping');
            },
            data() {
                throw new Error('socket.reload did not replace the client data handler');
            },
        },
    });

    await until(() => serverClosed && clientClosed, 'shape connection close');
    deepStrictEqual(received, ['pong']);
    strictEqual(serverSocket.write('after close'), -1);
    strictEqual(client.write('after close'), -1);
});

Deno.test({ name: 'bun.net: argument and option validation' }, async () => {
    throws(() => listen({ hostname: '127.0.0.1', port: 0, tls: true, socket: {} } as never), /TLS/);
    await rejects(
        () => connect({ unix: '', socket: {} }),
        /unix/,
    );
    throws(() => listen({ unix: '\0abstract', socket: {} }), /abstract Unix/);
    throws(() => listen({ hostname: '127.0.0.1', port: 0, reusePort: true, socket: {} } as never), /reusePort/);
    throws(() => listen({ hostname: '127.0.0.1', port: 70000, socket: {} }), RangeError);
    throws(() => listen({ hostname: '', port: 0, socket: {} }), TypeError);
    throws(() => listen({ hostname: '127.0.0.1', port: 0 }), TypeError);
    throws(() => listen({ hostname: '127.0.0.1', port: 0, socket: { binaryType: 'dataview' } as never }), TypeError);
    await rejects(() => connect(null as never), TypeError);
    throws(() => listen(null as never), TypeError);

    for (const operation of [listen, connect]) {
        for (const mode of ['valid', 'binary-throws', 'half-throws', 'both-invalid']) {
            const reads: string[] = [];
            const getterError = new Error('socket option getter failed');
            const options = {
                hostname: '127.0.0.1',
                port: 70000,
                socket: {
                    get binaryType() {
                        reads.push('binaryType');
                        if (mode === 'binary-throws') throw getterError;
                        return mode === 'both-invalid' ? 'invalid' : 'buffer';
                    },
                },
                get allowHalfOpen() {
                    reads.push('allowHalfOpen');
                    if (mode === 'half-throws') throw getterError;
                    return mode === 'both-invalid' ? 'invalid' : false;
                },
            };
            await rejects(async () => { await operation(options as never); }, error => {
                if (mode === 'binary-throws' || mode === 'half-throws') return error === getterError;
                if (mode === 'both-invalid') return error instanceof TypeError && /binaryType/.test(error.message);
                return error instanceof RangeError;
            });
            deepStrictEqual(reads, mode === 'binary-throws' || mode === 'both-invalid'
                ? ['binaryType']
                : ['binaryType', 'allowHalfOpen']);
        }
    }
});

Deno.test({ name: 'bun.net: Unix sockets preserve half-close, reload, graceful stop and path ownership', ignore: Deno.build.os === 'windows', timeout: 10000 }, async () => {
    const directory = Deno.makeTempDirSync({ prefix: 'bun-net-' });
    const path = `${directory}/socket`;
    let request = '';
    let closed = false;
    let received = '';
    const listener = listen({
        unix: path,
        allowHalfOpen: true,
        socket: {
            open(socket) {
                strictEqual(socket.listener, listener);
                for (const name of ['remoteFamily', 'remoteAddress', 'remotePort', 'localFamily', 'localAddress', 'localPort'] as const) {
                    strictEqual(socket[name], undefined);
                }
            },
            data(_socket, chunk) {
                request += decode(chunk);
            },
            end(socket) {
                socket.end(`old:${request}`);
            },
        },
    });
    try {
        strictEqual(listener.unix, path);
        strictEqual(listener.port, undefined);
        strictEqual(listener.hostname, undefined);
        throws(() => listen({ unix: path, socket: {} }));
        await connect({
            unix: path,
            socket: {
                open(socket) {
                    socket.end('ping');
                },
                data(_socket, chunk) {
                    received += decode(chunk);
                },
                close() {
                    closed = true;
                },
            },
        });
        await until(() => closed, 'Unix half-close response');
        strictEqual(received, 'old:ping');

        listener.reload({
            socket: {
                data(socket, chunk) {
                    listener.stop();
                    socket.end(`new:${decode(chunk)}`);
                },
            },
        });
        closed = false;
        received = '';
        await connect({
            unix: path,
            socket: {
                open(socket) {
                    socket.write('next');
                },
                data(socket, chunk) {
                    received += decode(chunk);
                    socket.end();
                },
                close() {
                    closed = true;
                },
            },
        });
        await until(() => closed, 'Unix connection drains after listener stop');
        strictEqual(received, 'new:next');
        await until(() => {
            try {
                Deno.lstatSync(path);
                return false;
            } catch (error) {
                if (error instanceof Deno.errors.NotFound) return true;
                throw error;
            }
        }, 'Unix listener path cleanup');
        const rebound = listen({ unix: path, socket: {} });
        rebound.stop(true);
    } finally {
        listener.stop(true);
        Deno.removeSync(directory, { recursive: true });
    }
});

Deno.test({ name: 'bun.net: Unix bind conflicts preserve files and connection failures reject once', ignore: Deno.build.os === 'windows', timeout: 10000 }, async () => {
    const directory = Deno.makeTempDirSync({ prefix: 'bun-net-conflict-' });
    const path = `${directory}/existing`;
    try {
        Deno.writeTextFileSync(path, 'keep');
        throws(() => listen({ unix: path, socket: {} }));
        strictEqual(Deno.readTextFileSync(path), 'keep');
        let connectErrors = 0;
        let callbackError: unknown;
        await rejects(
            () => connect({
                unix: `${directory}/missing`,
                socket: {
                    connectError(socket, error) {
                        connectErrors++;
                        callbackError = error;
                        strictEqual(socket.remoteAddress, undefined);
                        strictEqual(socket.localPort, undefined);
                    },
                },
            }),
            error => error === callbackError,
        );
        strictEqual(connectErrors, 1);
        strictEqual(Deno.readTextFileSync(path), 'keep');
    } finally {
        Deno.removeSync(directory, { recursive: true });
    }
});
