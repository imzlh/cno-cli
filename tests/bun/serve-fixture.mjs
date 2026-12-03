import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundled = await build({
    absWorkingDir: fileURLToPath(new URL('../..', import.meta.url)),
    entryPoints: ['cno/src/bun/serve.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2024',
    write: false,
    banner: {
        js: `import { types as nativeTypes } from 'node:util';
        const testUse = name => {
            if (name === 'engine') return nativeTypes;
            if (name === 'algorithm') return {};
            throw new Error('Unexpected native binding: ' + name);
        };`,
    },
    define: { 'import.meta.use': 'testUse' },
});
export const { serve } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

export function host(t, port) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'Deno');
    const bindings = [];
    let shutdowns = 0;
    Object.defineProperty(globalThis, 'Deno', {
        configurable: true,
        value: {
            serve(options, handler) {
                bindings.push({ options, handler });
                return {
                    addr: { transport: 'tcp', port },
                    async shutdown() { shutdowns++; },
                };
            },
        },
    });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'Deno', previous);
        else delete globalThis.Deno;
    });
    return {
        bindings,
        get shutdowns() { return shutdowns; },
        async request(path, method = 'GET') {
            const { handler, options } = bindings.at(-1);
            try {
                return await handler(new Request(`http://localhost${path}`, { method }));
            } catch (error) {
                return await options.onError(error) ?? new Response(null, { status: 500 });
            }
        },
    };
}
