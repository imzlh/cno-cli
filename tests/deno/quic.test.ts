import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { Worker } from 'node:worker_threads';
import { quicAvailable, tryLoadQuic } from '../../cno/src/utils/quic-native.ts';
import { quicConcurrentConnections, quicRoundTrip, within } from '../_helpers/quic.ts';

const ssl = import.meta.use('ssl');

Deno.test({
    name: 'Deno QUIC: verified endpoint round trip, ALPN, streams, datagrams and peer close',
    ignore: !quicAvailable(),
    timeout: 45000,
}, () => quicRoundTrip());

function supportsIpv6(): boolean {
    try {
        const socket = Deno.listenDatagram({ hostname: '::1', port: 0, transport: 'udp' });
        socket.close();
        return true;
    } catch (error) {
        if (error instanceof Error && /EAFNOSUPPORT|EADDRNOTAVAIL|ENETUNREACH|address family not supported|address not available|network is unreachable/i.test(error.message)) {
            return false;
        }
        throw error;
    }
}

Deno.test({
    name: 'Deno QUIC: IPv6 loopback round trip with an implicit client endpoint',
    ignore: !quicAvailable() || !supportsIpv6(),
    timeout: 45000,
}, () => quicRoundTrip('::1', true));

Deno.test({
    name: 'Deno QUIC: endpoint.close and listener.stop reject pending accepts',
    ignore: !quicAvailable(),
    timeout: 10000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    for (const method of ['close', 'stop'] as const) {
        const endpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
        try {
            const listener = endpoint.listen({ cert, key, alpnProtocols: ['cno-quic'] });
            const pending = listener.accept();
            const rejected = rejects(pending, /closed|stopped/i);
            if (method === 'close') endpoint.close();
            else listener.stop();
            await within(rejected, `pending accept after ${method}`, 3000);
            await rejects(listener.incoming(), /closed|stopped/i);
        } finally {
            endpoint.close();
        }
    }
});

for (const [name, serverProtocol, clientProtocol, serverName, trusted] of [
    ['incompatible ALPN protocols', 'server-only', 'client-only', 'localhost', true],
    ['untrusted certificates', 'cno-quic', 'cno-quic', 'localhost', false],
    ['hostname mismatches', 'cno-quic', 'cno-quic', 'wrong.example.invalid', true],
] as const) {
    Deno.test({
        name: `Deno QUIC: rejects ${name}`,
        ignore: !quicAvailable(),
        timeout: 15000,
    }, async () => {
        const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
        const endpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
        try {
            endpoint.listen({ cert, key, alpnProtocols: [serverProtocol] });
            await rejects(within(Deno.connectQuic({
                hostname: '127.0.0.1', port: endpoint.addr.port,
                serverName, caCerts: trusted ? [cert] : [], alpnProtocols: [clientProtocol],
            }), name, 10000), error => {
                ok(error instanceof Error);
                ok(!/timed out/.test(error.message), error.message);
                return true;
            });
        } finally {
            endpoint.close();
        }
    });
}

Deno.test({
    name: 'Deno QUIC: honors client bind port, reuses explicit endpoints and releases implicit endpoints',
    ignore: !quicAvailable(),
    timeout: 25000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const serverEndpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
    const reservation = Deno.listenDatagram({ hostname: '127.0.0.1', port: 0, transport: 'udp' });
    const localPort = (reservation.addr as Deno.NetAddr).port;
    reservation.close();
    const clientEndpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: localPort });
    try {
        const listenOptions = { cert, key, alpnProtocols: ['cno-quic'] };
        const listener = serverEndpoint.listen(listenOptions);
        const connectOptions = {
            hostname: '127.0.0.1', port: serverEndpoint.addr.port,
            serverName: 'localhost', alpnProtocols: ['cno-quic'],
        };
        for (let index = 0; index < 2; index++) {
            const [server, client] = await within(Promise.all([
                listener.accept(),
                Deno.connectQuic({
                    ...connectOptions, endpoint: clientEndpoint,
                    ...(index === 0 ? { caCerts: [cert] } : {}),
                }),
            ]), 'explicit QUIC endpoint connect', 5000);
            strictEqual(client.endpoint, clientEndpoint);
            strictEqual(clientEndpoint.addr.port, localPort);
            strictEqual(server.remoteAddr.port, localPort);
            client.close();
            await within(Promise.all([client.closed, server.closed]), 'explicit connection close', 5000);
        }
        const [server, implicit] = await within(Promise.all([
            listener.accept(),
            Deno.connectQuic({ ...connectOptions, caCerts: [cert] }),
        ]), 'implicit QUIC endpoint connect', 5000);
        implicit.close();
        await within(Promise.all([implicit.closed, server.closed]), 'implicit connection close', 5000);
        await Promise.resolve();
        throws(() => implicit.endpoint.listen(listenOptions), /endpoint closed/i);
    } finally {
        clientEndpoint.close();
        serverEndpoint.close();
    }
});

