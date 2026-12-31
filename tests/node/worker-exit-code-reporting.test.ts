import { strictEqual } from 'node:assert';
import { once } from 'node:events';
import { withEvalWorker } from '../_helpers/node-worker.ts';
import { withTimeout } from '../_helpers/timeout.ts';

for (const [source, expected] of [
    ["require('node:process').exit(42)", 42],
    ["require('node:worker_threads'); process.exit(7)", 7],
    ["require('node:process')", 0],
    ["self.close(); throw new Error('continued after close')", 0],
    ['0', 0],
] as const) {
    Deno.test({ name: 'worker_threads: exit status for ' + source, timeout: 20000 }, () =>
        withEvalWorker(source, async worker => {
            const [code] = await withTimeout(once(worker, 'exit'), 10000, 'worker exit');
            strictEqual(code, expected);
        }));
}
