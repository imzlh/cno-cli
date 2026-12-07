import { clearTimeout, setTimeout } from 'node:timers';

export async function withTimeout<T>(promise: Promise<T>, ms = 3000, label?: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(
                    label === undefined ? `timed out after ${ms}ms` : `${label} timed out after ${ms}ms`,
                )), ms);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
