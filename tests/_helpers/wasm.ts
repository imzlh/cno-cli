export function uleb(value: number): number[] {
    const bytes: number[] = [];
    value >>>= 0;
    do {
        let byte = value & 0x7f;
        value >>>= 7;
        if (value) byte |= 0x80;
        bytes.push(byte);
    } while (value);
    return bytes;
}

export function ulebBigInt(value: number | bigint): number[] {
    const bytes: number[] = [];
    let remaining = BigInt(value);
    do {
        let byte = Number(remaining & 0x7fn);
        remaining >>= 7n;
        if (remaining !== 0n) byte |= 0x80;
        bytes.push(byte);
    } while (remaining !== 0n);
    return bytes;
}

export function sleb(value: number | bigint): number[] {
    const bytes: number[] = [];
    let remaining = BigInt(value);
    for (;;) {
        const byte = Number(remaining & 0x7fn);
        remaining >>= 7n;
        const sign = (byte & 0x40) !== 0;
        if ((remaining === 0n && !sign) || (remaining === -1n && sign)) {
            bytes.push(byte);
            break;
        }
        bytes.push(byte | 0x80);
    }
    return bytes;
}

export function str(value: string): number[] {
    const bytes = [...new TextEncoder().encode(value)];
    return [...uleb(bytes.length), ...bytes];
}

export function vec(items: number[][]): number[] {
    return [...uleb(items.length), ...items.flat()];
}

export function section(id: number, payload: number[]): number[] {
    return [id, ...uleb(payload.length), ...payload];
}

export function moduleBytes(...sections: number[][]): Uint8Array<ArrayBuffer> {
    return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()]);
}

export function funcType(params: number[], results: number[]): number[] {
    return [0x60, ...vec(params.map(type => [type])), ...vec(results.map(type => [type]))];
}

export function body(locals: number[][], code: number[]): number[] {
    const payload = [...vec(locals), ...code, 0x0b];
    return [...uleb(payload.length), ...payload];
}

export function tableStartWasm(moduleName: string, trap = false): Uint8Array<ArrayBuffer> {
    return moduleBytes(
        section(1, vec([funcType([], []), funcType([], [0x7f])])),
        section(2, vec([
            [...str(moduleName), ...str('bump'), 0, 0],
            [...str(moduleName), ...str('table'), 1, 0x70, 1, 1, 3],
        ])),
        section(3, vec([uleb(0), uleb(1)])),
        section(7, vec([
            [...str('table'), 1, 0],
            [...str('size'), 0, 2],
        ])),
        section(8, uleb(1)),
        section(10, vec([
            body([], [0x10, 0, ...(trap ? [0] : [])]),
            body([], [0xfc, 0x10, 0]),
        ])),
    );
}

export function tableImportWasm(moduleName: string, element: number, maximum?: number): Uint8Array<ArrayBuffer> {
    const limits = maximum === undefined ? [0, 1] : [1, 1, ...uleb(maximum)];
    const tableImport = [...str(moduleName), ...str('table'), 1, element, ...limits];
    return moduleBytes(
        section(1, vec([funcType([], [0x7f]), funcType([0x7f], [0x7f]), funcType([], [])])),
        section(2, vec([tableImport, tableImport])),
        section(3, vec([uleb(0), uleb(0), uleb(1), uleb(2)])),
        section(7, vec([
            [...str('table'), 1, 0], [...str('alias'), 1, 1],
            [...str('size'), 0, 0], [...str('aliasSize'), 0, 1], [...str('grow'), 0, 2],
            [...str('clear'), 0, 3],
        ])),
        section(10, vec([
            body([], [0xfc, 0x10, 0]), body([], [0xfc, 0x10, 1]),
            body([], [0xd0, element, 0x20, 0, 0xfc, 0x0f, 0]),
            body([], [
                0x41, 0, 0x41, 0, 0x41, 2, 0xfc, 0x0e, 1, 0,
                0x41, 0, 0xd0, element, 0x26, 0,
                0x41, 0, 0xd0, element, 0x41, 2, 0xfc, 0x11, 0,
            ]),
        ])),
    );
}

export function memoryImportWasm(moduleName: string, maximum?: number, initial = 1): Uint8Array<ArrayBuffer> {
    const limits = maximum === undefined ? [0, initial] : [1, initial, ...uleb(maximum)];
    return moduleBytes(
        section(2, vec([[
            ...str(moduleName), ...str('memory'), 2, ...limits,
        ]])),
        section(7, vec([[...str('memory'), 2, 0]])),
    );
}

export const ADD_WASM = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d,
    0x01, 0x00, 0x00, 0x00,
    0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);
