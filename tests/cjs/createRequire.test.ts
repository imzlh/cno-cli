import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

Deno.test('cjs: URL, filename and lexical require share module identity', async () => {
    strictEqual(pathToFileURL(__filename).href, import.meta.url);
    strictEqual(__dirname, dirname(__filename));
    const fromUrl = createRequire(import.meta.url);
    const fromFilename = createRequire(__filename);
    const spec = './fixtures/cjs-require-esm/vite.config.js';
    const namespace = await import(spec);
    strictEqual(require(spec), namespace);
    strictEqual(fromUrl(spec), namespace);
    strictEqual(fromFilename(spec), namespace);
    strictEqual(fromUrl.resolve(spec), require.resolve(spec));
    strictEqual(fromFilename.resolve(spec), require.resolve(spec));
    strictEqual(fromUrl('node:assert').ok, ok);
});

Deno.test('cjs: source declarations shadow lexical module hosts', async () => {
    const namespace = await import('./fixtures/lexical-host-shadowing.mjs');
    deepStrictEqual(namespace.values, ['local:value', 'local-module', 'local-exports', 'local-file', 'local-dir']);
});
