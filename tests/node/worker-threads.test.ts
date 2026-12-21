import { deepStrictEqual, strictEqual, ok, throws, rejects } from 'node:assert';
import process from 'node:process';
import { MessageChannel, MessagePort, Worker, getEnvironmentData, isMainThread, isMarkedAsUntransferable, markAsUncloneable, markAsUntransferable, moveMessagePortToContext, postMessageToThread, receiveMessageOnPort, setEnvironmentData, threadId } from 'node:worker_threads';
import { ADD_WASM } from '../_helpers/wasm.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function nextWorkerMessage<T>(worker: Worker, start?: () => void): Promise<T> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            worker.off('message', onMessage);
            worker.off('error', onError);
            worker.off('exit', onExit);
        };
        const finish = (complete: () => void) => {
            if (settled) return;
            settled = true;
            cleanup();
            complete();
        };
        const onMessage = (value: T) => finish(() => resolve(value));
        const onError = (error: Error) => finish(() => reject(error));
        const onExit = (code: number) => finish(() => reject(
            new Error(`worker exited with code ${code} before sending a message`),
        ));
        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);
        try {
            start?.();
        } catch (error) {
            finish(() => reject(error));
        }
    });
}

function nextWorkerMessages<T>(worker: Worker, count: number): Promise<T[]> {
    if (count <= 0) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
        const messages: T[] = [];
        let settled = false;
        const cleanup = () => {
            worker.off('message', onMessage);
            worker.off('error', onError);
            worker.off('exit', onExit);
        };
        const finish = (complete: () => void) => {
            if (settled) return;
            settled = true;
            cleanup();
            complete();
        };
        const onMessage = (value: T) => {
            messages.push(value);
            if (messages.length === count) finish(() => resolve(messages));
        };
        const onError = (error: Error) => finish(() => reject(error));
        const onExit = (code: number) => finish(() => reject(
            new Error(`worker exited with code ${code} before sending ${count} messages`),
        ));
        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);
    });
}

async function withEvalWorker(source: string, run: (worker: Worker) => Promise<void>): Promise<void> {
    const worker = new Worker(source, { eval: true });
    try {
        await run(worker);
    } finally {
        await worker.terminate();
    }
}

// worker_threads: the edge cases are (1) MessageChannel two-way round-trip,
// (2) postMessage between ports with onmessage, (3) isMainThread/threadId
// contract, (4) Worker + parentPort ping-pong, (5) workerData passthrough.

Deno.test({ name: 'worker_threads: isMainThread is true on main, threadId >= 0', timeout: 10000 }, () => {
    ok(isMainThread, 'must be main thread');
    ok(Number.isInteger(threadId) && threadId >= 0, 'threadId must be a non-negative integer');
});

Deno.test({ name: 'worker_threads: a closed native parentPort drops later messages', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.postMessage('ready');
        parentPort.close();
        parentPort.postMessage('late');
    `, async (worker) => {
    const messages: unknown[] = [];
    const exited = new Promise<{ kind: 'exit'; code: number } | { kind: 'error'; error: Error }>(resolve => {
        worker.once('exit', code => resolve({ kind: 'exit', code }));
        worker.once('error', error => resolve({ kind: 'error', error }));
    });
    worker.on('message', message => messages.push(message));
    const ready = new Promise<void>((resolve, reject) => {
        const onMessage = (message: unknown) => {
            if (message !== 'ready') return;
            worker.off('message', onMessage);
            worker.off('error', onError);
            resolve();
        };
        const onError = (error: Error) => {
            worker.off('message', onMessage);
            reject(error);
        };
        worker.on('message', onMessage);
        worker.on('error', onError);
    });
    await withTimeout(ready, 5000, 'worker did not send its ready message');
    const outcome = await withTimeout(exited, 5000, 'worker did not exit after parentPort.close()');
    if (outcome.kind === 'error') throw outcome.error;
    strictEqual(outcome.code, 0);
    deepStrictEqual(messages, ['ready']);
}));

Deno.test({ name: 'worker_threads: a closed native parentPort still commits ArrayBuffer transfers', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const buffer = new ArrayBuffer(4);
        parentPort.close();
        parentPort.postMessage({ dropped: true }, [buffer]);
        process.exitCode = buffer.byteLength === 0 ? 0 : 42;
    `, async (worker) => {
    const exitCode = await new Promise<number>((resolve, reject) => {
        worker.once('exit', resolve);
        worker.once('error', reject);
    });
    strictEqual(exitCode, 0, 'closed native ports must commit valid transfers');
}));

Deno.test({ name: 'worker_threads: explicit parentPort ref survives listener removal', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const onMessage = () => {
            parentPort.ref();
            parentPort.off('message', onMessage);
            const timer = setTimeout(() => {
                parentPort.postMessage('alive-after-unref-timer');
            }, 100);
            timer.unref();
            parentPort.postMessage({ message: 'explicit-ref-retained', hasRef: parentPort.hasRef() });
        };
        parentPort.on('message', onMessage);
    `, async (worker) => {
    const outcome = await withTimeout(new Promise<
        { kind: 'messages'; values: unknown[] } | { kind: 'exit'; code: number }
    >((resolve, reject) => {
        const values: unknown[] = [];
        worker.on('message', (message: unknown) => {
            values.push(message);
            if (values.length === 2) resolve({ kind: 'messages', values });
        });
        worker.once('exit', code => resolve({ kind: 'exit', code }));
        worker.once('error', reject);
        worker.postMessage('remove-listener');
    }), 5000, 'worker did not stay alive after parentPort.ref()');
    if (outcome.kind === 'exit') {
        throw new Error(`worker exited with code ${outcome.code} before its unreferenced timer ran`);
    }
    deepStrictEqual(outcome.values, [
        { message: 'explicit-ref-retained', hasRef: true },
        'alive-after-unref-timer',
    ], 'removing the listener must not undo parentPort.ref()');
}));

Deno.test({ name: 'worker_threads: MessagePort echo (reply on same channel)', timeout: 10000 }, async () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const reply = new Promise<any>((resolve, reject) => {
            port2.onmessage = (ev) => {
                // echo back with a tag
                port2.postMessage({ ...ev.data, replied: true });
            };
            port1.onmessage = (ev) => resolve(ev.data);
            port1.onmessageerror = () => reject(new Error('echo reply could not be deserialized'));
            port2.onmessageerror = () => reject(new Error('echo request could not be deserialized'));
            port1.postMessage({ ping: 1 });
        });
        const r = await withTimeout(reply, 5000, 'MessagePort echo did not reply');
        strictEqual(r.ping, 1);
        ok(r.replied, 'port2 must have tagged the reply');
    } finally {
        port1.onmessage = null;
        port1.onmessageerror = null;
        port2.onmessage = null;
        port2.onmessageerror = null;
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: closed local MessagePort still validates and transfers', timeout: 10000 }, () => {
    const { port1, port2 } = new MessageChannel();
    port1.close();
    try {
        throws(
            () => port1.postMessage(Symbol('not cloneable')),
            { name: 'DataCloneError' },
            'closed ports must still reject uncloneable payloads',
        );

        const buffer = new ArrayBuffer(4);
        strictEqual(port1.postMessage({ buffer }, [buffer]), undefined);
        strictEqual(buffer.byteLength, 0, 'closed ports must still commit valid transfers');
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: closing a local MessagePort drops queued messages', timeout: 10000 }, async () => {
    const { port1, port2 } = new MessageChannel();
    const received: unknown[] = [];
    try {
        port2.on('message', (value) => received.push(value));
        port1.postMessage('queued');
        port2.close();
        await new Promise((resolve) => setImmediate(resolve));
        strictEqual(received.length, 0);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: closing during a MessagePort drain preserves its captured batch', timeout: 10000 }, async () => {
    const { port1, port2 } = new MessageChannel();
    const received: unknown[] = [];
    try {
        port2.on('message', (value) => {
            received.push(value);
            if (value === 0) {
                port1.postMessage(2);
                port2.close();
            }
        });
        port1.postMessage(0);
        port1.postMessage(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        deepStrictEqual(received, [0, 1, 2]);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: postMessageToThread rejects clone errors asynchronously', timeout: 10000 }, () => withEvalWorker('setInterval(() => {}, 1000);', async (worker) => {
    await rejects(
        () => postMessageToThread(worker.threadId, Symbol('not cloneable')),
        error => !!error && typeof error === 'object' && Reflect.get(error, 'name') === 'DataCloneError',
        'clone errors must reject the returned promise',
    );
}));

Deno.test({ name: 'worker_threads: Worker ping-pong via parentPort', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.onmessage = (event) => {
            parentPort.postMessage({ echo: event.data });
        };
    `, async (worker) => {
    const reply = await nextWorkerMessage<{ echo: string }>(worker, () => worker.postMessage('ping'));
    strictEqual(reply.echo, 'ping');
}));

