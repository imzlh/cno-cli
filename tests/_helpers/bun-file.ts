import { closeSync, openSync } from 'node:fs';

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
