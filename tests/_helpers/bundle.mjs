import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../..', import.meta.url));

export function bundleTest(entryPoint, options = {}) {
    return build({
        absWorkingDir: repository,
        entryPoints: entryPoint === undefined ? [] : [entryPoint],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'es2024',
        write: false,
        ...options,
    });
}