Deno.test({ name: 'worker_threads: pre-ready postMessage queue does not drop bursts', timeout: 15000 }, async () => {
    const count = 1030;
    const src = `
        const { parentPort } = require('node:worker_threads');
        // Delay listener installation so the native pipe and the JS port both
        // have to retain the complete startup burst.
        parentPort.ref();
        setTimeout(() => {
            let seen = 0;
            let expected = 0;
            parentPort.on('message', (value) => {
                if (value !== expected) {
                    parentPort.postMessage({ error: 'message order mismatch' });
                    return;
                }
                seen++;
                expected++;
                if (seen === ${count}) parentPort.postMessage({ seen, first: 0, last: value });
            });
        }, 50);
    `;
    await withEvalWorker(src, async (worker) => {
        const received = new Promise<{ seen: number; first: number; last: number }>((resolve, reject) => {
            worker.once('message', (value: { error?: string; seen?: number; first?: number; last?: number }) => {
                if (value.error) reject(new Error(value.error));
                else resolve(value as { seen: number; first: number; last: number });
            });
            worker.once('error', reject);
            worker.once('exit', (code: number) => reject(new Error(`worker exited before draining burst (${code})`)));
        });
        // Queue the whole burst synchronously, before the worker can report ready.
        // A bounded or silently dropping pre-ready queue loses messages past 1024.
        for (let i = 0; i < count; i++) worker.postMessage(i);
        const result = await received;
        strictEqual(result.seen, count);
        strictEqual(result.first, 0);
        strictEqual(result.last, count - 1);
    });
});

