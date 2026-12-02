// Message shapes for the four "expected/unwanted exception" assertions.
// Every expected string here was measured against real Node v24.18.0 —
// `generatedMessage` is false in all eight cases because Node builds the text
// itself rather than deriving it from actual/expected.
import { strictEqual } from 'node:assert';
import assert from 'node:assert';

interface Captured {
    message: string;
    generatedMessage: boolean;
    operator: string;
}

function capture(fn: () => unknown): Captured {
    try {
        fn();
    } catch (error) {
        const e = error as Captured;
        return { message: e.message, generatedMessage: e.generatedMessage, operator: e.operator };
    }
    throw new Error('expected the assertion itself to throw');
}

async function captureAsync(fn: () => Promise<unknown>): Promise<Captured> {
    try {
        await fn();
    } catch (error) {
        const e = error as Captured;
        return { message: e.message, generatedMessage: e.generatedMessage, operator: e.operator };
    }
    throw new Error('expected the assertion itself to throw');
}

Deno.test({ name: 'assert: throws() reports Node\'s missing-exception message', timeout: 10000 }, () => {
    const cases: [() => void, string][] = [
        [() => assert.throws(() => {}), 'Missing expected exception.'],
        [() => assert.throws(() => {}, TypeError), 'Missing expected exception (TypeError).'],
        [() => assert.throws(() => {}, /x/), 'Missing expected exception.'],
        [() => assert.throws(() => {}, 'strmsg'), 'Missing expected exception: strmsg'],
        [() => assert.throws(() => {}, TypeError, 'custom msg'), 'Missing expected exception (TypeError): custom msg'],
    ];
    for (const [check, message] of cases) {
        const error = capture(check);
        strictEqual(error.message, message);
        strictEqual(error.generatedMessage, false);
        strictEqual(error.operator, 'throws');
    }
});

Deno.test({ name: 'assert: doesNotThrow() appends the actual message on a second line', timeout: 10000 }, () => {
    const bare = capture(() => assert.doesNotThrow(() => { throw new TypeError('boom'); }));
    strictEqual(bare.message, 'Got unwanted exception.\nActual message: "boom"');
    strictEqual(bare.generatedMessage, false);
    strictEqual(bare.operator, 'doesNotThrow');

    strictEqual(
        capture(() => assert.doesNotThrow(() => { throw new TypeError('boom'); }, TypeError, 'custom')).message,
        'Got unwanted exception: custom\nActual message: "boom"'
    );
});

Deno.test({ name: 'assert: rejects() mirrors throws() with "rejection"', timeout: 10000 }, async () => {
    const bare = await captureAsync(() => assert.rejects(async () => {}));
    strictEqual(bare.message, 'Missing expected rejection.');
    strictEqual(bare.generatedMessage, false);
    strictEqual(bare.operator, 'rejects');

    strictEqual((await captureAsync(() => assert.rejects(async () => {}, TypeError))).message,
        'Missing expected rejection (TypeError).');

    strictEqual((await captureAsync(() => assert.rejects(async () => {}, TypeError, 'custom'))).message,
        'Missing expected rejection (TypeError): custom');
});

Deno.test({ name: 'assert: doesNotReject() mirrors doesNotThrow()', timeout: 10000 }, async () => {
    const bare = await captureAsync(() =>
        assert.doesNotReject(async () => { throw new TypeError('boom'); }));
    strictEqual(bare.message, 'Got unwanted rejection.\nActual message: "boom"');
    strictEqual(bare.generatedMessage, false);
    strictEqual(bare.operator, 'doesNotReject');
});
