import { strictEqual, throws, ok } from 'node:assert';
import * as tls from 'node:tls';
import { Duplex } from 'node:stream';

const ssl = import.meta.use('ssl');

class MemorySocket extends Duplex {
    peer?: MemorySocket;

    _read(): void {}

    _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.peer?.push(Buffer.from(chunk));
        callback();
    }

    _final(callback: (error?: Error | null) => void): void {
        this.peer?.push(null);
        callback();
    }
}

async function createTlsPair(): Promise<{ client: tls.TLSSocket; server: tls.TLSSocket }> {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const clientRaw = new MemorySocket();
    const serverRaw = new MemorySocket();
    clientRaw.peer = serverRaw;
    serverRaw.peer = clientRaw;

    const server = new tls.TLSSocket(serverRaw, { isServer: true, cert, key, start: true });
    const client = new tls.TLSSocket(clientRaw, { rejectUnauthorized: false, start: true });
    try {
        await Promise.all([
            new Promise<void>((resolve, reject) => {
                server.once('secureConnect', resolve);
                server.once('error', reject);
            }),
            new Promise<void>((resolve, reject) => {
                client.once('secureConnect', resolve);
                client.once('error', reject);
            }),
        ]);
        return { client, server };
    } catch (error) {
        client.destroy();
        server.destroy();
        throw error;
    }
}

function waitForTimeout(socket: tls.TLSSocket, deadline = 1000): Promise<number> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const guard = setTimeout(() => reject(new Error('TLS timeout event did not fire')), deadline);
        socket.once('timeout', () => {
            clearTimeout(guard);
            resolve(Date.now() - started);
        });
    });
}

Deno.test({ name: 'tls: generic TLSSocket timeout emits once and can be disabled', timeout: 5000 }, async () => {
    const raw = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
    const socket = new tls.TLSSocket(raw);
    let events = 0;
    let callbacks = 0;
    socket.on('timeout', () => events++);

    try {
        strictEqual(socket.timeout, undefined);
        socket.setTimeout(30, () => callbacks++);
        strictEqual(socket.timeout, 30);
        await waitForTimeout(socket);
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
        strictEqual(events, 1);
        strictEqual(callbacks, 1);

        let retainedCalls = 0;
        let cancelledCalls = 0;
        const retained = () => retainedCalls++;
        const cancelled = () => cancelledCalls++;
        socket.setTimeout(30, retained);
        socket.setTimeout(30, cancelled);
        socket.setTimeout(0, cancelled);
        strictEqual(socket.timeout, 0);
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
        strictEqual(events, 1);
        strictEqual(callbacks, 1);

        socket.setTimeout(30);
        await waitForTimeout(socket);
        strictEqual(events, 2);
        strictEqual(retainedCalls, 1);
        strictEqual(cancelledCalls, 0);
    } finally {
        socket.destroy();
    }
});

Deno.test({ name: 'tls: generic TLSSocket timeout resets on plaintext reads and writes', timeout: 10000 }, async () => {
    const { client, server } = await createTlsPair();
    try {
        const readStart = Date.now();
        client.setTimeout(120);
        const readTimeout = waitForTimeout(client);
        setTimeout(() => server.write(Buffer.from('read activity')), 50);
        client.once('data', () => {});
        ok(await readTimeout >= 140, 'plaintext read should restart the idle timeout');
        ok(Date.now() - readStart >= 140);

        client.setTimeout(120);
        const writeStart = Date.now();
        const writeTimeout = waitForTimeout(client);
        setTimeout(() => client.write(Buffer.from('write activity')), 50);
        ok(await writeTimeout >= 140, 'plaintext write should restart the idle timeout');
        ok(Date.now() - writeStart >= 140);
    } finally {
        client.destroy();
        server.destroy();
    }
});

Deno.test({ name: 'tls: generic TLSSocket timeout validates duration and clears on destroy', timeout: 5000 }, async () => {
    const raw = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
    const socket = new tls.TLSSocket(raw);
    let events = 0;
    socket.on('timeout', () => events++);

    for (const timeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        throws(
            () => socket.setTimeout(timeout),
            (error: Error & { code?: string }) => error.code === 'ERR_OUT_OF_RANGE',
        );
        strictEqual(socket.timeout, timeout);
    }
    for (const timeout of ['10', null]) {
        throws(
            () => socket.setTimeout(timeout as never),
            (error: Error & { code?: string }) => error.code === 'ERR_INVALID_ARG_TYPE',
        );
        strictEqual(socket.timeout, timeout);
    }
    for (const timeout of [0, 30]) {
        for (const callback of [null, false, 'callback']) {
            throws(
                () => socket.setTimeout(timeout, callback as never),
                (error: Error & { code?: string }) => {
                    strictEqual(error.code, 'ERR_INVALID_ARG_TYPE');
                    ok(error.message.startsWith('The "callback" argument must be of type function.'));
                    return true;
                },
            );
            strictEqual(socket.timeout, timeout);
        }
    }

    socket.setTimeout(30);
    socket.destroy();
    await new Promise<void>((resolve) => setTimeout(resolve, 70));
    strictEqual(events, 0);
    strictEqual(socket.timeout, 30);
    ok(socket.destroyed);
    strictEqual(socket.setTimeout(-1, null as never), socket);
    strictEqual(socket.timeout, 30);
});

Deno.test({ name: 'tls: timeout overflow warns only when configured, not on activity', timeout: 5000 }, async () => {
    const { client, server } = await createTlsPair();
    const originalEmitWarning = process.emitWarning;
    const warnings: { message: string; name: unknown }[] = [];
    process.emitWarning = ((message: string, name?: unknown) => {
        warnings.push({ message, name });
    }) as typeof process.emitWarning;
    try {
        const duration = 2 ** 31;
        client.setTimeout(duration);
        strictEqual(client.timeout, duration);
        strictEqual(warnings.length, 1);
        strictEqual(warnings[0]?.name, 'TimeoutOverflowWarning');
        ok(warnings[0]?.message.startsWith(`${duration} does not fit into a 32-bit signed integer.\n`));
        ok(warnings[0]?.message.includes(String(2 ** 31 - 1)));

        client.write(Buffer.from('write activity'));
        const received = new Promise<void>((resolve) => client.once('data', () => resolve()));
        server.write(Buffer.from('read activity'));
        await received;
        strictEqual(warnings.length, 1);

        client.setTimeout(duration);
        strictEqual(warnings.length, 2);
        client.setTimeout(0);
        strictEqual(client.timeout, 0);
    } finally {
        process.emitWarning = originalEmitWarning;
        client.destroy();
        server.destroy();
    }
});
