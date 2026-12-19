import { strictEqual } from 'node:assert';

const engine = import.meta.use('engine');
const timers = import.meta.use('timers');

Deno.test({ name: 'engine.waitIO waits for native I/O while deferring Promise jobs', timeout: 5000 }, async () => {
    let promiseJobRan = false;
    Promise.resolve().then(() => { promiseJobRan = true; });
    const pending = new Promise<number>((resolve) => setTimeout(() => resolve(42), 100));
    strictEqual(engine.waitIO(pending), 42);
    strictEqual(promiseJobRan, false);

    await Promise.resolve();
    strictEqual(promiseJobRan, true);
});

Deno.test({ name: 'engine.waitIO runs chained immediates before returning', timeout: 5000 }, () => {
    let callbacksRun = 0;
    const pending = new Promise<number>((resolve) => {
        timers.setImmediate(() => {
            callbacksRun++;
            timers.setImmediate(() => {
                callbacksRun++;
                resolve(42);
            });
        });
    });

    strictEqual(engine.waitIO(pending), 42);
    strictEqual(callbacksRun, 2);
});

Deno.test({ name: 'engine.waitIO drains a detached immediate sibling during reentry', timeout: 5000 }, () => {
    let nestedResult: number | undefined;
    let siblingRuns = 0;
    let resolveOuter!: (value: number) => void;
    let resolveSibling!: (value: number) => void;
    const outer = new Promise<number>((resolve) => { resolveOuter = resolve; });
    const sibling = new Promise<number>((resolve) => { resolveSibling = resolve; });

    timers.setImmediate(() => {
        nestedResult = engine.waitIO(sibling);
        resolveOuter(nestedResult);
    });
    timers.setImmediate(() => {
        siblingRuns++;
        resolveSibling(42);
    });

    strictEqual(engine.waitIO(outer), 42);
    strictEqual(nestedResult, 42);
    strictEqual(siblingRuns, 1);
});
