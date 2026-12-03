export async function within<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out`)), 1000);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
