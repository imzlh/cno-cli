import { ok, strictEqual, throws } from 'node:assert';
import { join } from 'node:path';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { withTempDir } from '../_helpers/temp.ts';

const WASM_GLUE_IMPORT = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x09, 0x02, 0x60, 0x00, 0x01, 0x7f, 0x60,
    0x00, 0x01, 0x7f, 0x02, 0x14, 0x01, 0x09, 0x2e, 0x2f, 0x67, 0x6c, 0x75, 0x65, 0x2e, 0x6a, 0x73,
    0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00, 0x00, 0x03, 0x02, 0x01, 0x01, 0x07, 0x07, 0x01,
    0x03, 0x72, 0x75, 0x6e, 0x00, 0x01, 0x0a, 0x06, 0x01, 0x04, 0x00, 0x10, 0x00, 0x0b,
]);

Deno.test('cts wasm: named exports remain linkable through a JavaScript cycle', async () => {
    await withTempDir('wasm-named-cycle', async root => {
        const wasmPath = join(root, 'mod.wasm');
        Deno.writeFileSync(wasmPath, WASM_GLUE_IMPORT);
        Deno.writeTextFileSync(join(root, 'glue.js'),
            'import { run } from "./mod.wasm"; export function answer() { return typeof run === "function" ? 42 : 0; }');
        const application = createLoaderApplication({
            cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false, silent: true,
        }, root);
        try {
            const namespace = await application.runtime.evaluateEntry(wasmPath, join(root, 'entry.js'));
            const run = namespace.run;
            ok(typeof run === 'function');
            strictEqual(run(), 42);
            strictEqual(application.runtime.require(wasmPath, join(root, 'entry.js')), namespace);
        } finally {
            application.cleanup();
        }
    });
});

Deno.test('cts wasm: async dependencies reject synchronous require and remain importable', async () => {
    await withTempDir('wasm-async-dependency', async root => {
        const wasmPath = join(root, 'mod.wasm');
        const parent = join(root, 'entry.js');
        Deno.writeFileSync(wasmPath, WASM_GLUE_IMPORT);
        Deno.writeTextFileSync(join(root, 'glue.js'),
            'export function answer() { return 42; } await Promise.resolve();');
        const application = createLoaderApplication({
            cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false, silent: true,
        }, root);
        try {
            throws(() => application.runtime.require(wasmPath, parent), error =>
                error instanceof Error && Reflect.get(error, 'code') === 'ERR_REQUIRE_ASYNC_MODULE');
            const namespace = await application.runtime.import(wasmPath, parent);
            const run = namespace.run;
            ok(typeof run === 'function');
            strictEqual(run(), 42);
        } finally {
            application.cleanup();
        }
    });
});
