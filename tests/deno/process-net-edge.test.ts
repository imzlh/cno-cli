import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { withTempDir } from '../_helpers/temp';
import { withTimeout } from '../_helpers/timeout.ts';

function isSandboxSocketError(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const code = Reflect.get(error, 'code');
    if (code === 'EPERM' || code === 'EACCES') return true;
    const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).toLowerCase();
    return /\b(?:operation not permitted|permission denied)\b/.test(message);
}

function listenLoopback(): Deno.Listener {
    return Deno.listen({ hostname: '127.0.0.1', port: 0 });
}

async function probeLoopbackTcp(): Promise<string | undefined> {
    let listener: Deno.Listener | undefined;
    let client: Deno.Conn | undefined;
    let server: Deno.Conn | undefined;
    try {
        listener = listenLoopback();
        const accepting = listener.accept();
        void accepting.catch(() => {});
        const addr = listener.addr as Deno.NetAddr;
        client = await Deno.connect({ hostname: addr.hostname, port: addr.port });
        server = await withTimeout(accepting, 2000, 'loopback TCP capability probe');
        return undefined;
    } catch (error) {
        if (isSandboxSocketError(error)) return String(error);
        throw error;
    } finally {
        try { server?.close(); } catch {}
        try { client?.close(); } catch {}
        try { listener?.close(); } catch {}
    }
}

function probeTcpWildcard(): string | undefined {
    let listener: Deno.Listener | undefined;
    try {
        listener = Deno.listen({ hostname: undefined, port: 0 });
        return undefined;
    } catch (error) {
        if (isSandboxSocketError(error)) return String(error);
        throw error;
    } finally {
        try { listener?.close(); } catch {}
    }
}

function probeUdpLoopback(): string | undefined {
    let socket: Deno.DatagramConn | undefined;
    try {
        socket = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
        return undefined;
    } catch (error) {
        if (isSandboxSocketError(error)) return String(error);
        throw error;
    } finally {
        try { socket?.close(); } catch {}
    }
}

function probeNetworkInterfaces(): string | undefined {
    try {
        Deno.networkInterfaces();
        return undefined;
    } catch (error) {
        if (isSandboxSocketError(error)) return String(error);
        throw error;
    }
}

function probeUnixListener(): string | undefined {
    const directory = Deno.makeTempDirSync({ prefix: `cno-unix-probe-${Deno.pid}-` });
    let listener: Deno.UnixListener | undefined;
    try {
        listener = Deno.listen({ transport: 'unix', path: `${directory}/probe.sock` });
        return undefined;
    } catch (error) {
        if (isSandboxSocketError(error)) return String(error);
        throw error;
    } finally {
        try { listener?.close(); } catch {}
        try { Deno.removeSync(directory, { recursive: true }); } catch {}
    }
}

const loopbackTcpSkip = await probeLoopbackTcp();
const wildcardTcpSkip = probeTcpWildcard();
const loopbackUdpSkip = probeUdpLoopback();
const networkInterfacesSkip = probeNetworkInterfaces();
const unixSocketSkip = Deno.build.os === 'windows' ? undefined : probeUnixListener();

function assertNetworkInterface(info: Deno.NetworkInterfaceInfo): void {
    strictEqual(typeof info.name, 'string');
    strictEqual(typeof info.address, 'string');
    strictEqual(typeof info.netmask, 'string');
    strictEqual(typeof info.mac, 'string');
    strictEqual(typeof info.internal, 'boolean');
    ok(info.family === 'IPv4' || info.family === 'IPv6');

    strictEqual(typeof info.cidr, 'string');
    const separator = info.cidr.lastIndexOf('/');
    ok(separator > 0, `network interface cidr must include a prefix: ${info.cidr}`);
    strictEqual(info.cidr.slice(0, separator), info.address);
    const prefix = Number(info.cidr.slice(separator + 1));
    ok(Number.isInteger(prefix), `network interface cidr prefix must be an integer: ${info.cidr}`);

    if (info.family === 'IPv4') {
        ok(!info.address.includes(':'), `IPv4 address must not be IPv6-shaped: ${info.address}`);
        ok(prefix >= 0 && prefix <= 32, `IPv4 cidr prefix out of range: ${info.cidr}`);
        strictEqual(info.scopeid, null);
    } else {
        ok(info.address.includes(':'), `IPv6 address must be IPv6-shaped: ${info.address}`);
        ok(prefix >= 0 && prefix <= 128, `IPv6 cidr prefix out of range: ${info.cidr}`);
        ok(Number.isInteger(info.scopeid));
    }
}

