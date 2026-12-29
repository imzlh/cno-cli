import { Buffer } from 'node:buffer';
import { createServer, type Socket } from 'node:net';
import { createServer as createTlsServer, type TlsOptions } from 'node:tls';
import { close, isLoopbackPermissionError, listenPort } from './network.ts';
import { withTimeout } from './timeout.ts';

const crypto = import.meta.use('crypto');
const engine = import.meta.use('engine');

interface PeerOptions {
    tls?: TlsOptions;
    connection?: string;
    headers?: string[];
    initial?: Uint8Array;
    onRequest?(head: string): void;
    onUpgrade?(peer: Socket): void;
}

export function readShortFrames(peer: Socket, receive: (frame: Buffer) => void): void {
    let pending: Buffer = Buffer.alloc(0);
    peer.on('data', (chunk: Buffer) => {
        let data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (data.length >= 2) {
            const length = data[1]! & 0x7f;
            if (!(data[1]! & 0x80) || length > 125) {
                peer.destroy();
                return;
            }
            if (data.length < length + 6) break;
            const frame = Buffer.alloc(length + 2);
            frame[0] = data[0]!;
            frame[1] = length;
            for (let index = 0; index < length; index++) {
                frame[index + 2] = data[index + 6]! ^ data[2 + (index & 3)]!;
            }
            receive(frame);
            data = data.subarray(6 + length);
        }
        pending = data;
    });
}

export async function withWebSocketServer(options: PeerOptions, run: (url: string) => Promise<void>): Promise<void> {
    const peers = new Set<Socket>();
    const accept = (peer: Socket) => {
        peers.add(peer);
        peer.on('error', () => {});
        peer.once('close', () => peers.delete(peer));
        let head = '';
        const upgrade = (chunk: Buffer) => {
            head += chunk.toString('latin1');
            if (head.length > 16384) return peer.destroy();
            if (!head.endsWith('\r\n\r\n')) return;
            peer.off('data', upgrade);
            const key = /^sec-websocket-key: (.+)\r?$/im.exec(head)?.[1];
            if (!key) return peer.destroy();
            options.onRequest?.(head);
            const digest = crypto.sha1(engine.encodeString(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'));
            const response = [
                'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket',
                'Connection: ' + (options.connection ?? 'Upgrade'),
                'Sec-WebSocket-Accept: ' + crypto.base64Encode(digest),
                ...(options.headers ?? []), '', '',
            ].join('\r\n');
            if (options.onUpgrade) options.onUpgrade(peer);
            else readShortFrames(peer, frame => peer.write(frame));
            if (!options.initial) return peer.write(response);
            const split = response.indexOf('Accept:') + 3;
            const rest = Buffer.concat([Buffer.from(response.slice(split)), options.initial]);
            peer.write(response.slice(0, split), () => peer.write(rest));
        };
        peer.on('data', upgrade);
    };
    const server = options.tls ? createTlsServer(options.tls, accept) : createServer(accept);
    let port: number;
    try {
        port = await listenPort(server);
    } catch (error) {
        if (isLoopbackPermissionError(error)) return;
        throw error;
    }
    try {
        const scheme = options.tls ? 'wss' : 'ws';
        await withTimeout(run(scheme + '://127.0.0.1:' + port + '/'), 7000, 'WebSocket exchange');
    } finally {
        for (const peer of peers) peer.destroy();
        await withTimeout(close(server), 1000, 'WebSocket server close');
    }
}

export function opened(socket: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
        socket.addEventListener('open', () => resolve(), { once: true });
        socket.addEventListener('error', () => reject(new Error('WebSocket open failed')), { once: true });
    });
}

export function closed(socket: WebSocket): Promise<CloseEvent> {
    return new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));
}
