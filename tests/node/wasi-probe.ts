import { uleb, str, vec, section, moduleBytes, funcType, body } from '../_helpers/wasm.ts';

export function buildWasiProbe(includeFdStat: boolean): Uint8Array<ArrayBuffer> {
    const i32 = 0x7f;
    const i64 = 0x7e;
    const functions: Array<[string, number[]]> = [
        ['path_open', [i32, i32, i32, i32, i32, i64, i64, i32, i32]],
        ['fd_read', [i32, i32, i32, i32]],
        ['fd_close', [i32]],
        ['path_filestat_get', [i32, i32, i32, i32, i32]],
    ];
    if (includeFdStat) functions.splice(3, 0, ['fd_fdstat_get', [i32, i32]]);
    const count = functions.length;
    return moduleBytes(
        section(1, vec([...functions.map(([, params]) => funcType(params, [i32])), funcType([], [])])),
        section(2, vec(functions.map(([name], index) => [
            ...str('wasi_snapshot_preview1'), ...str(name), 0, index,
        ]))),
        section(3, vec(Array.from({ length: count + 1 }, (_, index) => [index]))),
        section(5, vec([[0, 2]])),
        section(7, vec([
            ...functions.map(([name], index) => [...str(`w_${name}`), 0, count + index]),
            [...str('_start'), 0, count * 2],
            [...str('memory'), 2, 0],
        ])),
        section(10, vec([
            ...functions.map(([, params], index) => body([], [
                ...params.flatMap((_, parameter) => [0x20, ...uleb(parameter)]),
                0x10, ...uleb(index),
            ])),
            body([], []),
        ])),
    );
}
