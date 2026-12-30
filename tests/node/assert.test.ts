import assert, { AssertionError, doesNotReject, doesNotThrow, ok, rejects, strictEqual, throws } from 'node:assert';

Deno.test('assert: throws RegExp predicate matches primitive thrown values', () => {
    assert.throws(() => {
        throw 'primitive boom';
    }, /primitive/);
});

Deno.test('assert: throws validates Error object message and name', () => {
    assert.throws(() => {
        throw new Error('boom');
    }, new Error('boom'));

    throws(() => {
        assert.throws(() => {
            throw new Error('boom');
        }, new Error('different'));
    }, AssertionError);
});

Deno.test('assert: throws object matcher requires expected undefined properties to exist', () => {
    const present = Object.assign(new Error('boom'), { code: undefined });
    assert.throws(() => {
        throw present;
    }, { code: undefined });

    throws(() => {
        assert.throws(() => {
            throw new Error('boom');
        }, { code: undefined });
    }, AssertionError);
});

Deno.test('assert: negative assertions preserve nonmatches and matcher exceptions without inspection', async () => {
    const error = new TypeError('boom');
    throws(() => doesNotThrow(() => { throw error; }, RangeError), caught => caught === error);

    let inspected = 0;
    const original = Object.defineProperty({}, 'costly', {
        enumerable: true,
        get() { inspected++; return 'value'; },
    });
    let comparisons = 0;
    const nonmatch = (caught: unknown) => {
        comparisons++;
        strictEqual(caught, original);
        return false;
    };
    throws(() => doesNotThrow(() => { throw original; }, nonmatch), caught => caught === original);
    await rejects(() => doesNotReject(Promise.reject(original), nonmatch), caught => caught === original);
    strictEqual(comparisons, 2);
    strictEqual(inspected, 0);

    const reason = new AssertionError({ message: 'matcher failure' });
    const failMatcher = (caught: unknown): boolean => {
        strictEqual(caught, error);
        throw reason;
    };
    throws(() => doesNotThrow(() => { throw error; }, failMatcher), caught => caught === reason);
    await rejects(() => doesNotReject(Promise.reject(error), failMatcher), caught => caught === reason);
});

Deno.test('assert: rejects rejects when callback does not return a promise', async () => {
    await rejects(
        () => rejects(() => 1 as unknown as Promise<unknown>),
        TypeError,
    );
});

Deno.test('assert: rejects object matcher requires expected undefined properties to exist', async () => {
    const present = Object.assign(new Error('boom'), { code: undefined });
    await rejects(Promise.reject(present), { code: undefined });

    await rejects(
        () => rejects(Promise.reject(new Error('boom')), { code: undefined }),
        AssertionError,
    );
});

Deno.test('assert upstream: AssertionError stores explicit metadata', () => {
    const err = new AssertionError({
        message: 'answer',
        actual: '42',
        expected: '42',
        operator: 'notStrictEqual',
    });

    strictEqual(err.name, 'AssertionError');
    strictEqual(err.message, 'answer');
    strictEqual(err.generatedMessage, false);
    strictEqual(err.code, 'ERR_ASSERTION');
    strictEqual(err.actual, '42');
    strictEqual(err.expected, '42');
    strictEqual(err.operator, 'notStrictEqual');
});

Deno.test('assert upstream: AssertionError generates messages and honors stackStartFn', () => {
    const generated = new AssertionError({ actual: 1, expected: 2, operator: 'equal' });
    strictEqual(generated.name, 'AssertionError');
    strictEqual(generated.message, '1 equal 2');
    strictEqual(generated.generatedMessage, true);

    function stackStartFn() {
        const err = new AssertionError({
            actual: 'deno',
            expected: /node/,
            operator: 'match',
            stackStartFn,
        });
        strictEqual(err.message, "'deno' match /node/");
        strictEqual(err.stack?.includes('stackStartFn'), false);
    }
    stackStartFn();
});

Deno.test('assert: shared failure helpers stay out of assertion stacks', () => {
    function comparisonCaller() {
        assert.strictEqual(1, 2);
    }
    function matcherCaller() {
        assert.throws(() => { throw new Error('boom'); }, () => false);
    }

    for (const [check, callerName, helperName] of [
        [comparisonCaller, 'comparisonCaller', 'assertComparison'],
        [matcherCaller, 'matcherCaller', 'throwMatcherFailure'],
    ] as const) {
        try {
            check();
            throw new Error('expected assertion failure');
        } catch (error) {
            ok(error instanceof AssertionError);
            const stack = error.stack;
            ok(typeof stack === 'string' && stack.length > 0, String(stack));
            ok(stack.includes(callerName), stack);
            ok(!stack.includes(helperName), stack);
        }
    }
});

Deno.test('assert upstream: throws and rejects support message-only overloads', async () => {
    assert.throws(() => {
        throw new Error('test error');
    }, 'custom message');

    assert.throws(() => {
        throw new TypeError('test error');
    }, TypeError, 'custom message');

    doesNotThrow(() => {}, 'custom message');
    doesNotThrow(() => {}, TypeError, 'custom message');

    await rejects(async () => {
        throw new Error('async error');
    }, 'custom message');

    await rejects(async () => {
        throw new TypeError('async error');
    }, TypeError, 'custom message');

    await doesNotReject(async () => {}, 'custom message');
    await doesNotReject(async () => {}, TypeError, 'custom message');
});
