import type { Server } from 'node:http';

export async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    return address.port;
}

export async function close(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}

export async function writeAll(conn: Deno.TcpConn, data: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < data.length) offset += await conn.write(data.subarray(offset));
}

export async function readUntil(conn: Deno.TcpConn, marker: string): Promise<string> {
    const buffer = new Uint8Array(65536);
    const decoder = new TextDecoder();
    let received = '';
    while (!received.includes(marker)) {
        const count = await conn.read(buffer);
        if (count === null) throw new Error(`connection closed before ${marker}`);
        received += decoder.decode(buffer.subarray(0, count));
    }
    return received;
}
