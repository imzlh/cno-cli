import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { join } from 'node:path';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { moduleBytes, memoryImportWasm, section, str, tableImportWasm, tableStartWasm, uleb, vec } from '../_helpers/wasm.ts';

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

Deno.test('cts wasm: start callbacks share provider tables and retain mutations after traps', async () => {
    for (const outcome of ['success', 'trap']) {
        await withTempDir(`wasm-start-table-${outcome}`, async root => {
            Deno.writeFileSync(join(root, 'mod.wasm'), tableStartWasm('./provider.js', outcome === 'trap'));
            Deno.writeTextFileSync(join(root, 'provider.js'), `
                export const table = new WebAssembly.Table({ element: 'anyfunc', initial: 1, maximum: 3 });
                export const observed = [];
                export function bump() { observed.push(table.grow(1), table.length); }
            `);
            const application = createLoaderApplication({
                cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false, silent: true,
            }, root);
            try {
                const parent = join(root, 'entry.js');
                const provider = await application.runtime.import('./provider.js', parent);
                if (outcome === 'success') {
                    const instance = application.runtime.require('./mod.wasm', parent) as Record<string, unknown>;
                    strictEqual(instance.table, provider.table);
                    strictEqual((instance.size as () => number)(), 2);
                } else {
                    throws(() => application.runtime.require('./mod.wasm', parent), { name: 'RuntimeError' });
                }
                deepStrictEqual(provider.observed, [1, 2]);
                strictEqual((provider.table as WebAssembly.Table).length, 2);
                strictEqual((provider.table as WebAssembly.Table).grow(1), 2);
            } finally {
                application.cleanup();
            }
        });
    }
});

Deno.test('cts wasm: Table limits survive source adapters and native reimports', async () => {
    for (const maximum of [undefined, 4, 2048]) {
        await withTempDir('wasm-table-limits', async root => {
            Deno.writeFileSync(join(root, 'local.wasm'), moduleBytes(
                section(4, vec([[0x70, ...(maximum === undefined ? [0, 1] : [1, 1, ...uleb(maximum)])]])),
                section(7, vec([[...str('table'), 1, 0]])),
            ));
            Deno.writeTextFileSync(join(root, 'provider.js'), `
                export { table } from './local.wasm';
                export const standalone = new WebAssembly.Table({ element: 'anyfunc', initial: 1, maximum: ${maximum} });
            `);
            Deno.writeFileSync(join(root, 'first.wasm'), tableImportWasm('./provider.js', 0x70));
            Deno.writeFileSync(join(root, 'again.wasm'), tableImportWasm('./first.wasm', 0x70));
            Deno.writeTextFileSync(join(root, 'standalone.js'), "export { standalone as table } from './provider.js';");
            Deno.writeFileSync(join(root, 'standalone.wasm'), tableImportWasm('./standalone.js', 0x70));
            const application = createLoaderApplication({
                cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false, silent: true,
            }, root);
            try {
                const parent = join(root, 'entry.js');
                const provider = await application.runtime.import('./provider.js', parent);
                const local = provider.table as WebAssembly.Table & { type: { maximum?: number } };
                strictEqual(local.type.maximum, maximum);
                const imported = application.runtime.require('./first.wasm', parent) as { table: WebAssembly.Table; alias: WebAssembly.Table };
                strictEqual(imported.table, local);
                strictEqual(imported.alias, local);
                const again = application.runtime.require('./again.wasm', parent) as { table: WebAssembly.Table; alias: WebAssembly.Table };
                strictEqual(again.table, local);
                strictEqual(again.alias, local);
                const standalone = application.runtime.require('./standalone.wasm', parent) as { table: WebAssembly.Table };
                strictEqual(standalone.table, provider.standalone);
                strictEqual(standalone.table.grow(1), 1);
                strictEqual(local.grow(1), 1);
                const bounded = new WebAssembly.Module(tableImportWasm('env', 0x70, 4));
                for (const table of [local, standalone.table]) {
                    if (maximum === 4) {
                        strictEqual(new WebAssembly.Instance(bounded, { env: { table } }).exports.table, table);
                    } else {
                        throws(() => new WebAssembly.Instance(bounded, { env: { table } }), WebAssembly.LinkError);
                    }
                }
            } finally {
                application.cleanup();
            }
        });
    }
});

Deno.test('cts wasm: Memory limits survive source adapters and native reimports', async () => {
    for (const maximum of [undefined, 3, 65536]) {
        await withTempDir('wasm-memory-limits', async root => {
            Deno.writeFileSync(join(root, 'local.wasm'), moduleBytes(
                section(5, vec([[...(maximum === undefined ? [0, 1] : [1, 1, ...uleb(maximum)])]])),
                section(7, vec([[...str('memory'), 2, 0]])),
            ));
            Deno.writeTextFileSync(join(root, 'provider.js'), 'export { memory } from "./local.wasm";');
            Deno.writeFileSync(join(root, 'first.wasm'), memoryImportWasm('./provider.js'));
            Deno.writeFileSync(join(root, 'again.wasm'), memoryImportWasm('./first.wasm'));
            const application = createLoaderApplication({
                cacheDir: join(root, 'cache'), disableLock: true, enableCache: false, enableOxc: false, silent: true,
            }, root);
            try {
                const parent = join(root, 'entry.js');
                const provider = await application.runtime.import('./provider.js', parent);
                const imported = application.runtime.require('./first.wasm', parent) as { memory: WebAssembly.Memory };
                const again = application.runtime.require('./again.wasm', parent) as { memory: WebAssembly.Memory };
                strictEqual(imported.memory, provider.memory);
                strictEqual(again.memory, provider.memory);
                if (maximum === undefined) {
                    strictEqual(provider.memory.grow(1), 1);
                } else {
                    strictEqual(provider.memory.grow(1), 1);
                    strictEqual(provider.memory.buffer.byteLength, 2 * 65536);
                }
                const bounded = new WebAssembly.Module(memoryImportWasm('./provider.js', 3));
                if (maximum === 3) {
                    strictEqual(new WebAssembly.Instance(bounded, { './provider.js': provider }).exports.memory, provider.memory);
                } else {
                    throws(() => new WebAssembly.Instance(bounded, { './provider.js': provider }), WebAssembly.LinkError);
                }
            } finally {
                application.cleanup();
            }
        });
    }
});