Deno.test('deno stdio: consoleSize reports terminal dimensions or rejects non-terminal streams', () => {
    if ([Deno.stdin, Deno.stdout, Deno.stderr].some((stream) => stream.isTerminal())) {
        const size = Deno.consoleSize();
        ok(Number.isInteger(size.rows));
        ok(Number.isInteger(size.columns));
    } else {
        throws(
            () => Deno.consoleSize(),
            /stdin, stdout, and stderr are not connected to a terminal/,
        );
    }
});

Deno.test('deno process: umask cache and signal validation are observable', () => {
    // cno caches umask on Windows; upstream Deno treats it as a POSIX no-op.
    const original = Deno.umask();
    try {
        strictEqual(Deno.umask(0o077), original);
        strictEqual(Deno.umask(), 0o077);
        strictEqual(Deno.umask(0o022), 0o077);
    } finally {
        Deno.umask(original);
    }
    strictEqual(Deno.umask(), original);

    const supported = Deno.build.os === 'linux' ? ['SIGIO', 'SIGUNUSED']
        : Deno.build.os === 'darwin' ? ['SIGEMT', 'SIGIO'] : [];
    for (const signal of ['SIGEMT', 'SIGIO', 'SIGUNUSED']) {
        throws(
            () => Deno.kill(0x7fffffff, signal as Deno.Signal),
            supported.includes(signal) ? Deno.errors.NotFound : TypeError,
        );
    }
    Deno.kill(Deno.pid, 0);
    throws(() => Deno.kill(999999, 0), Deno.errors.NotFound);
    throws(() => Deno.addSignalListener('CNO_NO_SUCH_SIGNAL' as Deno.Signal, () => {}), /Invalid signal/);
    throws(() => Deno.removeSignalListener('CNO_NO_SUCH_SIGNAL' as Deno.Signal, () => {}), /Invalid signal/);
    throws(() => Deno.addSignalListener('SIGINT', 'handler' as unknown as () => void), TypeError);
    throws(() => Deno.removeSignalListener('SIGINT', 'handler' as unknown as () => void), TypeError);
    for (const sig of ['SIGKILL', 'SIGSTOP', 'SIGILL', 'SIGFPE', 'SIGSEGV'] as Deno.Signal[]) {
        throws(() => Deno.addSignalListener(sig, () => {}), TypeError);
    }
    if (Deno.build.os === 'linux') {
        const noop = () => {};
        Deno.addSignalListener('SIGUNUSED' as Deno.Signal, noop);
        Deno.addSignalListener('SIGPOLL' as Deno.Signal, noop);
        Deno.removeSignalListener('SIGUNUSED' as Deno.Signal, noop);
        Deno.removeSignalListener('SIGPOLL' as Deno.Signal, noop);
    }
});

Deno.test({
    name: 'deno net: networkInterfaces returns Deno-shaped interface entries with cidr prefixes',
    ignore: networkInterfacesSkip !== undefined,
}, () => {
    const interfaces = Deno.networkInterfaces();
    ok(Array.isArray(interfaces));
    ok(interfaces.length > 0);

    for (const info of interfaces) {
        assertNetworkInterface(info);
    }
});

