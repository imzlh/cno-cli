import { createServer as createTlsServer, type Server } from 'node:tls';
import type { Socket } from 'node:net';

const ssl = import.meta.use('ssl');

export async function listenTls(commonName: string): Promise<{ server: Server; port: number; cert: string } | null> {
    const { cert, key } = ssl.createSelfSignedCert({ commonName, days: 1 });
    const server = createTlsServer({ cert, key }, (socket: Socket) => {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
    });
    server.on('tlsClientError', () => {});
    const port = await new Promise<number | null>(resolve => {
        server.on('error', () => resolve(null));
        server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
    return port === null ? null : { server, port, cert };
}
