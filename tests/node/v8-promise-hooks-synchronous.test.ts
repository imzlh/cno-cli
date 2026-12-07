import { strictEqual } from 'node:assert';
import v8 from 'node:v8';

// Promise hooks must run synchronously, before context or registered hooks change.
// Await-continuation context propagation is covered separately in
// async-hooks-als-concurrency-rotation.test.ts.

Deno.test('v8.promiseHooks: init fires synchronously with promise creation', () => {
    let seen = 0;
    const stop = v8.promiseHooks.onInit(() => { seen++; });
    try {
        Promise.resolve(1);
        strictEqual(seen, 1, `init must fire before the next statement, saw ${seen}`);
    } finally {
        stop();
    }
});

Deno.test('v8.promiseHooks: no event is delivered after its hook was removed', async () => {
    // Thenable adoption emits BEFORE/AFTER; remove its hook before draining jobs.
    const stopFirst = v8.promiseHooks.onAfter(() => {});
    await new Promise((res) => res({ then(r: (v: unknown) => void) { r(42); } } as never));
    stopFirst();

    let second = 0;
    const stopSecond = v8.promiseHooks.onAfter(() => { second++; });
    try {
        await new Promise<void>((r) => setTimeout(r, 5));
        strictEqual(second, 0, `a stale event reached the second hook (${second})`);
    } finally {
        stopSecond();
    }
});

// A hook that creates another promise must not recurse into itself.
Deno.test('v8.promiseHooks: a hook that creates promises does not recurse', () => {
    let depth = 0;
    let maxDepth = 0;
    const stop = v8.promiseHooks.onInit(() => {
        depth++;
        if (depth > maxDepth) maxDepth = depth;
        if (depth < 5) Promise.resolve(depth); // re-entry attempt
        depth--;
    });
    try {
        void Promise.resolve('outer');
    } finally {
        stop();
    }
    strictEqual(maxDepth <= 1, true, `hook re-entered itself, depth reached ${maxDepth}`);
});
