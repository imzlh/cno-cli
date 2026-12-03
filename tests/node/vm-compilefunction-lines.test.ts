import { strictEqual } from 'node:assert';
import * as vm from 'node:vm';

/**
 * Body lines start at 1, so QuickJS must keep the wrapper header on the body's
 * first physical line. Its width shifts line-1 columns; only lines are asserted.
 */

/** Line number of the first stack frame naming `tag`, from a throwing compiled fn. */
const lineOf = (tag: string, body: string, options: Record<string, unknown> = {}, params: string[] = []): number => {
    try {
        (vm.compileFunction(body, params, { ...options, filename: tag }) as () => void)();
    } catch (error) {
        const match = new RegExp(`${tag.replace(/\./g, '\\.')}:(\\d+):`).exec(String((error as Error).stack));
        if (match) return Number(match[1]);
        throw new Error(`no stack frame naming ${tag} in: ${String((error as Error).stack)}`);
    }
    throw new Error(`expected ${tag} to throw`);
};

Deno.test('vm regression: compileFunction reports a line-1 throw on line 1', () => {
    strictEqual(lineOf('cf-one.js', 'throw new Error("x")'), 1);
});

Deno.test('vm regression: compileFunction reports the real line of a multi-line body', () => {
    const body = 'const a = 1;\nconst b = 2;\nthrow new Error("x");';
    strictEqual(lineOf('cf-multi.js', body), 3);
});

Deno.test('vm regression: compileFunction counts a leading blank line in the body', () => {
    strictEqual(lineOf('cf-lead.js', '\nthrow new Error("x")'), 2);
});

Deno.test('vm regression: compileFunction line is unaffected by the params list', () => {
    strictEqual(lineOf('cf-params.js', 'throw new Error("x")', {}, ['aaaa', 'bbbb', 'cccc']), 1);
});

Deno.test('vm regression: compileFunction lineOffset adds to the reported line', () => {
    strictEqual(lineOf('cf-off10.js', 'throw new Error("x")', { lineOffset: 10 }), 11);
    strictEqual(lineOf('cf-off0.js', 'throw new Error("x")', { lineOffset: 0 }), 1);
    // lineOffset plus a real multi-line body: both contribute.
    strictEqual(lineOf('cf-off-multi.js', 'const a=1;\nthrow new Error("x");', { lineOffset: 5 }), 7);
});

Deno.test('vm regression: compileFunction body still starts on line 1 relative to the wrapper', () => {
    // Distinct filler bindings avoid matching a redeclaration SyntaxError's frame.
    for (const lines of [1, 2, 5, 12]) {
        const filler = Array.from({ length: lines - 1 }, (_, i) => `const v${i} = ${i};`).join('\n');
        const body = `${filler}${lines > 1 ? '\n' : ''}throw new Error("x");`;
        strictEqual(lineOf(`cf-count-${lines}.js`, body), lines, `body of ${lines} lines`);
    }
});
