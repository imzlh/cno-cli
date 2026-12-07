import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno, ADD_WASM } from '../_helpers/cli-stage-run.ts';
import { body, funcType, moduleBytes, section, sleb, str, uleb, vec } from '../_helpers/wasm.ts';

/*
 * (module
 *   (type (func (param i32 i32) (result i32)))
 *   (import MODULE_NAME "add" (func (type 0)))
 *   (func (export "run") (param i32 i32) (result i32)
 *     local.get 0 local.get 1 call 0))
 */
function consumerWasm(moduleName: string): Uint8Array {
    const moduleBytes = new TextEncoder().encode(moduleName);
    if (moduleBytes.byteLength > 119) throw new RangeError('test module name is too long');
    return Uint8Array.from([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
        0x02, moduleBytes.byteLength + 8, 0x01, moduleBytes.byteLength, ...moduleBytes,
        0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
        0x03, 0x02, 0x01, 0x00,
        0x07, 0x07, 0x01, 0x03, 0x72, 0x75, 0x6e, 0x00, 0x01,
        0x0a, 0x0a, 0x01, 0x08, 0x00, 0x20, 0x00, 0x20, 0x01, 0x10, 0x00, 0x0b,
    ]);
}

function externConsumerWasm(): Uint8Array {
    const I32 = 0x7f;
    const F64 = 0x7c;
    const EXTERNREF = 0x6f;
    const FUNCREF = 0x70;
    const providerModule = str('./externs.js');
    const functions = [
        { name: 'readMemory', type: 0, code: [0x41, 0, 0x28, 2, 0] },
        { name: 'writeMemory', type: 1, code: [0x41, 0, 0x20, 0, 0x36, 2, 0] },
        { name: 'pages', type: 0, code: [0x3f, 0] },
        { name: 'growMemory', type: 2, code: [0x20, 0, 0x40, 0] },
        { name: 'readGlobal', type: 3, code: [0x23, 0] },
        { name: 'writeGlobal', type: 4, code: [0x20, 0, 0x24, 0] },
        { name: 'readTable', type: 5, code: [0x41, 0, 0x25, 0] },
        { name: 'writeTable', type: 6, code: [0x41, 0, 0x20, 0, 0x26, 0] },
        { name: 'answer', type: 0, code: [0x41, ...sleb(42)] },
        { name: 'callFirst', type: 0, code: [0x41, 0, 0x11, 0, 1] },
        { name: 'callAlias', type: 0, code: [0x41, 0, 0x11, 0, 2] },
    ];
    return moduleBytes(
        section(1, vec([
            funcType([], [I32]),
            funcType([I32], []),
            funcType([I32], [I32]),
            funcType([], [F64]),
            funcType([F64], []),
            funcType([], [EXTERNREF]),
            funcType([EXTERNREF], []),
        ])),
        section(2, vec([
            [...providerModule, ...str('memory'), 2, 1, 1, 2],
            [...providerModule, ...str('global'), 3, F64, 1],
            [...providerModule, ...str('table'), 1, EXTERNREF, 1, 1, 2],
            [...providerModule, ...str('functions'), 1, FUNCREF, 1, 1, 2],
            [...providerModule, ...str('functions'), 1, FUNCREF, 1, 1, 2],
        ])),
        section(3, vec(functions.map(func => uleb(func.type)))),
        section(7, vec([
            [...str('memory'), 2, 0],
            [...str('global'), 3, 0],
            [...str('table'), 1, 0],
            [...str('functions'), 1, 1],
            [...str('functionsAlias'), 1, 2],
            ...functions.map((func, index) => [...str(func.name), 0, ...uleb(index)]),
        ])),
        section(10, vec(functions.map(func => body([], func.code)))),
    );
}

interface Probe {
    value: number;
    same: boolean;
    externs: {
        memory: {
            identity: boolean;
            values: number[];
            growth: number[];
            detached: boolean;
            maximum: boolean;
        };
        global: { identity: boolean; values: number[] };
        table: { identity: boolean; values: boolean[] };
        functions: { identity: boolean; alias: boolean; callable: boolean; values: number[] };
    };
}

function parseProbe(stdout: string): Probe {
    const line = stdout.trim().split(/\r?\n/).find(candidate => candidate.startsWith('WASM_PROVIDER:'));
    ok(line, `missing WASM_PROVIDER probe in output: ${stdout}`);
    return JSON.parse(line.slice('WASM_PROVIDER:'.length)) as Probe;
}