Deno.test({ name: 'worker_threads: Worker can import WebAssembly modules', timeout: 10000 }, async () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-node-worker-wasm-' });
    const wasmFile = `${dir}/add.wasm`;
    const workerFile = `${dir}/worker.ts`;
    Deno.writeFileSync(wasmFile, ADD_WASM);
    Deno.writeTextFileSync(workerFile, `
        import { parentPort } from 'node:worker_threads';
        import wasm, { add } from './add.wasm';

        parentPort!.postMessage({
            named: add(30, 12),
            defaultExport: wasm.add(7, 8),
        });
    `);
    const worker = new Worker(workerFile);
    try {
        const reply = await nextWorkerMessage<{ named: number; defaultExport: number }>(worker);
        strictEqual(reply.named, 42);
        strictEqual(reply.defaultExport, 15);
    } finally {
        await worker.terminate();
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test({ name: 'worker_threads upstream: worker keeps independent dynamic import cache', timeout: 10000 }, async () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-node-worker-cache-' });
    const modFile = `${dir}/mod.mjs`;
    const workerFile = `${dir}/worker.ts`;
    try {
        Deno.writeTextFileSync(modFile, 'export default true;\n');
        const mainImport = await import(`file://${modFile}`);
        strictEqual(mainImport.default, true);

        Deno.writeTextFileSync(workerFile, `
            import { parentPort } from 'node:worker_threads';
            import fs from 'node:fs/promises';
            await fs.writeFile(${JSON.stringify(modFile)}, 'export default false;\\n');
            const mod = await import(${JSON.stringify(`file://${modFile}`)});
            parentPort!.postMessage(mod.default);
        `);

        const worker = new Worker(workerFile);
        try {
            const value = await new Promise<boolean>((resolve, reject) => {
                worker.once('message', resolve);
                worker.once('error', reject);
                // Without an 'exit' handler a worker that dies before posting can only end
                // as the outer harness timeout, which reports nothing about the cause.
                worker.once('exit', (code: number) =>
                    reject(new Error(`worker exited (code=${code}) before posting a message`)));
            });
            strictEqual(value, false);
        } finally {
            await worker.terminate();
        }
    } finally {
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test({ name: 'worker_threads: Worker WebAssembly API is available inside eval worker', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const bytes = new Uint8Array([${Array.from(ADD_WASM).join(',')}]);
        WebAssembly.instantiate(bytes).then(({ instance }) => {
            parentPort.postMessage({
                value: instance.exports.add(14, 15),
            });
        }, (error) => {
            parentPort.postMessage({ error: String(error && error.message || error) });
        });
    `, async (worker) => {
    const reply = await nextWorkerMessage<{ error?: string; value?: number }>(worker);
    strictEqual(reply.error, undefined);
    strictEqual(reply.value, 29);
}));

// Real Node v24.18.0 resolves terminate() with 1 for a live worker, and undefined for
// an already-exited worker or a second call — never 0. Verified on win32:
//   alive.terminate() -> 1 | second terminate() -> undefined | exited.terminate() -> undefined
Deno.test({ name: 'worker_threads: Worker terminate resolves with exit code 1 for a live worker', timeout: 10000 }, async () => {
    const worker = new Worker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.postMessage('ready');
        setInterval(() => {}, 1000);
    `, { eval: true });
    try {
        strictEqual(
            await withTimeout(nextWorkerMessage(worker), 5000, 'worker did not become ready'),
            'ready',
        );
        const first = worker.terminate();
        const concurrent = worker.terminate();
        strictEqual(await first, 1);
        strictEqual(await concurrent, 1);
        strictEqual(await worker.terminate(), undefined);
    } finally {
        await worker.terminate();
    }
});

Deno.test({ name: 'worker_threads: listener errors do not strand queued messages or terminate join', timeout: 10000 }, async () => {
    // Isolate the process-wide exception handler and bound a stranded join.
    const child = new Deno.Command(process.execPath, {
        args: ['eval', `
        import { deepStrictEqual, strictEqual } from 'node:assert';
        import { MessageChannel, Worker } from 'node:worker_threads';
        const { port1, port2 } = new MessageChannel();
        const events = [];
        const messageFailure = new Error('message listener failed');
        process.once('uncaughtException', error => {
            strictEqual(error, messageFailure);
            events.push('error');
        });
        try {
            const drained = new Promise(resolve => {
                port2.on('message', value => {
                    events.push(value);
                    if (value === 0) throw messageFailure;
                    if (value === 2) resolve();
                });
            });
            port1.postMessage(0);
            port1.postMessage(1);
            port1.postMessage(2);
            await drained;
            deepStrictEqual(events, [0, 'error', 1, 2]);
        } finally {
            port1.close();
            port2.close();
        }
        const worker = new Worker(
            "require('node:worker_threads').parentPort.postMessage('ready'); setInterval(() => {}, 1000);",
            { eval: true },
        );
        await new Promise((resolve, reject) => {
            const onExit = code => reject(new Error('worker exited before readiness: ' + code));
            worker.once('error', reject);
            worker.once('exit', onExit);
            worker.once('message', value => {
                worker.off('error', reject);
                worker.off('exit', onExit);
                strictEqual(value, 'ready');
                resolve();
            });
        });
        const failure = new Error('exit listener failed');
        const observed = new Promise(resolve => process.once('uncaughtException', resolve));
        worker.once('exit', () => { throw failure; });
        strictEqual(await worker.terminate(), 1);
        strictEqual(await observed, failure);
        console.log('exit-listener-join-complete');
        `],
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    let timedOut = false;
    const deadline = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* child already exited */ }
    }, 5000);
    const result = await child.output().finally(() => clearTimeout(deadline));
    const stderr = new TextDecoder().decode(result.stderr);
    strictEqual(timedOut, false, `worker join timed out: ${stderr}`);
    strictEqual(result.code, 0, stderr);
    strictEqual(new TextDecoder().decode(result.stdout).trim(), 'exit-listener-join-complete', stderr);
});

Deno.test({ name: 'worker_threads: terminate on an exited worker resolves undefined', timeout: 10000 }, async () => {
    const worker = new Worker('', { eval: true });
    await new Promise<void>((resolve, reject) => {
        worker.once('exit', () => resolve());
        worker.once('error', reject);
    });
    strictEqual(await worker.terminate(), undefined);
});

Deno.test({ name: 'worker_threads: an uncaught error stops a worker waiting for its parent', timeout: 10000 }, async () => {
    const worker = new Worker(`
        const { parentPort } = require('node:worker_threads');
        process.exitCode = 7;
        parentPort.on('message', () => {});
        parentPort.postMessage('ready');
        throw new TypeError('worker failed');
    `, { eval: true });
    const events: unknown[] = [];
    worker.on('message', (value: unknown) => events.push(value));
    worker.on('error', (err: Error) => events.push([err.name, err.message]));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const code = await new Promise<number>((resolve, reject) => {
            worker.once('exit', resolve);
            timer = setTimeout(() => reject(new Error('failed worker never exited')), 5000);
        });
        deepStrictEqual(events, ['ready', ['TypeError', 'worker failed']]);
        strictEqual(code, 1);
        strictEqual(await worker.terminate(), undefined);
    } finally {
        clearTimeout(timer);
        await worker.terminate();
    }
});

Deno.test({ name: 'worker_threads: Worker postMessage transfer detaches source ArrayBuffer', timeout: 10000 }, async () => {
    const src = `
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', (value) => {
            parentPort.postMessage({
                isUint8Array: value instanceof Uint8Array,
                length: value.length,
                third: value[2],
            });
        });
    `;
    const buffer = new ArrayBuffer(4);
    new Uint8Array(buffer).set([1, 2, 3, 4]);
    await withEvalWorker(src, async (worker) => {
        const reply = await nextWorkerMessage<{ isUint8Array: boolean; length: number; third: number }>(
            worker, () => worker.postMessage(new Uint8Array(buffer), [buffer]),
        );
        ok(reply.isUint8Array);
        strictEqual(reply.length, 4);
        strictEqual(reply.third, 3);
        strictEqual(buffer.byteLength, 0);
    });
});

Deno.test({ name: 'worker_threads: large ArrayBuffer transfer detaches synchronously and round-trips bytes', timeout: 15000 }, async () => {
    const src = `
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', ({ buffer }) => {
            const bytes = new Uint8Array(buffer);
            const length = bytes.length;
            const first = bytes[0];
            const middle = bytes[length >>> 1];
            const last = bytes[length - 1];
            parentPort.postMessage({ buffer, length, first, middle, last }, [buffer]);
            parentPort.postMessage({ workerDetached: buffer.byteLength });
        });
    `;
    const size = 8 * 1024 * 1024;
    const buffer = new ArrayBuffer(size);
    const bytes = new Uint8Array(buffer);
    bytes[0] = 17;
    bytes[size >>> 1] = 93;
    bytes[size - 1] = 241;
    await withEvalWorker(src, async (worker) => {
        const messages = nextWorkerMessages<{
            buffer?: ArrayBuffer; length?: number; first?: number; middle?: number; last?: number; workerDetached?: number;
        }>(worker, 2);
        worker.postMessage({ buffer }, [buffer]);
        strictEqual(buffer.byteLength, 0, 'the sender must detach before postMessage returns');

        const [received, detached] = await messages;
        ok(received.buffer instanceof ArrayBuffer);
        strictEqual(received.buffer.byteLength, size);
        strictEqual(received.length, size);
        strictEqual(received.first, 17);
        strictEqual(received.middle, 93);
        strictEqual(received.last, 241);
        strictEqual(detached.workerDetached, 0, 'the worker must detach before its postMessage returns');
    });
});

Deno.test({ name: 'worker_threads: transfer preserves shared view backing across multiple ArrayBuffers', timeout: 10000 }, async () => {
    const src = `
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', ({ first, overlap, direct, second }) => {
            parentPort.postMessage({
                firstSharesOverlap: first.buffer === overlap.buffer,
                firstSharesDirect: first.buffer === direct,
                buffersDiffer: first.buffer !== second.buffer,
                firstOffset: first.byteOffset,
                overlapOffset: overlap.byteOffset,
                secondOffset: second.byteOffset,
                overlapValue: overlap[1],
                secondValue: second[2],
            });
        });
    `;
    const firstBuffer = new ArrayBuffer(32);
    const secondBuffer = new ArrayBuffer(24);
    const first = new Uint8Array(firstBuffer, 2, 12);
    const overlap = new Uint8Array(firstBuffer, 6, 8);
    const second = new Uint16Array(secondBuffer, 4, 4);
    overlap[1] = 123;
    second[2] = 0x4567;
    await withEvalWorker(src, async (worker) => {
        const reply: any = await new Promise((resolve, reject) => {
            worker.once('message', resolve);
            worker.once('error', reject);
            worker.postMessage({ first, overlap, direct: firstBuffer, second }, [firstBuffer, secondBuffer]);
            strictEqual(firstBuffer.byteLength, 0);
            strictEqual(secondBuffer.byteLength, 0);
        });
        ok(reply.firstSharesOverlap);
        ok(reply.firstSharesDirect);
        ok(reply.buffersDiffer);
        strictEqual(reply.firstOffset, 2);
        strictEqual(reply.overlapOffset, 6);
        strictEqual(reply.secondOffset, 4);
        strictEqual(reply.overlapValue, 123);
        strictEqual(reply.secondValue, 0x4567);
    });
});

Deno.test({ name: 'worker_threads: Worker postMessage duplicate transfer throws before detach', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', () => {});
    `, async (worker) => {
    const buffer = new ArrayBuffer(4);
    throws(
        () => worker.postMessage({ buffer }, [buffer, buffer]),
        { name: 'DataCloneError' },
        'duplicate transfer list entries must throw',
    );
    strictEqual(buffer.byteLength, 4);
}));

