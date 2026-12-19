import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { setTimeout } from 'node:timers';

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

function isLoopbackPermissionError(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const code = Reflect.get(error, 'code');
    return code === 'EPERM' || code === 'EACCES';
}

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
        if (isLoopbackPermissionError(error)) return null;
        throw error;
    }
    return { server, port: (server.address() as { port: number }).port };
}

export async function probeLoopbackAccess(): Promise<boolean> {
    const server = createServer();
    try {
        return (await listenServer(server)) !== null;
    } finally {
        if (server.listening) {
            await new Promise<void>((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
            });
        }
    }
}

export function handleTargetSocket(socket: Socket): void {
    const reader = new SocketReader(socket);
    void reader.readUntil(Buffer.from('\r\n\r\n')).then(request => {
        const text = request.toString();
        if (text.startsWith('GET /sse ')) {
            socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: proxy-sse\n\n');
            return;
        }
        if (text.startsWith('GET /ws ')) {
            const key = text.match(/sec-websocket-key:\s*([^\r\n]+)/i)?.[1];
            if (!key) { socket.destroy(); return; }
            const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
            socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
            setTimeout(() => socket.write(Buffer.from([0x81, 0x08, ...Buffer.from('proxy-ws')])), 10);
            return;
        }
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nproxy-ok');
    }).catch(() => socket.destroy());
}

export interface HttpProxyRequests {
    connects: string[];
    forwards: string[];
    authorizations: string[];
}

export function handleHttpProxySocket(socket: Socket, { connects, forwards, authorizations }: HttpProxyRequests): void {
    // SocketReader consumes only the first request head; then we pipe the rest.
    const reader = new SocketReader(socket);
    void reader.readUntil(Buffer.from('\r\n\r\n')).then(async request => {
        const text = request.toString();
        const authorization = text.match(/^proxy-authorization:\s*([^\r\n]+)/im)?.[1];
        if (authorization) authorizations.push(authorization);
        const authority = text.match(/^CONNECT\s+([^\s]+)/)?.[1];
        const absoluteTarget = text.match(/^GET\s+(https?:\/\/[^\s]+)\s+HTTP\/1\.1/)?.[1];
        if (!authority && !absoluteTarget) { socket.destroy(); return; }
        const target = authority ? null : new URL(absoluteTarget!);
        if (authority) connects.push(authority);
        else forwards.push(absoluteTarget!);
        const separator = authority?.lastIndexOf(':') ?? -1;
        const host = authority ? authority.slice(0, separator).replace(/^\[(.*)\]$/, '$1') : target!.hostname;
        const port = authority ? Number(authority.slice(separator + 1)) : Number(target!.port || 80);
        const upstream = await connectUpstream(port, host);
        upstream.on('error', () => socket.destroy());
        // Detach reader and pause before 200 so TLS ClientHello cannot race past us.
        const leftover = reader.takeRest();
        socket.pause();
        if (authority) socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        else upstream.write(request.toString().replace(absoluteTarget!, `${target!.pathname}${target!.search}`));
        if (leftover.length) upstream.write(leftover);
        socket.pipe(upstream).pipe(socket);
        socket.resume();
    }).catch(() => socket.destroy());
}