Deno.test({ name: 'cli stage: wasm providers retain identity and shared state across import and require', timeout: 30000 }, async () => {
    await withTempDir('wasm-live-provider-stage', async (root) => {
        await Deno.writeFile(join(root, 'exporter.wasm'), ADD_WASM);
        await Deno.writeFile(join(root, 'consumer-esm.wasm'), consumerWasm('./glue.js'));
        await Deno.writeFile(join(root, 'consumer-cjs.wasm'), consumerWasm('./glue.cjs'));
        await Deno.writeTextFile(join(root, 'glue.js'), 'export { add } from "./exporter.wasm";\n');
        await Deno.writeTextFile(join(root, 'glue.cjs'), 'module.exports = require("./exporter.wasm");\n');
        await Deno.writeFile(join(root, 'consumer-externs.wasm'), externConsumerWasm());
        await Deno.writeTextFile(join(root, 'externs.js'), `
            export const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
            new DataView(memory.buffer).setInt32(0, 42, true);
            export const global = new WebAssembly.Global({ value: 'f64', mutable: true }, 1);
            export const table = new WebAssembly.Table({ element: 'externref', initial: 1, maximum: 2 });
            export const functions = new WebAssembly.Table({ element: 'anyfunc', initial: 1, maximum: 2 });
            export const initialElement = { marker: 'initial' };
            table.set(0, initialElement);
        `);

        const probe = String.raw`
            const memoryValues = [state.readMemory()];
            state.writeMemory(99);
            memoryValues.push(new DataView(provider.memory.buffer).getInt32(0, true));
            new DataView(provider.memory.buffer).setInt32(0, 123, true);
            memoryValues.push(state.readMemory());
            const oldBuffer = provider.memory.buffer;
            const memoryGrowth = [
                state.growMemory(1),
                state.pages(),
                provider.memory.buffer.byteLength,
                state.growMemory(1),
            ];
            let memoryMaximum = false;
            try {
                provider.memory.grow(1);
            } catch (error) {
                memoryMaximum = error instanceof RangeError;
            }

            const globalValues = [state.readGlobal()];
            state.writeGlobal(2.75);
            globalValues.push(provider.global.value);
            provider.global.value = 3.125;
            globalValues.push(state.readGlobal());

            const tableValues = [state.readTable() === provider.initialElement];
            const wasmElement = { marker: 'wasm' };
            state.writeTable(wasmElement);
            tableValues.push(provider.table.get(0) === wasmElement);
            const jsElement = { marker: 'js' };
            provider.table.set(0, jsElement);
            tableValues.push(state.readTable() === jsElement);

            provider.functions.set(0, state.answer);
            const result = {
                value: run(20, 22),
                same: providerAdd === glueAdd,
                externs: {
                    memory: {
                        identity: state.memory === provider.memory,
                        values: memoryValues,
                        growth: memoryGrowth,
                        detached: oldBuffer.byteLength === 0,
                        maximum: memoryMaximum,
                    },
                    global: {
                        identity: state.global === provider.global,
                        values: globalValues,
                    },
                    table: {
                        identity: state.table === provider.table,
                        values: tableValues,
                    },
                    functions: {
                        identity: state.functions === provider.functions,
                        alias: state.functionsAlias === provider.functions,
                        callable: provider.functions.get(0) === state.answer,
                        values: [state.callFirst(), state.callAlias()],
                    },
                },
            };
            console.log('WASM_PROVIDER:' + JSON.stringify(result));
        `;
        const esm = join(root, 'main.mjs');
        await Deno.writeTextFile(esm, `
            import { add as providerAdd } from './exporter.wasm';
            import { add as glueAdd } from './glue.js';
            import { run } from './consumer-esm.wasm';
            import * as provider from './externs.js';
            import * as state from './consumer-externs.wasm';
            ${probe}
        `);
        const cjs = join(root, 'main.cjs');
        await Deno.writeTextFile(cjs, `
            const { add: providerAdd } = require('./exporter.wasm');
            const { add: glueAdd } = require('./glue.cjs');
            const { run } = require('./consumer-cjs.wasm');
            const provider = require('./externs.js');
            const state = require('./consumer-externs.wasm');
            ${probe}
        `);

        const cacheDir = join(root, 'cache');
        const noOxcCacheDir = join(root, 'cache-no-oxc');
        const cases: Array<[string, string[]]> = [
            ['esm-cold', ['run', `--cache-dir=${cacheDir}`, '--no-lock', esm]],
            ['esm-hot', ['run', `--cache-dir=${cacheDir}`, '--no-lock', esm]],
            ['cjs-cold', ['run', `--cache-dir=${cacheDir}`, '--no-lock', cjs]],
            ['cjs-hot', ['run', `--cache-dir=${cacheDir}`, '--no-lock', cjs]],
            ['esm-no-cache', ['run', '--disable-cache', '--no-lock', esm]],
            ['cjs-no-cache', ['run', '--disable-cache', '--no-lock', cjs]],
            ['esm-no-oxc', ['run', `--cache-dir=${noOxcCacheDir}`, '--no-oxc', '--no-lock', esm]],
            ['cjs-no-oxc', ['run', `--cache-dir=${noOxcCacheDir}`, '--no-oxc', '--no-lock', cjs]],
        ];
        for (const [name, args] of cases) {
            const result = await runCno(args, root, { DEBUG: 'wasm' });
            const output = result.stdout + result.stderr;
            strictEqual(result.code, 0, `${name}: staged cno failed:\n${output}`);
            const value = parseProbe(result.stdout);
            strictEqual(value.value, 42, name);
            strictEqual(value.same, true, `${name}: the glue export must retain object identity`);
            deepStrictEqual(value.externs, {
                memory: {
                    identity: true,
                    values: [42, 99, 123],
                    growth: [1, 2, 2 * 65536, -1],
                    detached: true,
                    maximum: true,
                },
                global: {
                    identity: true,
                    values: [1, 2.75, 3.125],
                },
                table: {
                    identity: true,
                    values: [true, true, true],
                },
                functions: {
                    identity: true,
                    alias: true,
                    callable: true,
                    values: [42, 42],
                },
            }, name);
            ok(output.includes('resolved (live provider, sourceIndex=0)'),
                `${name}: native provider fast path was not selected:\n${output}`);
            ok(!output.includes('resolved (JavaScript trampoline)'),
                `${name}: import unexpectedly fell back to a JavaScript trampoline:\n${output}`);
        }
    });
});
