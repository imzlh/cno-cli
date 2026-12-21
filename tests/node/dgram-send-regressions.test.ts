import { strictEqual, throws } from 'node:assert';
import { createSocket, type Socket } from 'node:dgram';
import { withTimeout } from '../_helpers/timeout';

const UDP6_UNSUPPORTED_CODES = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT']);

async function bind(socket: Socket, address: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(0, address, resolve);
    });
}

async function exchange(receiver: Socket, send: (callback: (error: Error | null, bytes: number) => void) => void): Promise<void> {
    const message = new Promise<string>((resolve, reject) => {
        receiver.once('message', data => resolve(data.toString()));
        receiver.once('error', reject);
    });
    const sent = new Promise<number>((resolve, reject) => {
        send((error, bytes) => error ? reject(error) : resolve(bytes));
    });
    const result = await withTimeout(Promise.all([message, sent]), 3000, 'send callback or datagram did not arrive');
    strictEqual(result[0], 'xy');
    strictEqual(result[1], 2);
}

async function probeUdp6Support(): Promise<string | undefined> {
    const socket = createSocket('udp6');
    try {
        await withTimeout(new Promise<void>((resolve, reject) => {
            socket.once('error', reject);
            socket.bind(0, '::1', resolve);
        }), 1000, 'IPv6 UDP capability probe');
        return undefined;
    } catch (error) {
        const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined;
        if (code !== undefined && UDP6_UNSUPPORTED_CODES.has(code)) return code;
        throw error;
    } finally {
        try {
            socket.close();
        } catch {
            // The probe may have failed before the socket was bound.
        }
    }
}

const udp6HostLimit = await probeUdp6Support();

Deno.test('dgram: connected offset/length sends invoke their callback', async () => {
    const receiver = createSocket('udp4');
    const sender = createSocket('udp4');
    try {
        await bind(receiver, '127.0.0.1');
        await new Promise<void>((resolve, reject) => {
            sender.once('error', reject);
            sender.connect(receiver.address().port, '127.0.0.1', resolve);
        });
        await exchange(receiver, callback => sender.send(Buffer.from('xyz'), 0, 2, callback));
    } finally {
        sender.close();
        receiver.close();
    }
});

Deno.test({
    name: `dgram: udp6 defaults to the IPv6 loopback address${udp6HostLimit === undefined ? '' : ` (host lacks IPv6 UDP capability: ${udp6HostLimit})`}`,
    ignore: udp6HostLimit !== undefined,
}, async () => {
    const receiver = createSocket('udp6');
    const sender = createSocket('udp6');
    try {
        await bind(receiver, '::1');
        await exchange(receiver, callback => sender.send('xy', receiver.address().port, callback));
    } finally {
        sender.close();
        receiver.close();
    }
});

Deno.test('dgram: send validates addresses and rejects closed sockets synchronously', () => {
    const sender = createSocket('udp4');
    try {
        throws(() => sender.send('x', 12345, 42 as unknown as string), { code: 'ERR_INVALID_ARG_TYPE' });
    } finally {
        sender.close();
    }
    throws(() => sender.send('x', 12345, '127.0.0.1'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' });
});