Deno.test('deno net: validation failures happen before opening sockets', async () => {
    await rejects(
        () => Deno.resolveDns('example.test', 'CNO_BAD_RECORD' as Deno.RecordType),
        /Unsupported DNS record type/,
    );
    await rejects(
        () => Deno.resolveDns('example.test', 'A', { nameServer: { ipAddr: '127.0.0.1', port: 0 } }),
        RangeError,
    );

    await rejects(
        () => Deno.connect({ transport: 'udp' as 'tcp', hostname: '127.0.0.1', port: 1 }),
        Deno.errors.NotSupported,
    );
    throws(
        () => Deno.listen({ transport: 'udp' as 'tcp', hostname: '127.0.0.1', port: 1 }),
        Deno.errors.NotSupported,
    );

    await rejects(
        () => Deno.connectTls({ hostname: '127.0.0.1', port: 1, keyFormat: 'der' as 'pem' }),
        TypeError,
    );
    throws(
        () => Deno.listenTls({ hostname: '127.0.0.1', port: 1, cert: '', key: '', keyFormat: 'der' as 'pem' }),
        TypeError,
    );
    await rejects(
        () => Deno.startTls({} as Deno.Conn, { hostname: 'example.test' }),
        Deno.errors.BadResource,
    );

    const controller = new AbortController();
    controller.abort(new DOMException('stop', 'AbortError'));
    await rejects(
        () => Deno.connect({ hostname: '127.0.0.1', port: 1, signal: controller.signal }),
        DOMException,
    );
    await rejects(
        () => Deno.resolveDns('example.test', 'A', { signal: controller.signal }),
        DOMException,
    );
});

Deno.test({ name: 'deno net: listener async iterator and Conn streams exchange bytes', ignore: loopbackTcpSkip !== undefined, timeout: 10000 }, async () => {
    const listener = listenLoopback();

    const addr = listener.addr as Deno.NetAddr;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const iterator = listener[Symbol.asyncIterator]();
    let client: Deno.Conn | undefined;
    let serverConn: Deno.TcpConn | undefined;
    try {
        const accepted = iterator.next();
        client = await Deno.connect({ hostname: addr.hostname, port: addr.port });
        serverConn = (await withTimeout(accepted)).value as Deno.TcpConn;

        serverConn.ref();
        serverConn.unref();
        serverConn.setNoDelay(true);
        serverConn.setKeepAlive(true);

        const serverWriter = serverConn.writable.getWriter();
        await serverWriter.write(encoder.encode('from-server'));
        serverWriter.releaseLock();

        const clientReader = client.readable.getReader();
        const fromServer = await withTimeout(clientReader.read());
        clientReader.releaseLock();
        strictEqual(fromServer.done, false);
        strictEqual(decoder.decode(fromServer.value), 'from-server');

        const clientWriter = client.writable.getWriter();
        await clientWriter.write(encoder.encode('from-client'));
        clientWriter.releaseLock();

        const serverReader = serverConn.readable.getReader();
        const fromClient = await withTimeout(serverReader.read());
        serverReader.releaseLock();
        strictEqual(fromClient.done, false);
        strictEqual(decoder.decode(fromClient.value), 'from-client');
    } finally {
        await iterator.return?.();
        try { serverConn?.close(); } catch {}
        try { client?.close(); } catch {}
        listener.close();
    }
});

Deno.test({ name: 'deno net: listener close settles pending accept and async iterator', ignore: loopbackTcpSkip !== undefined, timeout: 10000 }, async () => {
    const listener = listenLoopback();
    try {
        const pending = listener.accept();
        await rejects(() => listener.accept(), Deno.errors.Busy);
        listener.close();
        await rejects(() => pending, Deno.errors.BadResource);

        const iterator = listener[Symbol.asyncIterator]();
        deepStrictEqual(await iterator.next(), { value: undefined, done: true });
    } finally {
        try { listener.close(); } catch {}
    }
});

Deno.test({ name: 'deno net: async iterator next resolves done when listener closes', ignore: loopbackTcpSkip !== undefined, timeout: 10000 }, async () => {
    const listener = listenLoopback();
    try {
        const iterator = listener[Symbol.asyncIterator]();
        const next = iterator.next();
        listener.close();
        deepStrictEqual(await next, { value: undefined, done: true });
        deepStrictEqual(await iterator.next(), { value: undefined, done: true });
    } finally {
        try { listener.close(); } catch {}
    }
});

