import { ok, strictEqual, throws } from 'node:assert';
import * as dgram from 'node:dgram';
import { withTimeout } from '../_helpers/timeout.ts';

const UDP4_HOST_LIMIT_CODES = new Set([
    'EACCES', 'EAFNOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH', 'ENOSYS',
    'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EPROTONOSUPPORT',
]);

async function closeSocket(socket: dgram.Socket): Promise<void> {
    try { socket.close(); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
}

function bindSocket(socket: dgram.Socket): Promise<void> {
    return new Promise((resolve, reject) => {
        socket.on('error', reject);
        socket.bind(0, '127.0.0.1', resolve);
    });
}

function errorCode(error: unknown): string | undefined {
    if (error === null || typeof error !== 'object') return undefined;
    const code = Reflect.get(error, 'code');
    return typeof code === 'string' ? code : undefined;
}

async function probeUdp4HostLimit(): Promise<string | undefined> {
    let socket: dgram.Socket | undefined;
    try {
        socket = dgram.createSocket('udp4');
        await withTimeout(new Promise<void>((resolve, reject) => {
            socket!.once('error', reject);
            socket!.bind(0, '127.0.0.1', resolve);
        }), 1000, 'IPv4 UDP capability probe');
        return undefined;
    } catch (error) {
        const code = errorCode(error);
        if (code !== undefined && UDP4_HOST_LIMIT_CODES.has(code)) return code;
        throw error;
    } finally {
        if (socket !== undefined) await closeSocket(socket);
    }
}

const udp4HostLimit = await probeUdp4HostLimit();

function udp4Test(name: string, fn: () => void | Promise<void>): void {
    Deno.test({
        name: udp4HostLimit === undefined ? name : name + ' (host lacks IPv4 UDP capability: ' + udp4HostLimit + ')',
        ignore: udp4HostLimit !== undefined,
        fn,
    });
}

udp4Test('dgram: binds an IPv4 address and receives a datagram', async () => {
    const sender = dgram.createSocket('udp4');
    const receiver = dgram.createSocket('udp4');
    try {
        await bindSocket(receiver);
        const address = receiver.address();
        strictEqual(address.family, 'IPv4');
        ok(typeof address.port === 'number' && address.port > 0);

        const msg = await new Promise<string>((resolve, reject) => {
            receiver.on('message', (buf) => resolve(buf.toString()));
            receiver.on('error', reject);
            sender.send('hello-dgram', address.port, '127.0.0.1', (err) => {
                if (err) reject(err);
            });
            setTimeout(() => reject(new Error('timeout')), 3000);
        });
        strictEqual(msg, 'hello-dgram');
    } finally {
        await Promise.all([closeSocket(sender), closeSocket(receiver)]);
    }
});

udp4Test('dgram upstream: reuseAddr allows multiple sockets to bind the same UDP port', async () => {
    const socket0 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let socket1: dgram.Socket | undefined;
    const sender = dgram.createSocket('udp4');
    try {
        await new Promise<void>((resolve, reject) => {
            socket0.once('error', reject);
            socket0.bind(0, '0.0.0.0', resolve);
        });
        const port = socket0.address().port;

        socket1 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        await new Promise<void>((resolve, reject) => {
            socket1!.once('error', reject);
            socket1!.bind(port, '0.0.0.0', resolve);
        });

        const received = new Promise<string>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('timeout')), 3000);
            const onMessage = (msg: Buffer) => {
                clearTimeout(timeout);
                resolve(msg.toString());
            };
            socket0.once('message', onMessage);
            socket1!.once('message', onMessage);
        });
        sender.send('reuse-ok', port, '127.0.0.1');
        strictEqual(await received, 'reuse-ok');
    } finally {
        await Promise.all([
            closeSocket(socket0),
            socket1 ? closeSocket(socket1) : Promise.resolve(),
            closeSocket(sender),
        ]);
    }
});

Deno.test('dgram: ref/unref return the socket and close emits its event', async () => {
    const s = dgram.createSocket('udp4');
    strictEqual(s.ref(), s);
    strictEqual(s.unref(), s);
    let closed = false;
    s.on('close', () => { closed = true; });
    s.close();
    await new Promise((r) => setTimeout(r, 20));
    ok(closed, 'close must emit');
});

udp4Test('dgram: send(Buffer, offset, length, ...) sends slice and reports byte count', async () => {
    const sender = dgram.createSocket('udp4');
    const receiver = dgram.createSocket('udp4');
    try {
        await bindSocket(receiver);
        const port = receiver.address().port;
        const messagePromise = new Promise<{ msg: string; family: string; address: string }>((resolve, reject) => {
            receiver.once('message', (buf, rinfo) => {
                resolve({ msg: buf.toString(), family: rinfo.family, address: rinfo.address });
            });
            receiver.once('error', reject);
        });
        const bytesPromise = new Promise<number>((resolve, reject) => {
            sender.send(Buffer.from('hello'), 1, 3, port, '127.0.0.1', (err, bytes) => {
                if (err) reject(err);
                else resolve(bytes);
            });
        });
        const [message, bytes] = await Promise.all([messagePromise, bytesPromise]);
        strictEqual(message.msg, 'ell');
        strictEqual(bytes, 3);
        strictEqual(message.family, 'IPv4');
        strictEqual(message.address, '127.0.0.1');
    } finally {
        await Promise.all([closeSocket(sender), closeSocket(receiver)]);
    }
});

