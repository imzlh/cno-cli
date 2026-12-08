import { match, strictEqual } from 'node:assert';

Deno.test('deno upstream: Error.stack preserves null name and message', () => {
    const error = new Error();
    Object.assign(error, { name: null, message: null });
    match(error.stack!, /^null: null\n/);
});

Deno.test('deno upstream: Error.captureStackTrace removes the requested frame', () => {
    function foo() {
        const error = new Error();
        const stack1 = error.stack!;
        Error.captureStackTrace(error, foo);
        const stack2 = error.stack!;
        strictEqual(stack2, stack1.replace(/(?<=^[^\n]*\n)[^\n]*\n/, ''));
    }

    foo();
});
