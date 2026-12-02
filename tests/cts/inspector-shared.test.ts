import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { buildConsoleStackTrace, consoleAPICalledType, remapConsoleFrameDetailed } from '../../src/inspector/shared/console-utils.ts';
import { CDPDispatcher, CDPError, CdpErrorCode, formatCdpError } from '../../src/inspector/worker/dispatcher.ts';

Deno.test('inspector shared: consoleAPICalledType maps raw console methods to CDP types', () => {
    for (const [method, expected] of [
        ['warn', 'warning'], ['group', 'startGroup'], ['groupEnd', 'endGroup'],
        ['timeEnd', 'timeEnd'], ['count', 'count'], ['trace', 'trace'],
        ['assert', 'assert'], ['table', 'table'], ['dir', 'dir'],
        ['error', 'error'], ['info', 'info'], ['debug', 'debug'],
        ['log', 'log'], ['unknown', 'log'],
    ] as const) strictEqual(consoleAPICalledType(method), expected);
});

Deno.test('inspector shared: buildConsoleStackTrace converts frames without mutating input', () => {
    const frames = [{
        functionName: 'fn',
        scriptId: '7',
        url: 'file:///tmp/main.ts',
        lineNumber: 10,
        columnNumber: 2,
        ignored: true,
    }] as any;

    const stack = buildConsoleStackTrace(frames);
    deepStrictEqual(stack, {
        callFrames: [{
            functionName: 'fn',
            scriptId: '7',
            url: 'file:///tmp/main.ts',
            lineNumber: 10,
            columnNumber: 2,
        }],
    });
    ok(!('ignored' in stack!.callFrames[0]!));
    strictEqual(buildConsoleStackTrace([]), undefined);
    strictEqual(buildConsoleStackTrace(undefined), undefined);
});

for (const [name, line, column, zeroBased] of [
    ['maps native console frames through sourcemap', 207, 27, false],
    ['accepts zero-based network frames', 206, 26, true],
] as const) {
    Deno.test(`inspector shared: remapConsoleFrameDetailed ${name}`, () => {
        const calls: Array<{ filePath: string; line: number; column: number }> = [];
        const sourceMap = {
            getMapping(filePath: string, line: number, column: number) {
                calls.push({ filePath, line, column });
                return {
                    found: true,
                    original_file: '/tmp/src.ts',
                    original_line: 238,
                    original_column: 6,
                };
            },
        };
        const mapped = zeroBased
            ? remapConsoleFrameDetailed('/tmp/out.js', line, column, sourceMap, true)
            : remapConsoleFrameDetailed('/tmp/out.js', line, column, sourceMap);

        deepStrictEqual(calls, [{ filePath: '/tmp/out.js', line: 207, column }]);
        deepStrictEqual(mapped, {
            filePath: '/tmp/src.ts',
            lineNumber: 237,
            columnNumber: 6,
            found: true,
        });
    });
}

Deno.test('inspector shared: remapConsoleFrameDetailed preserves negative fallback coordinates', () => {
    const mapped = remapConsoleFrameDetailed('/tmp/out.js', 0, -1, undefined);
    deepStrictEqual(mapped, {
        filePath: '/tmp/out.js',
        lineNumber: -1,
        columnNumber: -2,
        found: false,
    });
});

Deno.test('inspector dispatcher dispatches sync and async handlers', async () => {
    const dispatcher = new CDPDispatcher();
    dispatcher.register('Runtime.evaluate', (params) => ({ value: params.expression }));
    dispatcher.register('Runtime.await', async () => ({ done: true }));

    deepStrictEqual(await dispatcher.dispatch('Runtime.evaluate', { expression: '1 + 1' }), { value: '1 + 1' });
    deepStrictEqual(await dispatcher.dispatch('Runtime.await', {}), { done: true });
});

Deno.test('inspector dispatcher: unknown methods and errors use CDP payload shape', async () => {
    const dispatcher = new CDPDispatcher();
    let caught: unknown;
    try {
        await dispatcher.dispatch('Missing.method', {});
    } catch (e) {
        caught = e;
    }

    ok(caught instanceof CDPError);
    strictEqual((caught as CDPError).code, CdpErrorCode.MethodNotFound);
    deepStrictEqual(formatCdpError(caught), {
        code: CdpErrorCode.MethodNotFound,
        message: 'Unknown CDP method: Missing.method',
    });
    deepStrictEqual(formatCdpError(new CDPError(CdpErrorCode.InvalidParams, 'bad params', { field: 'x' })), {
        code: CdpErrorCode.InvalidParams,
        message: 'bad params',
        data: { field: 'x' },
    });
    deepStrictEqual(formatCdpError(new Error('boom')), {
        code: CdpErrorCode.InternalError,
        message: 'boom',
    });
});
