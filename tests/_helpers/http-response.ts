import * as net from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';
import { concatBytes } from './bytes';

export { listen } from './http-connection';
export { close } from './network';

/** Send raw request bytes, collect the whole reply until the peer closes. */
export function rawExchange(port: number, request: string, timeoutMs = 10000): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        let settled = false;
        const sock = net.connect(port, '127.0.0.1');
        const finish = (error?: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { sock.destroy(); } catch { /* already gone */ }
            if (error) reject(error);
            else resolve(concatBytes(chunks));
        };
        const timer = setTimeout(() => finish(new Error(
            `HTTP response did not reach EOF within ${timeoutMs}ms; received ${chunks.reduce((total, chunk) => total + chunk.length, 0)} bytes`,
        )), timeoutMs);
        sock.on('connect', () => sock.write(request));
        sock.on('data', (d: Uint8Array) => chunks.push(d));
        sock.once('end', () => finish());
        sock.once('close', () => finish(new Error('HTTP response socket closed before EOF')));
        sock.once('error', error => finish(error));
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
