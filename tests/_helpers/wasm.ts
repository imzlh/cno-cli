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

export const ADD_WASM = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d,
    0x01, 0x00, 0x00, 0x00,
    0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);
