import { closeSync, openSync } from 'node:fs';

export function findPositiveSizePseudoFile(): { path: string; bytes: Uint8Array } | undefined {
    if (Deno.build.os !== 'linux') return undefined;
    for (const path of [
        '/sys/devices/system/cpu/online',
        '/sys/devices/system/node/online',
        '/sys/kernel/mm/lru_gen/enabled',
        '/sys/kernel/uevent_seqnum',
    ]) {
        try {
            const stat = Deno.statSync(path);
            const bytes = Deno.readFileSync(path);
            if (stat.isFile && stat.size > 0 && bytes.byteLength > 1 && bytes.byteLength !== stat.size) {
                return { path, bytes };
            }
        } catch {}
    }
    return undefined;
}

export async function withDescriptor<T>(
    path: string,
    flags: 'r' | 'r+',
    run: (fd: number) => T | Promise<T>,
): Promise<T> {
    const fd = openSync(path, flags);
    try {
        return await run(fd);
    } finally {
        closeSync(fd);
    }
}
