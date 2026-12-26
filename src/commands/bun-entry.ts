import { readEnv } from '../../cts/src/utils/env';

interface BunEntryHost {
    serve(options: object): { url: URL; port: number };
}

export function createBunEntryHandler() {
    const production = readEnv('BUN_ENV') === 'production' || readEnv('NODE_ENV') === 'production';
    return (namespace: Record<string, unknown>): boolean => {
        const options = namespace.default;
        if (options === null || (typeof options !== 'object' && typeof options !== 'function')) return false;
        if (typeof Reflect.get(options, 'fetch') !== 'function' || typeof Reflect.get(options, 'stop') === 'function') {
            return false;
        }
        const bun: BunEntryHost = Reflect.get(globalThis, 'Bun');
        const server = bun.serve(options);
        const { protocol, hostname } = server.url;
        console.debug(`Started ${production ? '' : 'development '}server: ${protocol}//${hostname}:${server.port}`);
        return true;
    };
}