Deno.test({
    name: 'Deno QUIC: one endpoint isolates concurrent connections to the same peer',
    ignore: !quicAvailable(),
    timeout: 60000,
}, quicConcurrentConnections);

Deno.test({
    name: 'Deno QUIC: unread streams hold receive credit until consumption resumes',
    ignore: !quicAvailable(),
    timeout: 60000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const serverEndpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
    const clientEndpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
    const controllerClass = Reflect.get(globalThis, 'ReadableStreamDefaultController') as { prototype: object };
    const prototype = controllerClass.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'enqueue');
    ok(descriptor && typeof descriptor.value === 'function');
    let enqueuedBytes = 0;
    let server: Deno.QuicConn | undefined;
    let client: Deno.QuicConn | undefined;
    let incomingReader: ReadableStreamDefaultReader<Deno.QuicBidirectionalStream> | undefined;
    let streamReader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
    let writer: WritableStreamDefaultWriter<Uint8Array<ArrayBufferLike>> | undefined;
    Object.defineProperty(prototype, 'enqueue', {
        ...descriptor,
        value: function (this: unknown, chunk: unknown) {
            const result = Reflect.apply(descriptor.value, this, [chunk]);
            if (chunk instanceof Uint8Array) enqueuedBytes += chunk.byteLength;
            return result;
        },
    });
    try {
        const listener = serverEndpoint.listen({ cert, key, alpnProtocols: ['flow-control'] });
        [server, client] = await within(Promise.all([
            listener.accept(),
            Deno.connectQuic({
                hostname: '127.0.0.1', port: serverEndpoint.addr.port,
                serverName: 'localhost', caCerts: [cert], alpnProtocols: ['flow-control'],
                endpoint: clientEndpoint,
            }),
        ]), 'QUIC flow-control handshake');
        incomingReader = server.incomingBidirectionalStreams.getReader();
        const accepting = incomingReader.read();
        const outgoing = await client.createBidirectionalStream();
        writer = outgoing.writable.getWriter();
        const payloadBytes = 32 * 1024 * 1024;
        const chunk = new Uint8Array(64 * 1024).fill(65);
        const sending = (async () => {
            for (let sent = 0; sent < payloadBytes; sent += chunk.byteLength) await writer!.write(chunk);
            await writer!.close();
        })();
        const { value: incoming, done } = await within(accepting, 'QUIC flow-control stream');
        ok(!done && incoming);
        await new Promise(resolve => setTimeout(resolve, 100));
        strictEqual(enqueuedBytes, 0, 'unread bytes stay out of the ReadableStream queue');

        streamReader = incoming.readable.getReader();
        let receivedBytes = 0;
        const receiving = (async () => {
            for (;;) {
                const { value, done: finished } = await within(streamReader!.read(), 'QUIC flow-controlled read', 30000);
                if (finished) break;
                ok(value && value.byteLength > 0);
                strictEqual(value[0], 65);
                strictEqual(value[value.byteLength - 1], 65);
                receivedBytes += value.byteLength;
            }
        })();
        await within(Promise.all([sending, receiving]), 'QUIC receive-credit resume', 45000);
        strictEqual(receivedBytes, payloadBytes);
        strictEqual(enqueuedBytes, payloadBytes);

        const canceledAccept = incomingReader.read();
        const canceledOutgoing = await client.createBidirectionalStream();
        const canceledWriter = canceledOutgoing.writable.getWriter();
        const canceledSending = (async () => {
            for (let sent = 0; sent < payloadBytes; sent += chunk.byteLength) await canceledWriter.write(chunk);
        })().then(() => {}, () => {});
        const { value: canceledIncoming, done: canceledDone } = await within(canceledAccept, 'QUIC canceled stream');
        ok(!canceledDone && canceledIncoming);
        const canceledReader = canceledIncoming.readable.getReader();
        await new Promise(resolve => setTimeout(resolve, 100));
        strictEqual(enqueuedBytes, payloadBytes, 'canceled unread bytes stay out of the ReadableStream queue');
        const canceledWriterClosed = rejects(canceledWriter.closed, /stopped/i);
        await canceledReader.cancel(31);
        await within(canceledWriterClosed, 'QUIC stopped unread sender');
        await canceledSending;
        canceledReader.releaseLock();
        canceledWriter.releaseLock();

        const resumedAccept = incomingReader.read();
        const resumedOutgoing = await client.createBidirectionalStream();
        const resumedWriter = resumedOutgoing.writable.getWriter();
        const resumedReaderPromise = within(resumedAccept, 'QUIC stream after cancel');
        await resumedWriter.write(new Uint8Array([66]));
        await resumedWriter.close();
        const { value: resumedIncoming, done: resumedDone } = await resumedReaderPromise;
        ok(!resumedDone && resumedIncoming);
        const resumedReader = resumedIncoming.readable.getReader();
        deepStrictEqual((await within(resumedReader.read(), 'QUIC data after cancel')).value, new Uint8Array([66]));
        strictEqual((await within(resumedReader.read(), 'QUIC FIN after cancel')).done, true);
        strictEqual(enqueuedBytes, payloadBytes + 1);
        resumedReader.releaseLock();
        resumedWriter.releaseLock();
    } finally {
        Object.defineProperty(prototype, 'enqueue', descriptor);
        incomingReader?.releaseLock();
        streamReader?.releaseLock();
        writer?.releaseLock();
        client?.close();
        server?.close();
        clientEndpoint.close();
        serverEndpoint.close();
    }
});

