import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { ADD_WASM, body, funcType, memoryImportWasm, moduleBytes, section, str, uleb, vec } from '../_helpers/wasm.ts';

const wasm = import.meta.use('wasm');

// Module exporting one page of linear memory.
const MEMORY_WASM = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d,
    0x01, 0x00, 0x00, 0x00,
    0x05, 0x03, 0x01, 0x00, 0x01,
    0x07, 0x0a, 0x01, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
]);

// One local function exported twice. Both descriptors must expose its same
// kind-relative extern index.
const FUNCTION_ALIAS_WASM = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 96, 0, 1, 127,
    3, 2, 1, 0,
    7, 9, 2, 1, 97, 0, 0, 1, 98, 0, 0,
    10, 6, 1, 4, 0, 65, 41, 11,
]);

// Imports env.value: () -> i32 and re-exports it as get.
const IMPORT_FUNCTION_WASM = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 96, 0, 1, 127,
    2, 13, 1, 3, 101, 110, 118, 5, 118, 97, 108, 117, 101, 0, 0,
    7, 7, 1, 3, 103, 101, 116, 0, 0,
]);

const EXTERNREF_RECLAIM_WASM = moduleBytes(
    section(1, vec([
        funcType([], [0x6f]),
        funcType([0x6f], [0x6f]),
        funcType([], []),
        funcType([], [0x6f]),
    ])),
    section(2, vec([
        [...str('env'), ...str('make'), 0, 0],
        [...str('env'), ...str('reenter'), 0, 1],
    ])),
    section(3, vec([uleb(2), uleb(3), uleb(1)])),
    section(4, vec([[0x6f, 1, 1, 1]])),
    section(6, vec([[0x6f, 1, 0xd0, 0x6f, 0x0b]])),
    section(7, vec([
        [...str('table'), 1, 0],
        [...str('slot'), 3, 0],
        [...str('save'), 0, 2],
        [...str('get'), 0, 3],
        [...str('run'), 0, 4],
    ])),
    section(10, vec([
        body([], [0x41, 0, 0x10, 0, 0x26, 0]),
        body([], [0x41, 0, 0x25, 0]),
        body([], [0x20, 0, 0x10, 1, 0x1a, 0x20, 0]),
    ])),
);

const EXTERNREF_TABLE_WASM = moduleBytes(
    section(4, vec([[0x6f, 0, 1]])),
    section(7, vec([[...str('table'), 1, 0]])),
);

Deno.test('CNO native wasm: Module.info handles an unnamed bytecode module', () => {
    const module = wasm.load(ADD_WASM);

    deepStrictEqual({ ...module.info() }, {
        packageType: 'bytecode',
        packageVersion: 1,
        name: '',
    });

    // Calling info() must not invalidate the otherwise usable module.
    strictEqual(module.instantiate().call('add', 2, 3), 5);
});

Deno.test('CNO native wasm: collecting an Instance detaches retained memory buffers', () => {
    const engine = import.meta.use('engine');
    let instance: CModuleWASM.Instance | null = wasm.load(MEMORY_WASM).instantiate();
    const buffer = instance.memoryBuffer();
    strictEqual(buffer.byteLength, 65536);

    instance = null;
    engine.gc.run();
    engine.gc.run();
    strictEqual(buffer.byteLength, 0);
});

