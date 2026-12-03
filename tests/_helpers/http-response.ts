import type { Server } from 'node:http';
import * as net from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';

export function listen(server: Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') reject(new Error('no port'));
            else resolve(addr.port);
        });
        server.once('error', reject);
    });
}
export const close = (s: Server): Promise<void> => new Promise((r) => s.close(() => r()));

/** Send raw request bytes, collect the whole reply until the peer closes. */
export function rawExchange(port: number, request: string, timeoutMs = 10000): Promise<Uint8Array> {
    return new Promise((resolve) => {
        const chunks: Uint8Array[] = [];
        let settled = false;
        const sock = net.connect(port, '127.0.0.1');
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { sock.destroy(); } catch { /* already gone */ }
            let total = 0;
            for (const c of chunks) total += c.length;
            const out = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { out.set(c, off); off += c.length; }
            resolve(out);
        };
        const timer = setTimeout(finish, timeoutMs);
        sock.on('connect', () => sock.write(request));
        sock.on('data', (d: Uint8Array) => chunks.push(d));
        sock.on('close', finish);
        sock.on('error', finish);
    });
}

export const text = (b: Uint8Array): string => {
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
};

/** Byte offset just past the head, or -1. */
export function headEnd(raw: Uint8Array): number {
    const t = text(raw);
    const i = t.indexOf('\r\n\r\n');
    return i < 0 ? -1 : i + 4;
}