for (const serializationFailure of [false, true]) {
    const name = serializationFailure
        ? 'serialization failure does not detach transfers or poison the pipe'
        : 'invalid transfer list is atomic and leaves the pipe usable';
    Deno.test({ name: `worker_threads: ${name}`, timeout: 10000 }, async () => {
        const src = `
            const { parentPort } = require('node:worker_threads');
            parentPort.on('message', (value) => parentPort.postMessage(value));
        `;
        await withEvalWorker(src, async (worker) => {
            const buffer = new ArrayBuffer(8);
            const index = serializationFailure ? 5 : 3;
            const value = serializationFailure ? 109 : 77;
            const tag = serializationFailure ? 'after-serialization-error' : 'after-invalid-transfer';
            new Uint8Array(buffer)[index] = value;
            throws(() => {
                if (serializationFailure) {
                    // The serializer sees the transferable before reaching the function.
                    // A later failure must roll the whole operation back without detaching it.
                    worker.postMessage({ buffer, notCloneable() {} }, [buffer]);
                } else worker.postMessage({ buffer }, [buffer, {}]);
            }, { name: 'DataCloneError' });
            strictEqual(buffer.byteLength, 8, 'validation failure must not detach an earlier transfer entry');
            strictEqual(new Uint8Array(buffer)[index], value);

            const reply = await nextWorkerMessage<{ tag: string }>(
                worker, () => worker.postMessage({ tag }),
            );
            strictEqual(reply.tag, tag);
        });
    });
}

for (const fromOnline of [false, true]) {
    const name = fromOnline
        ? 'Worker postMessage from online waits for parentPort readiness'
        : 'Worker postMessage transfer-only ArrayBuffer detaches without payload reference';
    Deno.test({ name: `worker_threads: ${name}`, timeout: 10000 }, async () => {
        const src = `
            const { parentPort } = require('node:worker_threads');
            parentPort.on('message', (value) => {
                parentPort.postMessage({
                    tag: value.tag,
                    hasBuffer: 'buffer' in value,
                });
            });
        `;
        const buffer = new ArrayBuffer(4);
        new Uint8Array(buffer).set([1, 2, 3, 4]);
        await withEvalWorker(src, async (worker) => {
            const tag = fromOnline ? 'online-buffer-only' : 'buffer-only';
            const reply = await nextWorkerMessage<{ tag: string; hasBuffer: boolean }>(worker, () => {
                const send = () => worker.postMessage({ tag }, [buffer]);
                if (fromOnline) worker.once('online', send);
                else send();
            });
            strictEqual(buffer.byteLength, 0);
            strictEqual(reply.tag, tag);
            strictEqual(reply.hasBuffer, false);
        });
    });
}

Deno.test({ name: 'worker_threads: Worker postMessage preserves shared backing buffer without transfer', timeout: 10000 }, async () => {
    const src = `
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', (value) => {
            parentPort.postMessage({
                sameBuffer: value.a.buffer === value.b.buffer,
                aOffset: value.a.byteOffset,
                bOffset: value.b.byteOffset,
                bFourth: value.b[3],
            });
        });
    `;
    const buffer = new ArrayBuffer(8);
    const a = new Uint8Array(buffer, 0, 4);
    const b = new Uint8Array(buffer, 2, 4);
    a.set([1, 2, 3, 4]);
    b.set([5, 6], 2);
    await withEvalWorker(src, async (worker) => {
        const reply = await nextWorkerMessage<{
            sameBuffer: boolean; aOffset: number; bOffset: number; bFourth: number;
        }>(worker, () => worker.postMessage({ a, b }));
        ok(reply.sameBuffer);
        strictEqual(reply.aOffset, 0);
        strictEqual(reply.bOffset, 2);
        strictEqual(reply.bFourth, 6);
        strictEqual(buffer.byteLength, 8);
    });
});

for (const source of ['Worker postMessage', 'workerData'] as const) {
    Deno.test({ name: `worker_threads: ${source} clones structured data types`, timeout: 10000 }, async () => {
        const src = `
            const { parentPort, workerData } = require('node:worker_threads');
            function report(data) {
                const mapKey = Array.from(data.map.keys())[0];
                parentPort.postMessage({
                    isDate: data.date instanceof Date,
                    dateTime: data.date.getTime(),
                    isRegExp: data.regex instanceof RegExp,
                    regexSource: data.regex.source,
                    regexFlags: data.regex.flags,
                    regexLastIndex: data.regex.lastIndex,
                    isTypeError: data.error instanceof TypeError,
                    errorName: data.error.name,
                    errorMessage: data.error.message,
                    errorHasCode: 'code' in data.error,
                    errorCause: data.error.cause.reason,
                    instanceProtoIsObject: Object.getPrototypeOf(data.instance) === Object.prototype,
                    instanceValue: data.instance.value,
                    symbolCount: Object.getOwnPropertySymbols(data.instance).length,
                    circular: data.circular.self === data.circular,
                    mapKeyMatchesRef: mapKey === data.ref,
                    setHasRef: data.set.has(data.ref),
                });
            }
            ${source === 'workerData' ? 'report(workerData);' : "parentPort.on('message', report);"}
        `;
        class Box {
            value = 33;
            read() { return this.value; }
        }
        const symbol = Symbol('hidden');
        const instance = new Box() as Box & { [symbol]?: number };
        instance[symbol] = 44;
        const circular: { name: string; self?: unknown } = { name: 'root' };
        circular.self = circular;
        const ref = { id: 1 };
        const regex = /node-worker/gy;
        regex.lastIndex = 3;
        const error = new TypeError('bad main payload') as TypeError & { code?: string; cause?: unknown };
        error.code = 'DROP_ME';
        error.cause = { reason: 'nested' };
        const data = {
            date: new Date(123456),
            regex,
            error,
            instance,
            circular,
            ref,
            map: new Map([[ref, 'value']]),
            set: new Set([ref]),
        };
        const worker = new Worker(src, { eval: true, workerData: source === 'workerData' ? data : undefined });
        try {
            const reply = await nextWorkerMessage<{
                isDate: boolean; dateTime: number; isRegExp: boolean;
                regexSource: string; regexFlags: string; regexLastIndex: number;
                isTypeError: boolean; errorName: string; errorMessage: string;
                errorHasCode: boolean; errorCause: string; instanceProtoIsObject: boolean;
                instanceValue: number; symbolCount: number; circular: boolean;
                mapKeyMatchesRef: boolean; setHasRef: boolean;
            }>(worker, () => {
                if (source === 'Worker postMessage') worker.postMessage(data);
            });
            ok(reply.isDate);
            strictEqual(reply.dateTime, 123456);
            ok(reply.isRegExp);
            strictEqual(reply.regexSource, 'node-worker');
            strictEqual(reply.regexFlags, 'gy');
            strictEqual(reply.regexLastIndex, 0);
            ok(reply.isTypeError);
            strictEqual(reply.errorName, 'TypeError');
            strictEqual(reply.errorMessage, 'bad main payload');
            strictEqual(reply.errorHasCode, false);
            strictEqual(reply.errorCause, 'nested');
            ok(reply.instanceProtoIsObject);
            strictEqual(reply.instanceValue, 33);
            strictEqual(reply.symbolCount, 0);
            ok(reply.circular);
            ok(reply.mapKeyMatchesRef);
            ok(reply.setHasRef);
        } finally {
            await worker.terminate();
        }
    });
}