Deno.test({ name: 'deno net: listener async iterator break closes listener', ignore: loopbackTcpSkip !== undefined, timeout: 10000 }, async () => {
    const listener = listenLoopback();
    let client: Deno.Conn | undefined;

    try {
        const addr = listener.addr as Deno.NetAddr;
        const iterated = (async () => {
            for await (const conn of listener) {
                conn.close();
                break;
            }
        })();
        client = await Deno.connect({ hostname: addr.hostname, port: addr.port });
        client.close();
        client = undefined;
        await withTimeout(iterated);
        await rejects(() => withTimeout(listener.accept(), 250), Deno.errors.BadResource);
    } finally {
        try { client?.close(); } catch {}
        try { listener.close(); } catch {}
    }
});

Deno.test({ name: 'deno net: explicit undefined hostname binds wildcard address', ignore: wildcardTcpSkip !== undefined, timeout: 10000 }, () => {
    let listener: Deno.Listener | undefined;
    try {
        listener = Deno.listen({ hostname: undefined, port: 0 });
        const addr = listener.addr as Deno.NetAddr;
        strictEqual(addr.transport, 'tcp');
        strictEqual(addr.hostname, '0.0.0.0');
        ok(addr.port > 0);
    } finally {
        try { listener?.close(); } catch {}
    }
});

for (const halfClose of [false, true]) {
Deno.test({ name: `deno net: tcp ${halfClose ? 'closeWrite half-closes writes while reads continue' : 'listen port 0 reports selected port and accepts a connection'}`, ignore: loopbackTcpSkip !== undefined, timeout: 10000 }, async () => {
    const listener = listenLoopback();
    const addr = listener.addr as Deno.NetAddr;
    strictEqual(addr.transport, 'tcp');
    strictEqual(addr.hostname, '127.0.0.1');
    ok(addr.port > 0);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    let client: Deno.Conn | undefined;
    try {
        const accepted = halfClose ? listener.accept() : undefined;
        client = await Deno.connect({ hostname: addr.hostname, port: addr.port });
        const serverConn = accepted ? await accepted : undefined;
        const server = (async () => {
            const conn = serverConn ?? await listener.accept();
            try {
                const request = new Uint8Array(4);
                strictEqual(await conn.read(request), 4);
                strictEqual(decoder.decode(request), 'ping');
                if (halfClose) strictEqual(await withTimeout(conn.read(new Uint8Array(1))), null);
                strictEqual(await conn.write(encoder.encode('pong')), 4);
            } finally {
                conn.close();
            }
        })();

        strictEqual(client.remoteAddr.port, addr.port);
        strictEqual(await client.write(encoder.encode('ping')), 4);
        if (halfClose) await client.closeWrite();
        const response = new Uint8Array(4);
        const read = client.read(response);
        strictEqual(await (halfClose ? withTimeout(read) : read), 4);
        strictEqual(decoder.decode(response), 'pong');
        await server;
    } finally {
        if (halfClose) {
            try { client?.close(); } catch {}
        } else client?.close();
        listener.close();
    }
});
}

Deno.test({
    name: 'deno net: unix listener exchanges bytes reports addresses and rejects occupied paths',
    ignore: Deno.build.os === 'windows' || unixSocketSkip !== undefined,
    timeout: 10000,
}, () => withTempDir('unix', async (dir) => {
    const socketPath = `${dir}/cno.sock`;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let listener: Deno.UnixListener | undefined;
    let client: Deno.UnixConn | undefined;
    let serverConn: Deno.UnixConn | undefined;

    try {
        listener = Deno.listen({ transport: 'unix', path: socketPath });
        throws(() => Deno.listen({ transport: 'unix', path: socketPath }), Deno.errors.AddrInUse);
        strictEqual(listener.addr.transport, 'unix');
        strictEqual(listener.addr.path, socketPath);

        const accepted = listener.accept();
        client = await Deno.connect({ transport: 'unix', path: socketPath });
        serverConn = await withTimeout(accepted);

        for (const addr of [client.localAddr, client.remoteAddr, serverConn.localAddr, serverConn.remoteAddr]) {
            strictEqual(addr.transport, 'unix');
            strictEqual(addr.path, socketPath);
        }

        strictEqual(await serverConn.write(encoder.encode('hello')), 5);
        const fromServer = new Uint8Array(5);
        strictEqual(await withTimeout(client.read(fromServer)), 5);
        strictEqual(decoder.decode(fromServer), 'hello');

        strictEqual(await client.write(encoder.encode('world')), 5);
        const fromClient = new Uint8Array(5);
        strictEqual(await withTimeout(serverConn.read(fromClient)), 5);
        strictEqual(decoder.decode(fromClient), 'world');
    } finally {
        try { serverConn?.close(); } catch {}
        try { client?.close(); } catch {}
        try { listener?.close(); } catch {}
    }
}));

