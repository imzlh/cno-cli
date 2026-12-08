import type { Server } from 'node:net';

export function listen(server: Server, port = 0, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
        server.listen(port, host, () => resolve());
        server.once('error', reject);
    });
}

export function listenPort(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (!address || typeof address === 'string') reject(new Error('server did not expose a port'));
            else resolve(address.port);
        });
    });
}

export function close(server: Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

export async function withServer(server: Server, run: (port: number) => Promise<void>): Promise<void> {
    try {
        await listen(server);
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no port');
        await run(addr.port);
    } finally {
        await close(server);
    }
}

export function isLoopbackPermissionError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('EPERM') || message.includes('operation not permitted');
}