Deno.test('CNO native wasm: descriptors expose stable extern indices and declared limits', () => {
    const module = wasm.load(FUNCTION_ALIAS_WASM);
    const exports = module.exports();
    strictEqual(exports.length, 2);
    strictEqual(exports[0].kind, 'function');
    strictEqual(exports[0].externIndex, exports[1].externIndex);
    strictEqual(exports[0].externIndex, 0);

    const instance = module.instantiate();
    strictEqual(instance.callByIndex(exports[0].externIndex), 41);

    for (const maximum of [undefined, 0, 2048]) {
        const tableModule = wasm.load(moduleBytes(
            section(4, vec([[0x70, ...(maximum === undefined ? [0, 0] : [1, 0, ...uleb(maximum)])]])),
            section(7, vec([[...str('table'), 1, 0]])),
        ));
        const descriptor = tableModule.exports()[0];
        strictEqual(descriptor.kind, 'table');
        if (descriptor.kind !== 'table') throw new Error('expected Table descriptor');
        strictEqual(descriptor.maximum, maximum);
        const tables = tableModule.instantiate();
        strictEqual(tables.tableInfoAt(0).maximum, maximum);
        strictEqual(tables.tableInfo('table').maximum, maximum);
    }

    for (const maximum of [undefined, 3]) {
        const memoryModule = wasm.load(moduleBytes(
            section(5, vec([[...(maximum === undefined ? [0, 1] : [1, 1, maximum])]])),
            section(7, vec([[...str('memory'), 2, 0]])),
        ));
        const descriptor = memoryModule.exports()[0];
        strictEqual(descriptor.kind, 'memory');
        const instance = memoryModule.instantiate();
        strictEqual(instance.memoryInfoAt(0).maximumPages, maximum);
        strictEqual(instance.memoryInfo().maximumPages, maximum);
    }

    const clampedModule = wasm.load(moduleBytes(
        section(5, vec([[1, 1, 3]])),
        section(7, vec([[...str('memory'), 2, 0]])),
    ));
    const clamped = clampedModule.instantiate({ maxMemoryPages: 2 });
    strictEqual(clamped.memoryInfoAt(0).maximumPages, 3);
    strictEqual(clamped.growMemoryAt(0, 1), 1);
    throws(() => clamped.growMemoryAt(0, 1), RangeError);

    const linkedModule = wasm.load(memoryImportWasm('env', 5));
    linkedModule.resolveMemories([{ module: 'env', name: 'memory', initial: 2, maximum: 3 }]);
    const linked = linkedModule.instantiate();
    strictEqual(linked.memoryInfoAt(0).currentPages, 2);
    strictEqual(linked.memoryInfoAt(0).maximumPages, 3);
    strictEqual(linked.growMemoryAt(0, 1), 2);
    throws(() => linked.growMemoryAt(0, 1), RangeError);

    const unboundedLinkedModule = wasm.load(memoryImportWasm('env'));
    unboundedLinkedModule.resolveMemories([{ module: 'env', name: 'memory', initial: 2 }]);
    const unboundedLinked = unboundedLinkedModule.instantiate();
    strictEqual(unboundedLinked.memoryInfoAt(0).maximumPages, undefined);
    strictEqual(unboundedLinked.growMemoryAt(0, 1), 2);
});

Deno.test('CNO native wasm: function callbacks are configured per Instance', () => {
    const module = wasm.load(IMPORT_FUNCTION_WASM);
    const first = module.instantiate({
        functions: [{ module: 'env', name: 'value', func: () => 11 }],
    });
    const second = module.instantiate({
        functions: [{ module: 'env', name: 'value', func: () => 29 }],
    });

    strictEqual(first.call('get'), 11);
    strictEqual(second.call('get'), 29);
    strictEqual(first.call('get'), 11);
});

Deno.test('CNO native wasm: externref reclaim keeps table roots and reentrant call values', async () => {
    const engine = import.meta.use('engine');
    const weakValues: WeakRef<object>[] = [];
    let latest: object | undefined;
    let instance: CModuleWASM.Instance;
    const module = wasm.load(EXTERNREF_RECLAIM_WASM);
    instance = module.instantiate({
        functions: [
            {
                module: 'env',
                name: 'make',
                func() {
                    const value = { index: weakValues.length };
                    weakValues.push(new WeakRef(value));
                    latest = value;
                    return value;
                },
            },
            {
                module: 'env',
                name: 'reenter',
                func(value) {
                    strictEqual(instance.call('get'), latest);
                    return value;
                },
            },
        ],
    });

    for (let index = 0; index < 64; index++) instance.call('save');
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    engine.gc.run();
    engine.gc.run();
    for (let index = 0; index < weakValues.length - 1; index++) {
        strictEqual(weakValues[index]!.deref(), undefined, `overwritten externref ${index} should be reclaimed`);
    }
    strictEqual(instance.call('get'), latest);

    const probe = { reentrant: true };
    strictEqual(instance.call('run', probe), probe);
    strictEqual(instance.call('get'), latest);
});

Deno.test('CNO native wasm: replacing an externref global releases the old value', async () => {
    const engine = import.meta.use('engine');
    const instance = wasm.load(EXTERNREF_RECLAIM_WASM).instantiate({
        functions: [
            { module: 'env', name: 'make', func: () => null },
            { module: 'env', name: 'reenter', func: value => value },
        ],
    });
    let value: object | null = { global: true };
    const weakValue = new WeakRef(value);
    instance.setGlobal('slot', value);
    instance.setGlobalAt(0, null);
    value = null;
    engine.gc.run();
    engine.gc.run();
    strictEqual(weakValue.deref(), undefined);
});

Deno.test('CNO native wasm: table release can finalize a boxed Wasm instance', () => {
    const engine = import.meta.use('engine');
    const holder = wasm.load(EXTERNREF_TABLE_WASM).instantiate();
    const weakBoxed = (() => {
        const boxed = wasm.load(MEMORY_WASM).instantiate();
        const weak = new WeakRef(boxed);
        holder.tableSet('table', 0, boxed);
        return weak;
    })();
    holder.tableSet('table', 0, null);
    engine.gc.run();
    engine.gc.run();
    strictEqual(weakBoxed.deref(), undefined);
    strictEqual(holder.tableGet('table', 0), null);
});