Deno.test({ name: 'deno net: udp listenDatagram sends receives and iterates messages', ignore: loopbackUdpSkip !== undefined, timeout: 10000 }, async () => {
    let alice: Deno.DatagramConn | undefined;
    let bob: Deno.DatagramConn | undefined;
    try {
        alice = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
        bob = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });

        strictEqual(alice.addr.transport, 'udp');
        strictEqual(alice.addr.hostname, '127.0.0.1');
        ok(alice.addr.port > 0);
        strictEqual(bob.addr.transport, 'udp');
        strictEqual(bob.addr.hostname, '127.0.0.1');
        ok(bob.addr.port > 0);

        const first = new Uint8Array([1, 2, 3]);
        strictEqual(await alice.send(first, bob.addr), first.byteLength);
        const [received, remote] = await withTimeout(bob.receive());
        deepStrictEqual([...received], [1, 2, 3]);
        strictEqual(remote.transport, 'udp');
        strictEqual(remote.hostname, '127.0.0.1');
        strictEqual(remote.port, alice.addr.port);

        const iterator = bob[Symbol.asyncIterator]();
        const next = iterator.next();
        const second = new Uint8Array([4, 5]);
        strictEqual(await alice.send(second, bob.addr), second.byteLength);
        const iterated = await withTimeout(next);
        strictEqual(iterated.done, false);
        deepStrictEqual([...iterated.value[0]], [4, 5]);
        strictEqual(iterated.value[1].transport, 'udp');
    } finally {
        try { alice?.close(); } catch {}
        try { bob?.close(); } catch {}
    }
});

Deno.test({ name: 'deno net: udp concurrent sends and iterator close settle cleanly', ignore: loopbackUdpSkip !== undefined, timeout: 10000 }, async () => {
    let socket: Deno.DatagramConn | undefined;
    let emptyReceiver: Deno.DatagramConn | undefined;
    let payloadReceiver: Deno.DatagramConn | undefined;
    let iteratorSocket: Deno.DatagramConn | undefined;
    try {
        socket = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
        emptyReceiver = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
        payloadReceiver = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });

        // A DatagramConn supports one outstanding receive, so prepost one on
        // each target before exercising concurrent sends from the same socket.
        const receives = Promise.all([emptyReceiver.receive(), payloadReceiver.receive()]);
        const sends = Promise.all([
            socket.send(new Uint8Array(), emptyReceiver.addr),
            socket.send(new Uint8Array([1, 2, 3]), payloadReceiver.addr),
        ]);
        const [received, sent] = await withTimeout(Promise.all([receives, sends]));
        const [[empty, emptyRemote], [payload, payloadRemote]] = received;
        deepStrictEqual([...empty], []);
        deepStrictEqual([...payload], [1, 2, 3]);
        strictEqual(emptyRemote.port, socket.addr.port);
        strictEqual(payloadRemote.port, socket.addr.port);
        deepStrictEqual(sent, [0, 3]);

        socket.close();
        socket = undefined;

        iteratorSocket = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
        const iterator = iteratorSocket[Symbol.asyncIterator]();
        const next = iterator.next();
        iteratorSocket.close();
        deepStrictEqual(await withTimeout(next), { value: undefined, done: true });
        deepStrictEqual(await withTimeout(iterator.next()), { value: undefined, done: true });
    } finally {
        try { socket?.close(); } catch {}
        try { emptyReceiver?.close(); } catch {}
        try { payloadReceiver?.close(); } catch {}
        try { iteratorSocket?.close(); } catch {}
    }
});
