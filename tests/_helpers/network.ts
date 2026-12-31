import type { Server, Socket } from 'node:net';

export class SocketReader {
    private buffer: Buffer = Buffer.alloc(0);
    private waiters: Array<() => void> = [];
    private error: Error | null = null;

    constructor(private readonly socket: Socket) {
        socket.on('data', this.onData);
        socket.on('error', error => { this.error = error; this.wake(); });
        socket.on('close', () => { this.error ??= new Error('socket closed'); this.wake(); });
    }

    private wake(): void { for (const waiter of this.waiters.splice(0)) waiter(); }

    private async waitFor(predicate: () => boolean): Promise<void> {
        while (!predicate()) {
            if (this.error) throw this.error;
            await new Promise<void>(resolve => this.waiters.push(resolve));
        }
    }

    async read(size: number): Promise<Buffer> {
        await this.waitFor(() => this.buffer.length >= size);
        const result = this.buffer.subarray(0, size);
        this.buffer = this.buffer.subarray(size);
        return result;
    }

    async readUntil(marker: Buffer): Promise<Buffer> {
        let index = -1;
        await this.waitFor(() => (index = this.buffer.indexOf(marker)) >= 0);
        const end = index + marker.length;
        const result = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end);
        return result;
    }

    /** Detach from socket and return any unread bytes (e.g. TLS ClientHello after CONNECT). */
    takeRest(): Buffer {
        this.socket.removeListener('data', this.onData);
        const rest = this.buffer;
        this.buffer = Buffer.alloc(0);
        return rest;
    }

    private onData = (chunk: Buffer) => {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        this.wake();
    };
}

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
