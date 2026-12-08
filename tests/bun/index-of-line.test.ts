import { strictEqual, throws } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { indexOfLine } from 'bun';
import { assertIndexOfLineCases } from './index-of-line-cases';

Deno.test('bun: indexOfLine matches shared buffer and view contracts', () => {
    assertIndexOfLineCases(indexOfLine, { equal: strictEqual, throws }, runInNewContext);
});

Deno.test('bun: indexOfLine coerces JavaScript offsets', () => {
    const bytes = new TextEncoder().encode('ab\ncd\n');
    strictEqual(indexOfLine(bytes, -1), 2);
    strictEqual(indexOfLine(bytes, 3.9), 5);
    strictEqual(indexOfLine(bytes, Infinity), -1);
    strictEqual(indexOfLine(bytes, NaN), 2);
    strictEqual(indexOfLine(bytes, '3' as unknown as number), 5);
    strictEqual(indexOfLine(bytes, true as unknown as number), 2);
    strictEqual(indexOfLine(bytes, { valueOf: () => 3 } as unknown as number), 5);
    throws(() => indexOfLine(bytes, Symbol('offset') as unknown as number), {
        name: 'TypeError',
        message: 'Cannot convert a symbol to a number',
    });
    throws(() => indexOfLine(undefined as never), {
        name: 'TypeError',
        message: 'buffer must be an ArrayBuffer or ArrayBufferView',
        code: 'ERR_INVALID_ARG_TYPE',
    });
});
