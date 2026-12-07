import { strictEqual, throws } from 'node:assert';
import wasiDefault, { WASI } from 'node:wasi';

const WASICtor = WASI as unknown as new (options?: Record<string, unknown>) => WASI;

Deno.test('wasi: default and named exports share the WASI constructor', () => {
    strictEqual(wasiDefault.WASI, WASI);
});

Deno.test('wasi: constructor without options throws ERR_INVALID_ARG_TYPE', () => {
    throws(() => new WASICtor(), (error) => error instanceof Error && Reflect.get(error, 'code') === 'ERR_INVALID_ARG_TYPE');
});

Deno.test('wasi: constructor requires string version option', () => {
    throws(() => new WASICtor({}), (error) => error instanceof Error && Reflect.get(error, 'code') === 'ERR_INVALID_ARG_TYPE');
});

Deno.test('wasi: getImports mirrors getImportObject bindings', () => {
    const wasi = new WASI({ version: 'preview1' }) as WASI & {
        getImportObject: () => Record<string, Record<string, unknown>>;
        getImports: () => Record<string, Record<string, unknown>>;
    };
    const imports = wasi.getImportObject();
    strictEqual(wasi.getImports().wasi_snapshot_preview1, imports.wasi_snapshot_preview1);
});

Deno.test('wasi: unsupported version throws ERR_INVALID_ARG_VALUE', () => {
    throws(() => new WASICtor({ version: 'preview2' }), (error) => error instanceof Error && Reflect.get(error, 'code') === 'ERR_INVALID_ARG_VALUE');
});

Deno.test('wasi: invalid start and initialize leave the instance unconsumed', () => {
    for (const method of ['start', 'initialize'] as const) {
        const wasi = new WASI({ version: 'preview1' });
        for (const operation of [method, 'initialize'] as const) {
            throws(() => wasi[operation]({}), (error) => error instanceof Error && Reflect.get(error, 'code') === 'ERR_INVALID_ARG_TYPE');
        }
    }
});
