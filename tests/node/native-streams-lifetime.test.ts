import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { promiseHooks } from 'node:v8';

const engine = import.meta.use('engine');
const { TCP } = import.meta.use('streams');
const timers = import.meta.use('timers');
const tick = (): Promise<void> => new Promise((resolve) => timers.setTimeout(resolve, 5));

async function collectClosedStreams(): Promise<void> {
    // Let libuv finish uv_close and leave the job that created the WeakRefs.
    await tick();
    engine.gc.run();
    await tick();
    engine.gc.run();
}

Deno.test({
    name: 'native streams: pending-read probes preserve data and report EOF and closure',
    timeout: 10000,
}, async () => {
    const server = new TCP();
    const client = new TCP();
    let peer: CModuleStreams.Stream | undefined;
    let acceptError: unknown;
    const deadline = Date.now() + 3000;
    const timeout = timers.setTimeout(() => {
        client.close();
        peer?.close();
        server.close();
    }, 3000);
    try {
        server.bind({ ip: '127.0.0.1', port: 0 });
        server.onconnection = (error, socket) => {
            if (error) acceptError = error;
            else peer = socket;
        };
        server.listen();
        await client.connect(server.sockname);
        while (!peer && !acceptError && Date.now() < deadline) await tick();
        if (acceptError) throw acceptError;
        ok(peer, 'the server must accept before the readiness deadline');
        strictEqual(client.hasPendingRead(), false, 'an idle connected socket has nothing to read');

        const bytes = new Uint8Array([0x00, 0x41, 0x7f, 0x80, 0xff]);
        await peer.write(bytes);
        while (!client.hasPendingRead() && Date.now() < deadline) await tick();
        for (let probe = 0; probe < 3; probe++) {
            strictEqual(client.hasPendingRead(), true, 'probing must leave pending bytes untouched');
        }
        const received = new Uint8Array(bytes.length);
        let offset = 0;
        while (offset < received.length) {
            const count = await client.read(received.subarray(offset));
            ok(count > 0, 'the stream must retain every byte after repeated probes');
            offset += count;
        }
        deepStrictEqual(received, bytes);
        strictEqual(client.hasPendingRead(), false, 'consuming all bytes restores the idle state');

        await peer.shutdown();
        while (!client.hasPendingRead() && Date.now() < deadline) await tick();
        strictEqual(client.hasPendingRead(), true, 'remote EOF must be visible before a read');
        strictEqual(await client.read(new Uint8Array(1)), 0);
        client.close();
        strictEqual(client.hasPendingRead(), true, 'a closing socket cannot be reused');
        await tick();
        strictEqual(client.hasPendingRead(), true, 'a closed socket cannot be reused');
    } finally {
        timers.clearTimeout(timeout);
        client.close();
        peer?.close();
        server.close();
        await tick();
    }
});

Deno.test({
    name: 'native streams: connect releases its pin when a promise hook starts reading',
    timeout: 10000,
}, async () => {
    const server = new TCP();
    server.bind({ ip: '127.0.0.1', port: 0 });
    server.onconnection = (error, peer) => {
        if (error) throw error;
        peer.close();
    };
    server.listen();
    const address = server.sockname;

    async function connectAndClose(): Promise<WeakRef<CModuleStreams.TCP>> {
        const client = new TCP();
        const ref = new WeakRef(client);
        let pending: Promise<void> | undefined;
        let started = false;
        let hookError: unknown;
        client.onread = () => {};
        const stop = promiseHooks.onSettled((promise) => {
            if (promise !== pending) return;
            try {
                // This executes inside the native connect callback, before
                // its operation pin is released, unlike a .then() callback.
                client.startRead();
                started = true;
            } catch (error) {
                hookError = error;
            }
        });
        try {
            pending = client.connect(address);
            await pending;
            if (hookError) throw hookError;
            ok(started, 'the synchronous hook must have started the read');
        } finally {
            stop();
            client.close();
        }
        return ref;
    }

    try {
        const refs: WeakRef<CModuleStreams.TCP>[] = [];
        for (let i = 0; i < 8; i++) refs.push(await connectAndClose());
        await collectClosedStreams();
        strictEqual(refs.filter((ref) => ref.deref() !== undefined).length, 0,
            'closed TCP wrappers must be collectible after both connect and read pins are released');
    } finally {
        server.close();
        await tick();
    }
});

Deno.test({
    name: 'native streams: a read started by a connect hook stays alive until close',
    timeout: 10000,
}, async () => {
    const server = new TCP();
    let peer: CModuleStreams.Stream | undefined;
    server.bind({ ip: '127.0.0.1', port: 0 });
    server.onconnection = (error, client) => {
        if (error) throw error;
        peer = client;
    };
    server.listen();

    let received = 0;
    let readError: unknown;
    async function connectAndDrop(): Promise<WeakRef<CModuleStreams.TCP>> {
        const client = new TCP();
        const ref = new WeakRef(client);
        let pending: Promise<void> | undefined;
        client.onread = (data, error) => {
            if (error) readError = error;
            if (data) received += data.byteLength;
            ref.deref()?.close();
        };
        const stop = promiseHooks.onSettled((promise) => {
            if (promise === pending) client.startRead();
        });
        try {
            pending = client.connect(server.sockname);
            await pending;
        } catch (error) {
            client.close();
            throw error;
        } finally {
            stop();
        }
        return ref;
    }

    let ref: WeakRef<CModuleStreams.TCP> | undefined;
    try {
        ref = await connectAndDrop();
        await collectClosedStreams();
        ok(ref.deref(), 'an active read must keep the TCP wrapper alive');
        ok(peer, 'the server must have accepted the connection');
        await peer.write(new Uint8Array([0x41]));
        const deadline = Date.now() + 3000;
        while (received === 0 && !readError && Date.now() < deadline) await tick();
        if (readError) throw readError;
        strictEqual(received, 1, 'the read callback must still receive data after GC');
        await collectClosedStreams();
        strictEqual(ref.deref(), undefined, 'the read pin must be released after close');
    } finally {
        ref?.deref()?.close();
        peer?.close();
        server.close();
        await tick();
    }
});