Deno.test({ name: 'worker_threads: parentPort postMessage transfer detaches worker ArrayBuffer', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const buffer = new ArrayBuffer(8);
        const view = new Uint8Array(buffer, 2, 3);
        view.set([21, 22, 23]);
        parentPort.postMessage({ view }, [buffer]);
        parentPort.postMessage({ afterDetach: buffer.byteLength });
    `, async (worker) => {
    const messages = await nextWorkerMessages<{ view?: Uint8Array; afterDetach?: number }>(worker, 2);
    const received = messages[0].view;
    ok(received instanceof Uint8Array);
    strictEqual(received.byteOffset, 2);
    strictEqual(received.length, 3);
    strictEqual(received[1], 22);
    strictEqual(received.buffer.byteLength, 8);
    strictEqual(messages[1].afterDetach, 0);
}));

Deno.test({ name: 'worker_threads: parentPort transfer failure is atomic inside the worker', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const buffer = new ArrayBuffer(8);
        new Uint8Array(buffer)[4] = 61;
        let errorName;
        try {
            parentPort.postMessage({ buffer, notCloneable() {} }, [buffer]);
        } catch (error) {
            errorName = error && error.name;
        }
        parentPort.postMessage({
            errorName,
            byteLength: buffer.byteLength,
            preserved: new Uint8Array(buffer)[4],
        });
    `, async (worker) => {
    const result = await nextWorkerMessage<{ errorName: string; byteLength: number; preserved: number }>(worker);
    strictEqual(result.errorName, 'DataCloneError');
    strictEqual(result.byteLength, 8);
    strictEqual(result.preserved, 61);
}));

Deno.test({ name: 'worker_threads: parentPort postMessage transfer-only ArrayBuffer detaches without payload reference', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const buffer = new ArrayBuffer(4);
        new Uint8Array(buffer).set([1, 2, 3, 4]);
        parentPort.postMessage({ tag: 'buffer-only' }, [buffer]);
        parentPort.postMessage({ afterDetach: buffer.byteLength });
    `, async (worker) => {
    const messages = await nextWorkerMessages<{ tag?: string; buffer?: ArrayBuffer; afterDetach?: number }>(worker, 2);
    strictEqual(messages[0].tag, 'buffer-only');
    strictEqual('buffer' in messages[0], false);
    strictEqual(messages[1].afterDetach, 0);
}));

Deno.test({ name: 'worker_threads: parentPort postMessage preserves shared backing buffer without transfer', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        const buffer = new ArrayBuffer(8);
        const a = new Uint8Array(buffer, 0, 4);
        const b = new Uint8Array(buffer, 2, 4);
        a.set([1, 2, 3, 4]);
        b.set([5, 6], 2);
        parentPort.postMessage({ a, b });
    `, async (worker) => {
    const received = await nextWorkerMessage<{ a: Uint8Array; b: Uint8Array }>(worker);
    ok(received.a instanceof Uint8Array);
    ok(received.b instanceof Uint8Array);
    strictEqual(received.a.buffer, received.b.buffer);
    strictEqual(received.a.byteOffset, 0);
    strictEqual(received.b.byteOffset, 2);
    strictEqual(received.b[3], 6);
}));

Deno.test({ name: 'worker_threads: parentPort postMessage clones structured data types', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        class Box {
            constructor() { this.value = 74; }
            read() { return this.value; }
        }
        const symbol = Symbol('hidden');
        const instance = new Box();
        instance[symbol] = 88;
        const circular = { name: 'worker' };
        circular.self = circular;
        const ref = { id: 2 };
        const regex = /from-parent-port/gi;
        regex.lastIndex = 4;
        const error = new RangeError('bad worker payload');
        error.code = 'DROP_ME';
        error.cause = { reason: 'worker-nested' };
        parentPort.postMessage({
            date: new Date(654321),
            regex,
            error,
            instance,
            circular,
            ref,
            map: new Map([[ref, 'value']]),
            set: new Set([ref]),
        });
    `, async (worker) => {
    const data = await nextWorkerMessage<{
        date: Date; regex: RegExp; error: RangeError & { cause: { reason: string } };
        instance: { value: number }; circular: { self: object }; ref: { id: number };
        map: Map<object, string>; set: Set<object>;
    }>(worker);
    ok(data.date instanceof Date);
    strictEqual(data.date.getTime(), 654321);
    ok(data.regex instanceof RegExp);
    strictEqual(data.regex.source, 'from-parent-port');
    strictEqual(data.regex.flags, 'gi');
    strictEqual(data.regex.lastIndex, 0);
    ok(data.error instanceof RangeError);
    strictEqual(data.error.name, 'RangeError');
    strictEqual(data.error.message, 'bad worker payload');
    strictEqual('code' in data.error, false);
    strictEqual(data.error.cause.reason, 'worker-nested');
    strictEqual(Object.getPrototypeOf(data.instance), Object.prototype);
    strictEqual(data.instance.value, 74);
    strictEqual(Object.getOwnPropertySymbols(data.instance).length, 0);
    strictEqual(data.circular.self, data.circular);
    const [mapKey] = data.map.keys();
    strictEqual(mapKey, data.ref);
    ok(data.set.has(data.ref));
}));

Deno.test({ name: 'worker_threads: setEnvironmentData is visible to new workers', timeout: 10000 }, async () => {
    setEnvironmentData('cno-env-key', { a: 1 });
    strictEqual((getEnvironmentData('cno-env-key') as { a: number }).a, 1);

    const src = `
        const { parentPort, getEnvironmentData } = require('node:worker_threads');
        parentPort.postMessage(getEnvironmentData('cno-env-key'));
    `;
    const worker = new Worker(src, { eval: true });
    try {
        const msg = await nextWorkerMessage<{ a: number }>(worker);
        strictEqual(msg.a, 1);
    } finally {
        setEnvironmentData('cno-env-key', undefined);
        await worker.terminate();
    }
});

Deno.test({ name: 'worker_threads: workerData transferList detaches source ArrayBuffer', timeout: 10000 }, async () => {
    const src = `
        const { parentPort, workerData } = require('node:worker_threads');
        const view = workerData.view;
        parentPort.postMessage({
            isUint8Array: view instanceof Uint8Array,
            byteOffset: view.byteOffset,
            length: view.length,
            second: view[1],
            bufferLength: view.buffer.byteLength,
        });
    `;
    const buffer = new ArrayBuffer(8);
    const view = new Uint8Array(buffer, 2, 3);
    view.set([91, 92, 93]);
    const worker = new Worker(src, {
        eval: true,
        workerData: { view },
        transferList: [buffer],
    });
    try {
        const msg = await nextWorkerMessage<{
            isUint8Array: boolean; byteOffset: number; length: number; second: number; bufferLength: number;
        }>(worker);
        ok(msg.isUint8Array);
        strictEqual(msg.byteOffset, 2);
        strictEqual(msg.length, 3);
        strictEqual(msg.second, 92);
        strictEqual(msg.bufferLength, 8);
        strictEqual(buffer.byteLength, 0);
    } finally {
        await worker.terminate();
    }
});

Deno.test({ name: 'worker_threads: workerData transfers a MessagePort for bidirectional RPC', timeout: 15000 }, async () => {
    const channel = new MessageChannel();
    const src = `
        const { parentPort, workerData, MessagePort } = require('node:worker_threads');
        if (!(workerData.port instanceof MessagePort)) throw new Error('workerData.port is not a MessagePort');
        workerData.port.on('message', (value) => workerData.port.postMessage({ reply: value }));
        parentPort.postMessage('workerData-port-ready');
    `;
    const worker = new Worker(src, {
        eval: true,
        workerData: { port: channel.port2 },
        transferList: [channel.port2],
    });
    try {
        strictEqual(await nextWorkerMessage(worker), 'workerData-port-ready');
        const reply = new Promise<unknown>((resolve) => channel.port1.once('message', resolve));
        channel.port1.postMessage('tsx-worker-rpc');
        deepStrictEqual(await reply, { reply: 'tsx-worker-rpc' });
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
    }
});

Deno.test({ name: 'worker_threads: closing one transferred port notifies its peer route', timeout: 15000 }, async () => {
    const channel = new MessageChannel();
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const closed = [];
        const reportCloseEvents = () => {
            if (closed.length === 2) parentPort.postMessage(closed.sort());
        };
        workerData.first.once('close', () => { closed.push('first'); reportCloseEvents(); });
        workerData.second.once('close', () => { closed.push('second'); reportCloseEvents(); });
        parentPort.on('message', (command) => {
            if (command === 'close') {
                workerData.first.close();
                parentPort.postMessage('close-issued');
            }
        });
        parentPort.postMessage('ready');
    `, {
        eval: true,
        workerData: { first: channel.port1, second: channel.port2 },
        transferList: [channel.port1, channel.port2],
    });
    try {
        strictEqual(await withTimeout(nextWorkerMessage(worker), 5000, 'worker did not start'), 'ready');
        const replies = nextWorkerMessages<unknown>(worker, 2);
        worker.postMessage('close');
        deepStrictEqual(await withTimeout(
            replies,
            5000,
            'worker did not report both transferred port close events',
        ), ['close-issued', ['first', 'second']]);
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
    }
});

