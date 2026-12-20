import { Worker } from 'node:worker_threads';
import { deepStrictEqual, strictEqual } from 'node:assert';

const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
parentPort.postMessage('ready');
Atomics.wait(new Int32Array(workerData.release), 0, 0);
const describe = value => {
    if (typeof value === 'string') return value;
    return {
        isDataView: value.a instanceof DataView,
        aOffset: value.a.byteOffset,
        aLen: value.a.byteLength,
        bOffset: value.b.byteOffset,
        bLen: value.b.byteLength,
        sameBuffer: value.a.buffer === value.b.buffer,
        aBytes: [value.a.getUint8(0), value.a.getUint8(1), value.a.getUint8(2)],
    };
};
parentPort.on('message', value => parentPort.postMessage({ receiver: 'parentPort', value: describe(value) }));
`;

type Reply = { receiver: 'parentPort'; value: unknown };

function roundTrip(payloads: unknown[], ms = 20000): Promise<Reply[]> {
    return new Promise<Reply[]>((resolve, reject) => {
        const release = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
        const worker = new Worker(WORKER_SRC, { eval: true, workerData: { release: release.buffer } });
        const replies: Reply[] = [];
        let settled = false;
        let started = false;
        const finish = (error?: unknown): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error !== undefined) reject(error);
            else resolve(replies);
        };
        const timer = setTimeout(() => {
            void worker.terminate();
            finish(new Error('worker never completed the startup message round-trip'));
        }, ms);
        worker.on('message', (message: Reply | 'ready') => {
            if (message === 'ready') {
                if (started) {
                    void worker.terminate();
                    finish(new Error('worker reported startup readiness more than once'));
                    return;
                }
                started = true;
                for (const payload of payloads) worker.postMessage(payload);
                Atomics.store(release, 0, 1);
                Atomics.notify(release, 0);
                return;
            }
            replies.push(message);
            if (replies.length === payloads.length) {
                finish();
                void worker.terminate();
            }
        });
        worker.on('error', (error: Error) => {
            void worker.terminate();
            finish(error);
        });
        worker.once('exit', (code: number) => {
            if (!settled) finish(new Error(`worker exited with code ${code} before replying`));
        });
    });
}

Deno.test({
    name: 'worker postMessage: startup string and DataView reach parentPort in order',
    timeout: 30000,
}, async () => {
    const backing = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    const payloads = [
        'before DataView',
        { a: new DataView(backing, 1, 3), b: new DataView(backing, 0, 2) },
        'after DataView',
    ];
    const replies = await roundTrip(payloads);
    const expected = [
        'before DataView',
        {
            isDataView: true,
            aOffset: 1,
            aLen: 3,
            bOffset: 0,
            bLen: 2,
            sameBuffer: true,
            aBytes: [2, 3, 4],
        },
        'after DataView',
    ];

    strictEqual(replies.length, expected.length, 'parentPort must receive every startup message');
    deepStrictEqual(replies.map(reply => reply.value), expected,
        'parentPort must preserve message order and DataView metadata');
});

Deno.test({ name: 'worker postMessage: whole-buffer DataView round-trips', timeout: 30000 }, async () => {
    const backing = new Uint8Array([9, 8, 7]).buffer;
    const [reply] = await roundTrip([{ a: new DataView(backing), b: new DataView(backing, 1, 2) }]);
    deepStrictEqual(reply.value, {
        isDataView: true,
        aOffset: 0,
        aLen: 3,
        bOffset: 1,
        bLen: 2,
        sameBuffer: true,
        aBytes: [9, 8, 7],
    });
});