Deno.test({
    name: 'Deno QUIC native: retired stream credit cannot consume sibling credit',
    ignore: !quicAvailable(),
    timeout: 15000,
}, async () => {
    const nativeQuic = tryLoadQuic();
    ok(nativeQuic);
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const serverSocket = new nativeQuic.Socket({
        isServer: true,
        host: '127.0.0.1',
        port: 0,
        cert,
        key,
        alpnProtocols: ['credit-ledger'],
        deferReceiveCredit: true,
    });
    const address = serverSocket.localAddress;
    ok(address);
    type NativeConnection = ReturnType<typeof serverSocket.connect>;
    const clientSocket = new nativeQuic.Socket({
        host: '127.0.0.1',
        port: 0,
        alpnProtocols: ['credit-ledger'],
        verifyPeer: true,
        caCerts: [cert],
        deferReceiveCredit: true,
    });
    const accepted = Promise.withResolvers<NativeConnection>();
    const connected = Promise.withResolvers<void>();
    const dataWaiters = new Map<number, PromiseWithResolvers<{ bytes: Uint8Array; fin: boolean }>>();
    const resetWaiters = new Map<number, PromiseWithResolvers<number>>();
    serverSocket.onconnection = connection => {
        connection.ondata = (streamId, bytes, fin) => dataWaiters.get(streamId)?.resolve({ bytes, fin });
        connection.onstreamreset = (streamId, errorCode) => resetWaiters.get(streamId)?.resolve(errorCode);
        accepted.resolve(connection);
    };
    let clientConnection: CModuleExternalQuic.Connection | undefined;
    try {
        clientConnection = clientSocket.connect('127.0.0.1', address.port, 'localhost');
        clientConnection.onconnected = () => connected.resolve();
        const [serverConnection] = await within(Promise.all([accepted.promise, connected.promise]), 'native QUIC credit handshake');

        const finishedId = clientConnection.openStream(false);
        const finishedData = Promise.withResolvers<{ bytes: Uint8Array; fin: boolean }>();
        dataWaiters.set(finishedId, finishedData);
        clientConnection.sendStream(finishedId, new Uint8Array([1]), true);
        const finished = await within(finishedData.promise, 'finished native QUIC stream');
        strictEqual(finished.fin, true);
        strictEqual(finished.bytes[0], 1);

        const siblingId = clientConnection.openStream(false);
        const siblingData = Promise.withResolvers<{ bytes: Uint8Array; fin: boolean }>();
        dataWaiters.set(siblingId, siblingData);
        clientConnection.sendStream(siblingId, new Uint8Array([2]));
        const sibling = await within(siblingData.promise, 'sibling native QUIC stream');
        strictEqual(sibling.fin, false);
        strictEqual(sibling.bytes[0], 2);

        throws(() => serverConnection.consumeStream(finishedId, 2), /invalid QUIC stream consumption/);
        const reset = Promise.withResolvers<number>();
        resetWaiters.set(siblingId, reset);
        clientConnection.resetStream(siblingId, 23);
        strictEqual(await within(reset.promise, 'sibling native QUIC reset'), 23);
        throws(() => serverConnection.consumeStream(siblingId, 1), /invalid QUIC stream consumption/);
        serverConnection.consumeStream(finishedId, 1);
        throws(() => serverConnection.consumeStream(finishedId, 1), /invalid QUIC stream consumption/);
    } finally {
        clientConnection?.close(0, 'credit test complete');
        clientSocket.close();
        serverSocket.close();
    }
});