Deno.test({ name: 'worker_threads: postMessage on a closed transferred port is a no-op', timeout: 15000 }, async () => {
    const channel = new MessageChannel();
    const src = `
        const { parentPort, workerData } = require('node:worker_threads');
        workerData.port.close();
        let cloneError;
        try { workerData.port.postMessage(Symbol('not cloneable')); }
        catch (error) { cloneError = error.name; }
        const buffer = new ArrayBuffer(4);
        const result = workerData.port.postMessage({ buffer }, [buffer]);
        parentPort.postMessage({ cloneError, result, byteLength: buffer.byteLength });
    `;
    const worker = new Worker(src, {
        eval: true,
        workerData: { port: channel.port2 },
        transferList: [channel.port2],
    });
    try {
        deepStrictEqual(await withTimeout(
            nextWorkerMessage<{ cloneError: string; result: unknown; byteLength: number }>(worker),
            10000,
            'closed transferred port did not return from postMessage',
        ), { cloneError: 'DataCloneError', result: undefined, byteLength: 0 });
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
    }
});

Deno.test({ name: 'worker_threads: workerData transfer preserves queued port messages', timeout: 25000 }, async () => {
    const channel = new MessageChannel();
    const queuedPort = new MessageChannel();
    channel.port1.postMessage('queued-before-transfer', [queuedPort.port2]);
    const src = `
        // Let the Web Worker pipe queue the transferred-port frame before Node subscribes.
        await new Promise((resolve) => setTimeout(resolve, 250));
        const { parentPort, workerData } = require('node:worker_threads');
        const received = [];
        let transferredPort;
        workerData.port.onmessage = (event) => {
            received.push(event.data);
            transferredPort ??= event.ports[0];
            if (received.length === 1) {
                parentPort.postMessage({ received, port: transferredPort }, [transferredPort]);
            }
        };
    `;
    const worker = new Worker(src, {
        eval: true,
        workerData: { port: channel.port2 },
        transferList: [channel.port2],
    });
    try {
        const result = await withTimeout(
            nextWorkerMessage<{ received: unknown[]; port: MessagePort }>(worker),
            10000,
            'worker did not deliver the message queued on workerData.port before transfer',
        );
        deepStrictEqual(result.received, ['queued-before-transfer']);
        ok(result.port instanceof MessagePort, 'queued event.ports must survive the worker transfer');
        const reply = new Promise<unknown>((resolve) => result.port.once('message', resolve));
        queuedPort.port1.postMessage('queued-event-port-round-trip');
        strictEqual(await withTimeout(
            reply,
            10000,
            'the MessagePort from queued event.ports did not complete its round-trip',
        ), 'queued-event-port-round-trip');
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
        queuedPort.port1.close();
        queuedPort.port2.close();
    }
});

Deno.test({ name: 'worker_threads: Worker.postMessage transfers a MessagePort', timeout: 15000 }, async () => {
    const channel = new MessageChannel();
    const src = `
        const { parentPort, MessagePort } = require('node:worker_threads');
        parentPort.on('message', ({ port }) => {
            if (!(port instanceof MessagePort)) throw new Error('message port is not a MessagePort');
            port.on('message', (value) => port.postMessage({ reply: value }));
        });
        parentPort.postMessage('worker-postmessage-port-ready');
    `;
    const worker = new Worker(src, { eval: true });
    try {
        strictEqual(await nextWorkerMessage(worker), 'worker-postmessage-port-ready');
        worker.postMessage({ port: channel.port2 }, [channel.port2]);
        const reply = new Promise<unknown>((resolve) => channel.port1.once('message', resolve));
        channel.port1.postMessage('postmessage-worker-rpc');
        deepStrictEqual(await reply, { reply: 'postmessage-worker-rpc' });
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
    }
});

