import { deepStrictEqual, strictEqual } from 'node:assert';
import { nextTick } from 'node:process';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';

Deno.test('nextTick: both facades share one FIFO ahead of promises, microtasks and timers', async () => {
    const log: string[] = [];
    const timers = Promise.all([
        immediate().then(() => log.push('immediate')),
        delay(0).then(() => log.push('timer')),
    ]);
    Promise.resolve().then(() => log.push('promise'));
    queueMicrotask(() => log.push('microtask'));
    void (async () => { await null; log.push('await'); })();
    nextTick(function (this: unknown, prefix: string, index: number) {
        strictEqual(this, undefined);
        log.push(prefix + index);
        queueMicrotask(() => log.push('inside'));
        process.nextTick(() => log.push('nested'));
    }, 'module', 1);
    process.nextTick(() => log.push('global'));
    nextTick(() => log.push('module2'));
    log.push('sync');
    await timers;
    deepStrictEqual(log.slice(0, -2), [
        'sync', 'module1', 'global', 'module2', 'nested', 'promise', 'microtask', 'await', 'inside',
    ]);
    deepStrictEqual(log.slice(-2).sort(), ['immediate', 'timer']);
});

Deno.test('nextTick: a promise checkpoint finishes its entire chain before returning to ticks', async () => {
    const log: string[] = [];
    Promise.resolve().then(() => {
        log.push('first');
        process.nextTick(() => log.push('tick'));
        queueMicrotask(() => log.push('nested'));
    }).then(() => log.push('then'));
    Promise.resolve().then(() => log.push('second'));
    await immediate();
    deepStrictEqual(log, ['first', 'second', 'nested', 'then', 'tick']);
});

Deno.test('nextTick: a handled exception does not interrupt a recursive drain', async () => {
    const log: string[] = [];
    const onError = (error: Error) => { log.push(error.message); };
    process.on('uncaughtException', onError);
    try {
        let count = 0;
        const tick = () => {
            if (++count < 1000) nextTick(tick);
            else log.push('done');
        };
        Promise.resolve().then(() => log.push('promise:' + count));
        nextTick(() => { log.push('first'); throw new Error('boom'); });
        nextTick(tick);
        await immediate();
        deepStrictEqual(log, ['first', 'boom', 'done', 'promise:1000']);
    } finally {
        process.off('uncaughtException', onError);
    }
});