Deno.test({
    name: 'Deno QUIC: idle expiry settles pending operations and preserves reusable endpoints',
    ignore: !quicAvailable(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const serverEndpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
    const clientEndpoint = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
    try {
        const listener = serverEndpoint.listen({ cert, key, alpnProtocols: ['cno-quic'], maxIdleTimeout: 200 });
        for (let index = 0; index < 3; index++) {
            const implicit = index === 2;
            const [server, client] = await within(Promise.all([
                listener.accept(),
                Deno.connectQuic({
                    endpoint: implicit ? undefined : clientEndpoint,
                    hostname: '127.0.0.1', port: serverEndpoint.addr.port,
                    serverName: 'localhost', alpnProtocols: ['cno-quic'], maxIdleTimeout: 200,
                    ...(index !== 1 ? { caCerts: [cert] } : {}),
                }),
            ]), 'QUIC idle connection handshake', 5000);
            const incomingReader = server.incomingBidirectionalStreams.getReader();
            const receiving = incomingReader.read();
            const outgoing = await client.createBidirectionalStream();
            const writer = outgoing.writable.getWriter();
            await writer.write(new Uint8Array([1]));
            const { value: incoming, done } = await within(receiving, 'QUIC stream before idle expiry', 3000);
            ok(!done && incoming);
            const streamReader = incoming.readable.getReader();
            strictEqual((await within(streamReader.read(), 'QUIC data before idle expiry', 3000)).value?.[0], 1);
            const receiveRejected = rejects(streamReader.read(), /closed|timeout|timed out/i);
            const sendRejected = rejects(writer.closed, /closed|timeout|timed out/i);
            const datagramsRejected = rejects(client.readDatagram(), /QUIC.*closed|timeout|timed out/i);
            const incomingClosed = incomingReader.read();
            await within(Promise.all([
                client.closed, server.closed, datagramsRejected, receiveRejected, sendRejected,
                incomingClosed.then(result => strictEqual(result.done, true)),
            ]), 'QUIC idle expiry notification', 5000);
            incomingReader.releaseLock();
            streamReader.releaseLock();
            writer.releaseLock();
            await rejects(client.createBidirectionalStream(), /closed/i);
            if (implicit) {
                await Promise.resolve();
                throws(() => client.endpoint.listen({ cert, key }), /endpoint closed/i);
            } else {
                strictEqual(client.endpoint, clientEndpoint);
            }
        }
    } finally {
        clientEndpoint.close();
        serverEndpoint.close();
    }
});

Deno.test({
    name: 'Deno QUIC: compiled transport works in workers and releases live handles on terminate',
    ignore: !quicAvailable(),
    timeout: 30000,
}, async () => {
    for (let index = 0; index < 3; index++) {
        const worker = new Worker(new URL('./fixtures/quic-worker.ts', import.meta.url));
        try {
            const message = await within(new Promise<{ port: number; protocol: string }>((resolve, reject) => {
                worker.once('message', resolve);
                worker.once('error', reject);
                worker.once('exit', code => reject(new Error(`QUIC worker exited before readiness (${code})`)));
            }), 'QUIC worker ready', 10000);
            ok(message.port > 0);
            strictEqual(message.protocol, 'cno-quic-worker');
            strictEqual(await within(worker.terminate(), 'QUIC worker terminate', 5000), 1);
        } finally {
            await worker.terminate();
        }
    }
});
