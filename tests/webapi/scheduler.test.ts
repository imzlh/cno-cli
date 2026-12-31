import { deepStrictEqual, rejects, strictEqual, ok, throws } from 'node:assert';

Deno.test('scheduler upstream: postTask runs asynchronously and resolves async callbacks', async () => {
    const order: string[] = [];
    const task = scheduler.postTask(async () => {
        order.push('task');
        await Promise.resolve();
        return 'async-result';
    });
    order.push('sync');

    strictEqual(await task, 'async-result');
    deepStrictEqual(order, ['sync', 'task']);
});

Deno.test('scheduler upstream: postTask propagates thrown and rejected callback errors', async () => {
    const failure = new Error('callback failed');
    for (const callback of [() => { throw failure; }, async () => { throw failure; }]) {
        await rejects(scheduler.postTask(callback), error => error === failure);
    }
});

Deno.test('scheduler upstream: pre-abort and delayed cancellation preserve the reason and skip the callback', async () => {
    const calls: string[] = [];
    const signal = AbortSignal.abort();
    await rejects(scheduler.postTask(() => calls.push('pre-aborted'), { signal }), error => error === signal.reason);
    const controller = new AbortController();
    const pending = scheduler.postTask(() => calls.push('canceled'), { delay: 30, signal: controller.signal });
    controller.abort('stop-task');
    await rejects(pending, error => error === 'stop-task');
    const start = performance.now();
    await scheduler.postTask(() => calls.push('ran'), { delay: 50 });
    ok(performance.now() - start >= 40, 'scheduled task ran before the delay');
    deepStrictEqual(calls, ['ran']);
});

Deno.test('scheduler upstream: postTask validates callback priority and delay', () => {
    throws(() => scheduler.postTask(undefined as unknown as () => void), TypeError);
    throws(() => scheduler.postTask(() => {}, { priority: 'urgent' as SchedulerPostTaskOptions['priority'] }), TypeError);
    throws(() => scheduler.postTask(() => {}, { delay: -1 }), TypeError);
    throws(() => scheduler.postTask(() => {}, { delay: Infinity }), TypeError);
});

Deno.test('scheduler upstream: TaskController validates priorities and dispatches only the first abort', () => {
    throws(() => new TaskController({ priority: 'urgent' as TaskPriority }), TypeError);
    for (const priority of [undefined, 'background', 'user-blocking'] as const) {
        const controller = priority ? new TaskController({ priority }) : new TaskController();
        const { signal } = controller;
        ok('priority' in signal);
        strictEqual(signal.priority, priority ?? 'user-visible');
        strictEqual(Object.prototype.toString.call(controller), '[object TaskController]');
        strictEqual(Object.prototype.toString.call(signal), '[object TaskSignal]');
        let events = 0;
        signal.addEventListener('abort', () => { events++; });
        controller.abort('task-stop');
        controller.abort('ignored');
        strictEqual(signal.aborted, true);
        strictEqual(signal.reason, 'task-stop');
        strictEqual(events, 1);
        throws(() => signal.throwIfAborted(), error => error === 'task-stop');
    }
});