udp4Test('dgram: connected socket send omits port and address', async () => {
    const sender = dgram.createSocket('udp4');
    const receiver = dgram.createSocket('udp4');
    try {
        await bindSocket(receiver);
        const port = receiver.address().port;
        const messagePromise = new Promise<string>((resolve, reject) => {
            receiver.once('message', (buf) => resolve(buf.toString()));
            receiver.once('error', reject);
            setTimeout(() => reject(new Error('timeout')), 3000);
        });

        await new Promise<void>((resolve, reject) => {
            sender.once('error', reject);
            strictEqual(sender.connect(port, '127.0.0.1', resolve), undefined);
        });

        strictEqual(sender.remoteAddress().port, port);
        const bytes = await new Promise<number>((resolve, reject) => {
            strictEqual(sender.send('connected-dgram', (err, sent) => {
                if (err) reject(err);
                else resolve(sent ?? -1);
            }), undefined);
        });
        strictEqual(bytes, 'connected-dgram'.length);
        strictEqual(await messagePromise, 'connected-dgram');
        strictEqual(sender.disconnect(), undefined);
        throws(() => sender.remoteAddress(), /Not connected/);
    } finally {
        await Promise.all([closeSocket(sender), closeSocket(receiver)]);
    }
});

udp4Test('dgram: ttl and multicast options apply once bound', async () => {
    const s = dgram.createSocket('udp4');
    try {
        await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', resolve));
        strictEqual(s.setTTL(64), 64);
        strictEqual(s.setMulticastTTL(0), 0);
        strictEqual(s.setMulticastTTL(1), 1);
        if (process.platform === 'win32') strictEqual(s.setMulticastTTL(-1), -1);
        else throws(() => s.setMulticastTTL(-1), { code: 'EINVAL', syscall: 'setMulticastTTL' });
        strictEqual(s.setMulticastLoopback(true), true);
        strictEqual(s.setMulticastInterface('0.0.0.0'), undefined);
        strictEqual(s.setBroadcast(true), undefined);
    } finally {
        s.close();
    }
});

// send() offset/length were sliced with a raw subarray, so out-of-range values
// silently clamped instead of throwing. Node bounds-checks via its internal
// sliceBuffer, which coerces both with `>>> 0` BEFORE comparing -- that coercion
// is why a negative offset reports 'offset' while a negative length reports
// 'length'. All five cases measured against node v24.18.0.
udp4Test('dgram: send() bounds-checks offset and length like Node', async () => {
    const s = dgram.createSocket('udp4');
    try {
        await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', resolve));
        const port = s.address()!.port;
        const buf = Buffer.from('abcdefghij');
        const noop = () => {};
        const oob = (name: string) => ({
            code: 'ERR_BUFFER_OUT_OF_BOUNDS', message: `"${name}" is outside of buffer bounds`,
        });

        throws(() => s.send(buf, -1, 3, port, '127.0.0.1', noop), oob('offset'));
        throws(() => s.send(buf, 20, 3, port, '127.0.0.1', noop), oob('offset'));
        throws(() => s.send(buf, 0, 99, port, '127.0.0.1', noop), oob('length'));
        throws(() => s.send(buf, 0, -5, port, '127.0.0.1', noop), oob('length'));
        throws(() => s.send(buf, 5, 6, port, '127.0.0.1', noop), oob('length'));

        // offset == byteLength with length 0 is in bounds for Node.
        s.send(buf, 10, 0, port, '127.0.0.1', noop);
    } finally {
        s.close();
    }
});

Deno.test('dgram: send() reports a bad buffer list under Node’s argument name', () => {
    const s = dgram.createSocket('udp4');
    try {
        // Node names the whole list "buffer list arguments" and reports the Array
        // as the received value, not the offending element under "buffer".
        throws(
            () => s.send([1, 2] as unknown as Uint8Array[], 1234, '127.0.0.1', () => {}),
            {
                code: 'ERR_INVALID_ARG_TYPE',
                message: /"buffer list arguments".*Received an instance of Array/,
            },
        );
        // A well-formed mixed list stays valid.
        s.send([Buffer.from('x'), 'y'], 1234, '127.0.0.1', () => {});
        throws(
            () => s.send([Buffer.from('x')] as unknown as Uint8Array[], 0, 1, 1234, '127.0.0.1', () => {}),
            {
                code: 'ERR_INVALID_ARG_TYPE',
                message: /"buffer" argument.*Received an instance of Array/,
            },
        );
    } finally {
        s.close();
    }

    const closed = dgram.createSocket('udp4');
    closed.close();
    const reason = Object.freeze({ messageRead: true });
    for (const [port, code] of [[0, 'ERR_SOCKET_BAD_PORT'], [1234, 'ERR_SOCKET_DGRAM_NOT_RUNNING']] as const) {
        let reads = 0;
        const message = Object.defineProperty(['first'], 0, {
            get() {
                if (++reads > 1) throw reason;
                return 'first';
            },
        });
        throws(() => closed.send(message, port, '127.0.0.1'), { code });
        strictEqual(reads, 1);
    }
    let reads = 0;
    const message = Object.defineProperty(['first'], 0, { get() { reads++; throw reason; } });
    throws(() => closed.send(message, 0, '127.0.0.1'), error => error === reason);
    strictEqual(reads, 1);
});
