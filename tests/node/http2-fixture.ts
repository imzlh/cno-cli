export function once<T extends unknown[]>(
    emitter: { once(event: string, listener: (...args: T) => void): unknown },
    event: string,
): Promise<T> {
    return new Promise(resolve => emitter.once(event, (...args: T) => resolve(args)));
}

export function closeServer(server: {
    readonly listening: boolean;
    close(callback?: (error?: Error) => void): unknown;
}): Promise<void> {
    if (!server.listening) return Promise.resolve();
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