Deno.test({ name: 'worker_threads: transferred MessagePorts return to their original channel', timeout: 20000 }, async () => {
    for (const transferSource of ['workerData', 'event.ports'] as const) {
        const channel = new MessageChannel();
        const src = transferSource === 'workerData' ? `
            const { parentPort, workerData } = require('node:worker_threads');
            parentPort.postMessage({ port: workerData.port }, [workerData.port]);
        ` : `
            const { parentPort } = require('node:worker_threads');
            parentPort.onmessage = (event) => {
                const port = event.ports[0];
                parentPort.postMessage({ port }, [port]);
            };
        `;
        const worker = new Worker(src, transferSource === 'workerData'
            ? { eval: true, workerData: { port: channel.port2 }, transferList: [channel.port2] }
            : { eval: true });
        let returned: MessagePort | undefined;
        try {
            const returnedPromise = nextWorkerMessage<{ port: MessagePort }>(worker);
            if (transferSource === 'event.ports') {
                worker.postMessage({ port: channel.port2 }, [channel.port2]);
            }
            returned = (await returnedPromise).port;
            ok(returned instanceof MessagePort, `${transferSource} must return a MessagePort`);

            const toReturnedPort = new Promise<unknown>((resolve) => returned!.once('message', resolve));
            channel.port1.postMessage(`${transferSource}: origin to returned port`);
            strictEqual(await toReturnedPort, `${transferSource}: origin to returned port`);

            const toOriginalPeer = new Promise<unknown>((resolve) => channel.port1.once('message', resolve));
            returned.postMessage(`${transferSource}: returned port to origin`);
            strictEqual(await toOriginalPeer, `${transferSource}: returned port to origin`);
        } finally {
            await worker.terminate();
            channel.port1.close();
            channel.port2.close();
            returned?.close();
        }
    }
});

