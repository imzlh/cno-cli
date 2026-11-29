import { strictEqual } from 'node:assert';

const engine = import.meta.use('engine');
const sandbox = new engine.Sandbox();
sandbox.initGlobal();

Deno.test('Deno.inspect formats Error causes and circular references', () => {
    const nested = new Error('outer', {
        cause: new TypeError('middle', { cause: new RangeError('inner') }),
    });
    strictEqual(
        Deno.inspect(nested, { colors: false, depth: Infinity }),
        'Error: outer\nCaused by TypeError: middle\nCaused by RangeError: inner',
    );

    const self = new Error('self');
    self.stack = '';
    Object.defineProperty(self, 'cause', { enumerable: true, value: self });
    strictEqual(
        Deno.inspect(self, { colors: false, depth: Infinity }),
        'Error: self\nCaused by [Circular]',
    );
});

Deno.test('Deno.inspect formats cross-realm Error causes through the native formatter', () => {
    const foreign = sandbox.call(`(() => {
        const error = new TypeError('foreign');
        error.stack = '';
        Object.defineProperty(error, 'cause', { enumerable: true, value: error });
        return error;
    })()`);

    strictEqual(
        Deno.inspect(foreign, { colors: false, depth: Infinity }),
        'TypeError: foreign { [cause]: [Circular] }',
    );
});
