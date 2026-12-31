import { deepStrictEqual, strictEqual } from 'node:assert';
import { nextWorkerMessage, nextWorkerMessages, withEvalWorker } from '../_helpers/node-worker.ts';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test({ name: 'worker postMessage: startup messages preserve DataView windows, aliases and order', timeout: 30000 }, async () => {
    const release = new Int32Array(new SharedArrayBuffer(4));
    const source = `
        const { parentPort, workerData } = require('node:worker_threads');
        parentPort.postMessage('ready');
        Atomics.wait(workerData, 0, 0);
        parentPort.on('message', data => {
            if (typeof data === 'string') return parentPort.postMessage(data);
            const { first, second } = data;
            parentPort.postMessage({
                windows: [first.byteOffset, first.byteLength, second.byteOffset, second.byteLength],
                shared: first.buffer === second.buffer,
                bytes: [first.getUint8(0), first.getUint8(1), first.getUint8(2)],
            });
        });
    `;
    const backing = Uint8Array.of(1, 2, 3, 4, 5).buffer;
    const whole = Uint8Array.of(9, 8, 7).buffer;
    await withEvalWorker(source, async worker => {
        strictEqual(await withTimeout(nextWorkerMessage(worker), 8000, 'worker startup'), 'ready');
        const replies = nextWorkerMessages(worker, 4, () => {
            try {
                worker.postMessage('before');
                worker.postMessage({ first: new DataView(backing, 1, 3), second: new DataView(backing, 0, 2) });
                worker.postMessage({ first: new DataView(whole), second: new DataView(whole, 1, 2) });
                worker.postMessage('after');
            } finally {
                Atomics.store(release, 0, 1);
                Atomics.notify(release, 0);
            }
        });
        deepStrictEqual(await withTimeout(replies, 12000, 'startup messages'), [
            'before',
            { windows: [1, 3, 0, 2], shared: true, bytes: [2, 3, 4] },
            { windows: [0, 3, 1, 2], shared: true, bytes: [9, 8, 7] },
            'after',
        ]);
    }, { workerData: release });
});
