import { ok, rejects, strictEqual } from 'node:assert';
import { withTimeout } from '../_helpers/timeout.ts';

const ssl = import.meta.use('ssl');

function isSandboxSocketError(error: unknown): boolean {
    const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).toLowerCase();
    return message.includes('EPERM') || message.includes('operation not permitted');
}

for (const upgrade of [false, true]) {
Deno.test({ name: `deno tls: ${upgrade ? 'startTls upgrades and consumes a TCP connection' : 'listenTls and connectTls negotiate ALPN and exchange bytes'}`, timeout: 10000 }, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    let listener: Deno.TlsListener | undefined;
    let serverConn: Deno.TlsConn | undefined;
    let clientConn: Deno.TlsConn | undefined;
    let tcpConn: Deno.TcpConn | undefined;

    try {
        listener = Deno.listenTls({
            hostname: '127.0.0.1',
            port: 0,
            cert,
            key,
            alpnProtocols: ['deno', 'rocks'],
        });
    } catch (error) {
        if (isSandboxSocketError(error)) return;
        throw error;
    }

    try {
        const addr = listener.addr;
        strictEqual(addr.transport, 'tcp');
        strictEqual(addr.hostname, '127.0.0.1');
        ok(addr.port > 0);

        const accepted = listener.accept();
        const tlsOptions = {
            hostname: '127.0.0.1',
            caCerts: [cert],
            unsafelyDisableHostnameVerification: true,
            alpnProtocols: upgrade ? ['rocks'] : ['rocks', 'rises'],
        };
        if (upgrade) {
            tcpConn = await Deno.connect({ hostname: addr.hostname, port: addr.port });
            clientConn = await Deno.startTls(tcpConn, tlsOptions);
            await rejects(() => tcpConn!.write(new Uint8Array([1])), Deno.errors.BadResource);
        } else {
            clientConn = await Deno.connectTls({ ...tlsOptions, port: addr.port });
        }
        serverConn = await withTimeout(accepted, 5000);

        const [serverHandshake, clientHandshake] = await withTimeout(Promise.all([
            serverConn.handshake(),
            clientConn.handshake(),
        ]), 5000);
        strictEqual(serverHandshake.alpnProtocol, 'rocks');
        strictEqual(clientHandshake.alpnProtocol, 'rocks');

        const sender = upgrade ? clientConn : serverConn;
        const receiver = upgrade ? serverConn : clientConn;
        const text = upgrade ? 'upgrade' : 'secure';
        strictEqual(await sender.write(new TextEncoder().encode(text)), text.length);
        const buf = new Uint8Array(text.length);
        strictEqual(await withTimeout(receiver.read(buf), 5000), text.length);
        strictEqual(new TextDecoder().decode(buf), text);
    } catch (error) {
        if (isSandboxSocketError(error)) return;
        throw error;
    } finally {
        try { serverConn?.close(); } catch {}
        try { clientConn?.close(); } catch {}
        try { tcpConn?.close(); } catch {}
        try { listener?.close(); } catch {}
    }
});
}

Deno.test({ name: 'deno tls: handshake maps transport EOF to a Deno error', timeout: 10000 }, async () => {
    let listener: Deno.TcpListener | undefined;
    let serverConn: Deno.TcpConn | undefined;
    let clientConn: Deno.TlsConn | undefined;

    try {
        listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    } catch (error) {
        if (isSandboxSocketError(error)) return;
        throw error;
    }

    try {
        const accepted = listener.accept();
        clientConn = await Deno.connectTls({ hostname: '127.0.0.1', port: listener.addr.port });
        serverConn = await withTimeout(accepted, 5000);
        serverConn.close();

        await rejects(
            () => withTimeout(clientConn!.handshake(), 5000),
            (error: unknown) => error instanceof Deno.errors.UnexpectedEof || error instanceof Deno.errors.ConnectionReset,
        );
    } catch (error) {
        if (isSandboxSocketError(error)) return;
        throw error;
    } finally {
        try { serverConn?.close(); } catch {}
        try { clientConn?.close(); } catch {}
        try { listener?.close(); } catch {}
    }
});

Deno.test({ name: 'deno tls: startTls rejects while the TCP connection has a pending read', timeout: 10000 }, async () => {
    let listener: Deno.TcpListener | undefined;
    let serverConn: Deno.TcpConn | undefined;
    let clientConn: Deno.TcpConn | undefined;

    try {
        listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    } catch (error) {
        if (isSandboxSocketError(error)) return;
        throw error;
    }

    try {
        const addr = listener.addr;
        const accepted = listener.accept();
        clientConn = await Deno.connect({ hostname: '127.0.0.1', port: addr.port });
        serverConn = await withTimeout(accepted, 5000);

        const pendingRead = clientConn.read(new Uint8Array(16));
        await rejects(
            () => Deno.startTls(clientConn!, { hostname: '127.0.0.1' }),
            Deno.errors.Busy,
        );

        serverConn.close();
        strictEqual(await withTimeout(pendingRead, 5000), null);
    } catch (error) {
        if (isSandboxSocketError(error)) return;
        throw error;
    } finally {
        try { serverConn?.close(); } catch {}
        try { clientConn?.close(); } catch {}
        try { listener?.close(); } catch {}
    }
});