Deno.test({ name: 'worker_threads: a forwarded MessagePort can return through another worker', timeout: 20000 }, async () => {
    const workerA = new Worker(`
        const { parentPort, MessageChannel } = require('node:worker_threads');
        const channel = new MessageChannel();
        channel.port2.on('message', (value) => channel.port2.postMessage({ fromA: value }));
        parentPort.postMessage(channel.port1, [channel.port1]);
    `, { eval: true });
    const workerB = new Worker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', (port) => parentPort.postMessage(port, [port]));
    `, { eval: true });
    let returned: MessagePort | undefined;
    try {
        const fromA = await nextWorkerMessage<MessagePort>(workerA);
        const fromB = nextWorkerMessage<MessagePort>(workerB);
        workerB.postMessage(fromA, [fromA]);
        returned = await fromB;

        const reply = new Promise<unknown>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('forwarded port did not reach Worker A')), 3000);
            returned!.once('message', (value) => {
                clearTimeout(timeout);
                resolve(value);
            });
        });
        returned.postMessage('round-trip');
        deepStrictEqual(await reply, { fromA: 'round-trip' });
    } finally {
        await Promise.all([workerA.terminate(), workerB.terminate()]);
        returned?.close();
    }
});

Deno.test({ name: 'worker_threads: transferred MessagePorts continue across another worker', timeout: 20000 }, async () => {
    const channel = new MessageChannel();
    const onward = `
        const { workerData } = require('node:worker_threads');
        workerData.port.on('message', (value) => {
            if (value === 'close-onward-port') {
                workerData.port.close();
                return;
            }
            workerData.port.postMessage({ onward: value });
        });
    `;
    const relay = `
        const { parentPort, workerData, Worker } = require('node:worker_threads');
        new Worker(${JSON.stringify(onward)}, {
            eval: true,
            workerData: { port: workerData.port },
            transferList: [workerData.port],
        });
        parentPort.postMessage('onward-ready');
    `;
    const worker = new Worker(relay, {
        eval: true,
        workerData: { port: channel.port2 },
        transferList: [channel.port2],
    });
    try {
        strictEqual(await nextWorkerMessage(worker), 'onward-ready');
        const reply = new Promise<unknown>((resolve) => channel.port1.once('message', resolve));
        channel.port1.postMessage('through-two-workers');
        deepStrictEqual(await reply, { onward: 'through-two-workers' });

        const closed = new Promise<void>((resolve) => channel.port1.once('close', resolve));
        channel.port1.postMessage('close-onward-port');
        await closed;
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
    }
});

Deno.test({ name: 'worker_threads: receiveMessageOnPort polls worker transport while Atomics.wait blocks', timeout: 15000 }, async () => {
    const channel = new MessageChannel();
    const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const signalView = new Int32Array(signal);
    let listenerCalled = false;
    channel.port1.on('message', () => { listenerCalled = true; });
    const src = `
        const { workerData } = require('node:worker_threads');
        workerData.port.postMessage(undefined);
        workerData.port.postMessage('worker-sync-response');
        Atomics.store(new Int32Array(workerData.signal), 0, 1);
        Atomics.notify(new Int32Array(workerData.signal), 0);
    `;
    const worker = new Worker(src, {
        eval: true,
        workerData: { port: channel.port2, signal },
        transferList: [channel.port2],
    });
    try {
        strictEqual(Atomics.wait(signalView, 0, 0, 5000), 'ok');
        const undefinedMessage = receiveMessageOnPort(channel.port1);
        ok(undefinedMessage, 'a received undefined payload is still a message');
        strictEqual(undefinedMessage.message, undefined);
        const response = receiveMessageOnPort(channel.port1);
        ok(response);
        strictEqual(response.message, 'worker-sync-response');
        strictEqual(receiveMessageOnPort(channel.port1), undefined);
        strictEqual(listenerCalled, false, 'synchronous receive must not run message listeners');
    } finally {
        await worker.terminate();
        channel.port1.close();
        channel.port2.close();
    }
});

Deno.test({ name: 'worker_threads: parallel workers route workerData MessagePorts independently', timeout: 20000 }, async () => {
    const channels = [new MessageChannel(), new MessageChannel()];
    const src = `
        const { workerData } = require('node:worker_threads');
        workerData.port.on('message', (value) => workerData.port.postMessage({ index: workerData.index, value }));
    `;
    const workers = channels.map((channel, index) => new Worker(src, {
        eval: true,
        workerData: { index, port: channel.port2 },
        transferList: [channel.port2],
    }));
    try {
        const replies = channels.map((channel) => new Promise<unknown>((resolve) => channel.port1.once('message', resolve)));
        channels.forEach((channel, index) => channel.port1.postMessage(`worker-${index}`));
        deepStrictEqual(await Promise.all(replies), [
            { index: 0, value: 'worker-0' },
            { index: 1, value: 'worker-1' },
        ]);
    } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
        for (const channel of channels) {
            channel.port1.close();
            channel.port2.close();
        }
    }
});

Deno.test({ name: 'worker_threads: large workerData transfer preserves bytes and detaches synchronously', timeout: 15000 }, async () => {
    const src = `
        const { parentPort, workerData } = require('node:worker_threads');
        const bytes = new Uint8Array(workerData.buffer);
        parentPort.postMessage({
            length: bytes.length,
            first: bytes[0],
            middle: bytes[bytes.length >>> 1],
            last: bytes[bytes.length - 1],
        });
    `;
    const size = 8 * 1024 * 1024;
    const buffer = new ArrayBuffer(size);
    const bytes = new Uint8Array(buffer);
    bytes[0] = 19;
    bytes[size >>> 1] = 101;
    bytes[size - 1] = 227;
    const worker = new Worker(src, {
        eval: true,
        workerData: { buffer },
        transferList: [buffer],
    });
    try {
        strictEqual(buffer.byteLength, 0, 'workerData transfer must detach before construction returns');
        const msg = await nextWorkerMessage<{ length: number; first: number; middle: number; last: number }>(worker);
        strictEqual(msg.length, size);
        strictEqual(msg.first, 19);
        strictEqual(msg.middle, 101);
        strictEqual(msg.last, 227);
    } finally {
        await worker.terminate();
    }
});

Deno.test({ name: 'worker_threads: failed workerData serialization leaves transfer attached', timeout: 10000 }, () => {
    const buffer = new ArrayBuffer(8);
    new Uint8Array(buffer)[2] = 47;
    throws(() => new Worker('setInterval(() => {}, 1000);', {
        eval: true,
        workerData: { buffer, notCloneable() {} },
        transferList: [buffer],
    }), { name: 'DataCloneError' });
    strictEqual(buffer.byteLength, 8);
    strictEqual(new Uint8Array(buffer)[2], 47);
});

Deno.test({
    name: 'worker_threads: native transfer throughput diagnostic',
    ignore: Deno.env.get('CNO_WORKER_TRANSFER_DIAGNOSTIC') !== '1',
    timeout: 60000,
}, async () => {
    const src = `
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', (buffer) => parentPort.postMessage(buffer, [buffer]));
    `;
    const rounds = 16;
    const size = 16 * 1024 * 1024;
    await withEvalWorker(src, async (worker) => {
        let buffer = new ArrayBuffer(size);
        new Uint8Array(buffer)[size - 1] = 211;
        const started = performance.now();
        for (let round = 0; round < rounds; round++) {
            buffer = await nextWorkerMessage<ArrayBuffer>(worker, () => worker.postMessage(buffer, [buffer]));
            strictEqual(buffer.byteLength, size);
        }
        const elapsedMs = performance.now() - started;
        strictEqual(new Uint8Array(buffer)[size - 1], 211);
        const movedMiB = (rounds * size * 2) / (1024 * 1024);
        console.log(`worker transfer diagnostic: ${movedMiB} MiB in ${elapsedMs.toFixed(1)} ms (${(movedMiB * 1000 / elapsedMs).toFixed(1)} MiB/s)`);
    });
});

Deno.test({ name: 'worker_threads: workerData duplicate transferList throws before detach', timeout: 10000 }, () => {
    const buffer = new ArrayBuffer(4);
    throws(() => new Worker('setInterval(() => {}, 1000);', {
        eval: true,
        workerData: { buffer },
        transferList: [buffer, buffer],
    }), { name: 'DataCloneError' }, 'duplicate workerData transferList entries must throw');
    strictEqual(buffer.byteLength, 4);
});

Deno.test({ name: 'worker_threads: Worker exposes threadName and resourceLimits', timeout: 10000 }, async () => {
    const src = `
        const { parentPort, threadId, isMainThread, threadName, resourceLimits } = require('node:worker_threads');
        parentPort.postMessage({ threadId, isMainThread, threadName, resourceLimits });
    `;
    // 8 MB cannot hold the polyfill bootstrap, so the worker would die before
    // reporting anything; the point here is that the limits are carried across
    // the boundary, which any runnable value proves.
    const worker = new Worker(src, {
        eval: true,
        name: 'named-worker',
        resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    try {
        strictEqual(worker.threadName, 'named-worker');
        const msg = await nextWorkerMessage<{
            isMainThread: boolean; threadId: number;
            threadName: string; resourceLimits: { maxOldGenerationSizeMb: number };
        }>(worker);
        ok(!msg.isMainThread, 'inside worker, isMainThread must be false');
        ok(msg.threadId !== threadId, 'worker threadId must differ from main');
        strictEqual(msg.threadName, 'named-worker');
        strictEqual(msg.resourceLimits.maxOldGenerationSizeMb, 64);
    } finally {
        await worker.terminate();
    }
});

Deno.test({ name: 'worker_threads: structuredClone deep-clones objects and transfers ArrayBuffer', timeout: 10000 }, () => {
    const wt = require('node:worker_threads') as {
        structuredClone: <T>(value: T, options?: StructuredSerializeOptions) => T;
    };
    const buffer = new ArrayBuffer(8);
    const view = new Uint8Array(buffer, 2, 3);
    view.set([71, 72, 73]);
    const input = { view, nested: { value: 1 }, list: [1, 2, 3] };
    const output = wt.structuredClone(input, { transfer: [buffer] });
    strictEqual(output.nested.value, 1);
    output.nested.value = 9;
    strictEqual(input.nested.value, 1);
    ok(output.view instanceof Uint8Array);
    strictEqual(output.view.byteOffset, 2);
    strictEqual(output.view.length, 3);
    strictEqual(output.view[1], 72);
    strictEqual(output.view.buffer.byteLength, 8);
    strictEqual(buffer.byteLength, 0);
});

Deno.test({ name: 'worker_threads: markAsUntransferable flags objects for introspection', timeout: 10000 }, () => {
    const obj = {};
    strictEqual(isMarkedAsUntransferable(obj), false);
    strictEqual(markAsUntransferable(obj), undefined);
    strictEqual(isMarkedAsUntransferable(obj), true);
});

Deno.test({ name: 'worker_threads: markAsUncloneable rejects postMessage payloads', timeout: 10000 }, () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const value = { blocked: true };
        markAsUncloneable(value);
        throws(
            () => port1.postMessage(value),
            { name: 'DataCloneError' },
            'marked object must not be cloned',
        );
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: markAsUntransferable rejects transfer without detaching', timeout: 10000 }, () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const buffer = new ArrayBuffer(4);
        markAsUntransferable(buffer);
        throws(
            () => port1.postMessage({ buffer }, [buffer]),
            { name: 'DataCloneError' },
            'marked object must not be transferred',
        );
        strictEqual(buffer.byteLength, 4);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: moveMessagePortToContext returns a working MessagePort', timeout: 10000 }, async () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const moved = moveMessagePortToContext(port1, {});
        strictEqual(moved, port1);
        const got = new Promise<string>((resolve) => {
            moved.on('message', (value) => resolve(value as string));
        });
        port2.postMessage('hello');
        strictEqual(await got, 'hello');
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test({ name: 'worker_threads: process.exit in worker is not catchable', timeout: 15000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.postMessage('ready');
        parentPort.once('message', () => {
            try {
                process.exit(0);
            } catch (e) {
                parentPort.postMessage({ caught: String(e && e.message || e) });
            }
            parentPort.postMessage({ afterExit: true });
        });
    `, async (worker) => {
    const messages: unknown[] = [];
    const ready = new Promise<void>((resolve, reject) => {
        worker.on('message', (message) => {
            messages.push(message);
            if (message === 'ready') {
                worker.postMessage('exit-now');
                resolve();
            }
        });
        worker.once('error', reject);
    });
    const exited = new Promise<number>((resolve, reject) => {
        worker.once('exit', resolve);
        worker.once('error', reject);
    });

    await withTimeout(ready, 5000, 'worker did not reach process.exit trigger');
    strictEqual(await withTimeout(exited, 5000, 'process.exit did not terminate worker'), 0);
    deepStrictEqual(messages, ['ready'], 'process.exit must skip both catch and following code');
}));
