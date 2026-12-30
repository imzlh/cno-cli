import assert, { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import test, { mock } from 'node:test';

test('node:test upstream: context exposes assert namespace and nested tests', async (t) => {
    strictEqual(t.assert.strictEqual, assert.strictEqual);
    let nested = false;
    await t.test('nested step', () => {
        nested = true;
    });
    strictEqual(nested, true);
});

test('node:test upstream: done callback pass support', (_t, done) => {
    queueMicrotask(done);
});

Deno.test('node:test upstream: mock.fn tracks calls, results, errors and this', () => {
    const fn = mock.fn(function (this: { tag: string }, a: number, b: number) {
        return `${this.tag}:${a + b}`;
    });
    const receiver = { tag: 'sum', fn };

    strictEqual(receiver.fn(1, 2), 'sum:3');
    strictEqual(fn.mock.callCount(), 1);
    deepStrictEqual(fn.mock.calls[0].arguments, [1, 2]);
    strictEqual(fn.mock.calls[0].result, 'sum:3');
    strictEqual(fn.mock.calls[0].this, receiver);
    ok(fn.mock.calls[0].stack instanceof Error);

    const throwing = mock.fn(() => {
        throw new Error('test error');
    });
    throws(() => throwing(), { message: 'test error' });
    strictEqual(throwing.mock.calls[0].result, undefined);
    strictEqual((throwing.mock.calls[0].error as Error).message, 'test error');

    mock.restoreAll();
});

Deno.test('node:test upstream: mock.fn implementation override honors times option', () => {
    const fn = mock.fn(() => 'original', () => 'mocked', { times: 2 });
    strictEqual(fn(), 'mocked');
    fn.mock.resetCalls();
    strictEqual(fn(), 'mocked');
    strictEqual(fn(), 'mocked');
    strictEqual(fn(), 'original');
    strictEqual(fn.mock.callCount(), 3);
    mock.restoreAll();
});

Deno.test('node:test upstream: mock.method spies, restores and rejects non-functions', () => {
    const obj = {
        add(a: number, b: number) {
            return a + b;
        },
        value: 42,
    };

    Object.defineProperty(obj, 'add', { writable: false });
    const descriptor = Object.getOwnPropertyDescriptor(obj, 'add');
    const mocked = mock.method(obj, 'add', () => 42);
    strictEqual(obj.add(1, 2), 42);
    strictEqual(mocked.mock.callCount(), 1);
    deepStrictEqual(mocked.mock.calls[0].arguments, [1, 2]);

    mocked.mock.restore();
    strictEqual(obj.add(1, 2), 3);
    deepStrictEqual(Object.getOwnPropertyDescriptor(obj, 'add'), descriptor);
    throws(() => mock.method(obj, 'value'), {
        message: "Cannot mock property 'value' because it is not a function",
    });
    mock.restoreAll();
});

Deno.test('node:test: reset clears active calls; restoreAll preserves history and releases mocks', () => {
    const fn = mock.fn(() => 'original', () => 'override');
    const obj = { greet: () => 'hello' };
    const method = mock.method(obj, 'greet', () => 'hi');
    strictEqual(fn(), 'override');
    strictEqual(obj.greet(), 'hi');
    mock.reset();
    strictEqual(fn.mock.callCount(), 0);
    strictEqual(method.mock.callCount(), 0);
    strictEqual(obj.greet(), 'hello');
    strictEqual(fn(), 'override');

    const original = Object.getOwnPropertyDescriptor(obj, 'greet');
    mock.method(obj, 'greet', () => 'first');
    const last = mock.method(obj, 'greet', () => 'last');
    strictEqual(obj.greet(), 'last');
    mock.restoreAll();
    deepStrictEqual(Object.getOwnPropertyDescriptor(obj, 'greet'), original);
    strictEqual(fn(), 'original');
    strictEqual(last.mock.callCount(), 1);
    mock.reset();
    strictEqual(fn.mock.callCount(), 2);
    strictEqual(last.mock.callCount(), 1);
});
