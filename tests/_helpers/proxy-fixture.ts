import { lookup } from 'node:dns';
import { connect, type Server, type Socket } from 'node:net';

export class SocketReader {
    private buffer = Buffer.alloc(0);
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
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.wake();
    };
}

export interface ListeningServer { server: Server; port: number; }

/** Try every resolved address because cno's node:net only dials addresses[0]. */
export async function connectUpstream(port: number, host: string): Promise<Socket> {
    const addresses = await new Promise<Array<{ address: string }>>(resolve => {
        lookup(host, { all: true }, (error, result) => resolve(error ? [{ address: host }] : result));
    });
    let failure: unknown = null;
    for (const { address } of addresses.length ? addresses : [{ address: host }]) {
        try {
            return await new Promise<Socket>((resolve, reject) => {
                const socket = connect(port, address);
                socket.once('connect', () => resolve(socket));
                socket.once('error', reject);
            });
        } catch (error) { failure = error; }
    }
    throw failure ?? new Error(`upstream connect failed for ${host}:${port}`);
}

export async function listenServer(server: Server): Promise<ListeningServer | null> {
    try {
        await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    } catch (error) {
        if (String(error).includes('EPERM') || String(error).includes('operation not permitted')) return null;
        throw error;
    }
    return { server, port: (server.address() as { port: number }).port };
}
