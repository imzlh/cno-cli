import { deepStrictEqual, strictEqual } from 'node:assert';
import { sleepSync } from '../../cno/src/bun/sleep-sync.ts';

Deno.test('bun: sleepSync blocks the thread without running jobs', async () => {
    const events: string[] = [];
    const timer = new Promise<void>((resolve) => setTimeout(() => { events.push('timer'); resolve(); }, 0));
    const job = Promise.resolve().then(() => { events.push('job'); });
    const start = Date.now();
    strictEqual(sleepSync(30), undefined);
    const elapsed = Date.now() - start;
    deepStrictEqual(events, []);
    strictEqual(elapsed >= 25, true, `slept for only ${elapsed}ms`);
    await job;
    await timer;
    deepStrictEqual(events, ['job', 'timer']);
});
