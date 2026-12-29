import { ok, rejects, strictEqual } from 'node:assert';
import { withTimeout } from '../_helpers/timeout.ts';

const ssl = import.meta.use('ssl');
const algorithm = import.meta.use('algorithm');
const hostname = '127.0.0.1';

async function exchangeBurst(sender: Deno.TlsConn, receiver: Deno.TlsConn) {
    const payload = new Uint8Array(256 * 1024 + 113);
    for (let index = 0; index < payload.length; index++) payload[index] = index % 251;

    const transport: CModuleStreams.TCP = Reflect.get(receiver, '$rawPipe');
    const stop = transport.stopRead;
    const paused = Promise.withResolvers<void>();
    transport.stopRead = () => {
        transport.stopRead = stop;
        transport.stopRead();
        paused.resolve();
    };
    strictEqual(await sender.write(payload), payload.length);
    await paused.promise;

    const received = new Uint8Array(payload.length);
    strictEqual(await receiver.read(received.subarray(0, 1)), 1);
    for (let offset = 1; offset < received.length;) {
        const count = await receiver.read(received.subarray(offset, offset + 20001));
        ok(count);
        offset += count;
    }
    ok(algorithm.bytesEqual(received, payload));
}

for (const upgrade of [false, true]) {
    const name = upgrade ? 'startTls consumes a TCP connection' : 'ALPN and partial reads across backpressure';
    Deno.test({ name: `deno tls: ${name}`, timeout: 10000 }, async () => {
        const { cert, key } = ssl.createSelfSignedCert({ commonName: hostname, days: 1 });
        const listener = Deno.listenTls({ hostname, port: 0, cert, key, alpnProtocols: ['deno', 'rocks'] });
        let server: Deno.TlsConn | undefined;
        let client: Deno.TlsConn | undefined;
        let tcp: Deno.TcpConn | undefined;
        try {
            const { port } = listener.addr;
            const accepted = listener.accept();
            const options = {
                hostname,
                caCerts: [cert],
                unsafelyDisableHostnameVerification: true,
                alpnProtocols: upgrade ? ['rocks'] : ['rocks', 'rises'],
            };
            if (upgrade) {
                tcp = await Deno.connect({ hostname, port });
                client = await Deno.startTls(tcp, options);
                await rejects(tcp.write(new Uint8Array([1])), Deno.errors.BadResource);
            } else {
                client = await Deno.connectTls({ ...options, port });
            }
            server = await withTimeout(accepted, 5000);
            const handshakes = await withTimeout(Promise.all([server.handshake(), client.handshake()]), 5000);
            for (const handshake of handshakes) strictEqual(handshake.alpnProtocol, 'rocks');

            if (upgrade) {
                const bytes = Uint8Array.of(11, 22, 33);
                const reader = server.readable.getReader();
                strictEqual(await client.write(bytes), bytes.length);
                const result = await withTimeout(reader.read(), 5000);
                ok(!result.done && algorithm.bytesEqual(result.value, bytes));
            } else {
                await withTimeout(exchangeBurst(server, client), 5000, 'TLS backpressure');
            }
        } finally {
            listener.close();
            tcp?.close();
            await Promise.all([server?.close(), client?.close()]);
        }
    });
}

Deno.test({ name: 'deno tls: handshake maps transport EOF to a Deno error', timeout: 10000 }, async () => {
    const listener = Deno.listen({ hostname, port: 0 });
    let client: Deno.TlsConn | undefined;
    try {
        const accepted = listener.accept();
        client = await Deno.connectTls({ hostname, port: listener.addr.port });
        const server = await withTimeout(accepted, 5000);
        server.close();
        await rejects(
            withTimeout(client.handshake(), 5000),
            (error: unknown) => error instanceof Deno.errors.UnexpectedEof || error instanceof Deno.errors.ConnectionReset,
        );
    } finally {
        listener.close();
        await client?.close();
    }
});

Deno.test({ name: 'deno tls: startTls rejects while the TCP connection has a pending read', timeout: 10000 }, async () => {
    const listener = Deno.listen({ hostname, port: 0 });
    let server: Deno.TcpConn | undefined;
    let client: Deno.TcpConn | undefined;
    try {
        const accepted = listener.accept();
        client = await Deno.connect({ hostname, port: listener.addr.port });
        server = await withTimeout(accepted, 5000);
        const pendingRead = client.read(new Uint8Array(16));
        await rejects(Deno.startTls(client, { hostname }), Deno.errors.Busy);
        server.close();
        strictEqual(await withTimeout(pendingRead, 5000), null);
    } finally {
        server?.close();
        client?.close();
        listener.close();
    }
});
