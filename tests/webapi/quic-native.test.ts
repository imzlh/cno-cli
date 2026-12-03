/**
 * QUIC native gate + public surface (WebTransport / Deno.QuicEndpoint).
 * Fail-closed runs via __forceQuicUnavailable (same requireQuic path as embed OFF).
 */
import { ok, strictEqual, throws } from 'node:assert';
import {
    quicAvailable,
    requireQuic,
    tryLoadQuic,
    __forceQuicUnavailable,
} from '../../cno/src/utils/quic-native.ts';
import { within } from '../_helpers/quic.ts';

const ssl = import.meta.use('ssl');

for (const [name, run] of [
    ['quic: requireQuic fails closed when gate forced missing', () => requireQuic()],
    ['quic: WebTransport fails closed without native', () => new WebTransport('https://127.0.0.1:4433/')],
    ['quic: Deno.QuicEndpoint.listen fails closed without native', () => {
        const ep = new Deno.QuicEndpoint({ hostname: '127.0.0.1', port: 0 });
        ep.listen({
            cert: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
            key: '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n',
            alpnProtocols: ['cno-quic'],
        });
    }],
] satisfies Array<[string, () => unknown]>) {
    Deno.test(name, () => {
        __forceQuicUnavailable(true);
        try {
            throws(run, /QUIC|CNO_EMBED_EXT_QUIC|not available/i);
            strictEqual(tryLoadQuic(), null);
            strictEqual(quicAvailable(), false);
        } finally {
            __forceQuicUnavailable(false);
        }
    });
}

Deno.test({
    name: 'quic: native options preserve getter errors and reject invalid transport values',
    ignore: !quicAvailable(),
}, () => {
    const mod = tryLoadQuic();
    strictEqual(requireQuic(), mod);
    const { Socket } = requireQuic();
    const marker = new Error('host getter marker');
    const options: CModuleExternalQuic.SocketOptions = {};
    Object.defineProperty(options, 'host', {
        get() {
            throw marker;
        },
    });

    throws(() => new Socket(options), error => error === marker);
    throws(() => Reflect.construct(Socket, [null]), /options must be an object/i);
    throws(
        () => Reflect.construct(Socket, [{ transport: 1 }]),
        /transport must be an object/i,
    );
    throws(
        () => Reflect.construct(Socket, [{ transport: { cc: 'bbr' } }]),
        /unknown congestion control algorithm/i,
    );
    for (const alpnProtocols of [[''], ['a'.repeat(256)], [1], 'h3']) {
        throws(
            () => Reflect.construct(Socket, [{ alpnProtocols }]),
            /ALPN|alpnProtocols/,
        );
    }
    const protocolMarker = new Error('ALPN getter marker');
    const protocols = ['cno-quic'];
    Object.defineProperty(protocols, '0', { get() { throw protocolMarker; } });
    throws(() => new Socket({ alpnProtocols: protocols }), error => error === protocolMarker);
});

Deno.test({
    name: 'quic: connect coercion can close its socket without use-after-free',
    ignore: !quicAvailable(),
}, () => {
    const { Socket } = requireQuic();
    const sock = new Socket({ host: '127.0.0.1', port: 0 });
    const closingPort = {
        valueOf() {
            sock.close();
            return 4433;
        },
    };

    throws(
        () => Reflect.apply(sock.connect, sock, ['127.0.0.1', closingPort]),
        /socket.*closed|closed.*socket/i,
    );
    strictEqual(sock.close(), undefined);
    throws(() => Reflect.apply(sock.close, {}, []), TypeError);
});

Deno.test({
    name: 'quic: Socket.close leaves Connection methods safe (no UAF)',
    ignore: !quicAvailable(),
    timeout: 15000,
}, async () => {
    let server: CModuleExternalQuic.Socket | undefined;
    let client: CModuleExternalQuic.Socket | undefined;
    let peer: CModuleExternalQuic.Connection | null = null;
    let conn: CModuleExternalQuic.Connection | undefined;
    try {
        const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
        const { Socket } = requireQuic();
        server = new Socket({
            isServer: true, host: '127.0.0.1', port: 0, cert, key, alpn: 'cno-quic',
        });
        server.onconnection = (connection) => { peer = connection; };
        const port = server.localAddress!.port;
        client = new Socket({ host: '127.0.0.1', port: 0, alpn: 'cno-quic', caCerts: [cert] });
        conn = client.connect('127.0.0.1', port, 'localhost');
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('hs timeout')), 8000);
            conn!.onconnected = () => { clearTimeout(t); resolve(); };
            conn!.onerror = (message) => { clearTimeout(t); reject(new Error(String(message))); };
        });
        // Close sockets while Connection JS objects still live.
        client.close();
        server.close();
        // Methods must not crash (opaque cleared / qconn gone).
        try { conn.openStream(true); } catch { /* may throw or no-op */ }
        try { conn.close(); } catch { /* */ }
        try { peer?.close(); } catch { /* */ }
        ok(true);
    } finally {
        try { conn?.close(); } catch { /* already closed */ }
        try { peer?.close(); } catch { /* already closed */ }
        try { client?.close(); } catch { /* already closed */ }
        try { server?.close(); } catch { /* already closed */ }
    }
});

Deno.test({
    name: 'quic: address-in-use is catchable and preserves the original listener',
    ignore: !quicAvailable(),
    timeout: 15000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const { Socket } = requireQuic();
    const options = { isServer: true, host: '127.0.0.1', port: 0, cert, key, alpn: 'cno-quic' };
    const server = new Socket(options);
    let client: CModuleExternalQuic.Socket | undefined;
    try {
        const port = server.localAddress!.port;
        throws(() => new Socket({ ...options, port }), /EADDRINUSE|address already in use/i);
        strictEqual(server.localAddress!.port, port);
        client = new Socket({ host: '127.0.0.1', port: 0, caCerts: [cert], alpn: 'cno-quic' });
        const conn = client.connect('127.0.0.1', port, 'localhost');
        await within(new Promise<void>((resolve, reject) => {
            conn.onconnected = resolve;
            conn.onerror = message => reject(new Error(message));
        }), 'handshake after address-in-use', 10000);
        strictEqual(conn.protocol, 'cno-quic');
    } finally {
        client?.close();
        server.close();
    }
});
