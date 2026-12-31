import { deepStrictEqual, strictEqual, ok, throws, rejects } from 'node:assert';
import { once } from 'node:events';
import process from 'node:process';
import { setImmediate as tick } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { MessageChannel, MessagePort, Worker, getEnvironmentData, isMainThread, isMarkedAsUntransferable, markAsUncloneable, markAsUntransferable, moveMessagePortToContext, postMessageToThread, receiveMessageOnPort, setEnvironmentData, threadId } from 'node:worker_threads';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { nextWorkerMessage, nextWorkerMessages, withEvalWorker } from '../_helpers/node-worker.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';
import { ADD_WASM } from '../_helpers/wasm.ts';

Deno.test({ name: 'worker_threads: a closed native parentPort drops later messages', timeout: 10000 }, () => withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.postMessage('ready');
        parentPort.close();
        const buffer = new ArrayBuffer(4);
        parentPort.postMessage({ late: true }, [buffer]);
        if (buffer.byteLength !== 0) throw new Error('closed port did not transfer');
    `, async worker => {
    const messages: unknown[] = [];
    worker.on('message', message => messages.push(message));
    const [code] = await withTimeout(once(worker, 'exit'), 5000, 'parentPort.close()');
    strictEqual(code, 0);
    deepStrictEqual(messages, ['ready']);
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
    const replies = nextWorkerMessages(worker, 2, () => worker.postMessage('remove-listener'));
    deepStrictEqual(await withTimeout(replies, 5000, 'ref after listener removal'), [
        { message: 'explicit-ref-retained', hasRef: true },
        'alive-after-unref-timer',
    ], 'removing the listener must not undo parentPort.ref()');
}));

Deno.test({ name: 'worker_threads: MessagePort echo (reply on same channel)', timeout: 10000 }, async () => {
    const { port1, port2 } = new MessageChannel();
    try {
        port2.onmessage = event => port2.postMessage({ echo: event.data });
        const reply = once(port1, 'message');
        port1.postMessage({ ping: 1 });
        deepStrictEqual(await withTimeout(reply, 5000, 'port echo'), [{ echo: { ping: 1 } }]);
    } finally {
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
        await tick();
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
        await tick();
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
    const release = new Int32Array(new SharedArrayBuffer(4));
    const source = `
        const { parentPort, workerData } = require('node:worker_threads');
        Atomics.wait(workerData, 0, 0);
        let seen = 0;
        parentPort.on('message', value => {
            if (value !== seen) throw new Error('Out of order at ' + seen + ': ' + value);
            if (++seen === ${count}) parentPort.postMessage(seen);
        });
    `;
    await withEvalWorker(source, async worker => {
        const received = nextWorkerMessage(worker, () => {
            try {
                for (let index = 0; index < count; index++) worker.postMessage(index);
            } finally {
                Atomics.store(release, 0, 1);
                Atomics.notify(release, 0);
            }
        });
        strictEqual(await withTimeout(received, 10000, 'startup burst'), count);
    }, { workerData: release });
});

Deno.test({ name: 'worker_threads: Worker can import WebAssembly modules', timeout: 10000 }, () => withTempDir('worker-wasm', async dir => {
    Deno.writeFileSync(dir + '/add.wasm', ADD_WASM);
    const file = dir + '/worker.ts';
    Deno.writeTextFileSync(file, `
        import { parentPort } from 'node:worker_threads';
        import wasm, { add } from './add.wasm';
        parentPort!.postMessage([add(30, 12), wasm.add(7, 8)]);
    `);
    const worker = new Worker(file);
    try {
        deepStrictEqual(await nextWorkerMessage(worker), [42, 15]);
    } finally {
        await worker.terminate();
    }
}));

Deno.test({ name: 'worker_threads upstream: worker keeps independent dynamic import cache', timeout: 10000 }, () => withTempDir('worker-cache', async dir => {
    const file = dir + '/mod.mjs';
    const url = pathToFileURL(file).href;
    Deno.writeTextFileSync(file, 'export default true;');
    const first = await import(url);
    strictEqual(first.default, true);
    Deno.writeTextFileSync(file, 'export default false;');
    await withEvalWorker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.postMessage((await import(${JSON.stringify(url)})).default);
    `, async worker => {
        strictEqual(await nextWorkerMessage(worker), false);
        strictEqual(await import(url), first);
    });
}));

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
    const stderr = decodeUtf8(result.stderr);
    strictEqual(timedOut, false, 'worker join timed out: ' + stderr);
    strictEqual(result.code, 0, stderr);
    strictEqual(decodeUtf8(result.stdout).trim(), 'exit-listener-join-complete', stderr);
});

Deno.test({ name: 'worker_threads: terminate on an exited worker resolves undefined', timeout: 10000 }, () => withEvalWorker('', async worker => {
    deepStrictEqual(await once(worker, 'exit'), [0]);
    strictEqual(await worker.terminate(), undefined);
}));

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
    try {
        const exited = new Promise<number>(resolve => worker.once('exit', resolve));
        const code = await withTimeout(exited, 5000, 'failed worker exit');
        deepStrictEqual(events, ['ready', ['TypeError', 'worker failed']]);
        strictEqual(code, 1);
        strictEqual(await worker.terminate(), undefined);
    } finally {
        await worker.terminate();
    }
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
        const [received, detached] = await nextWorkerMessages<{
            buffer?: ArrayBuffer; length?: number; first?: number; middle?: number; last?: number; workerDetached?: number;
        }>(worker, 2, () => {
            worker.postMessage({ buffer }, [buffer]);
            strictEqual(buffer.byteLength, 0, 'the sender must detach before postMessage returns');
        });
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
        const transfer = [firstBuffer, secondBuffer];
        const reply = await nextWorkerMessage(worker, () => {
            worker.postMessage({
                first, overlap, second,
                get direct() { transfer.length = 0; return firstBuffer; },
            }, transfer);
            strictEqual(firstBuffer.byteLength, 0);
            strictEqual(secondBuffer.byteLength, 0);
        });
        deepStrictEqual(reply, {
            firstSharesOverlap: true, firstSharesDirect: true, buffersDiffer: true,
            firstOffset: 2, overlapOffset: 6, secondOffset: 4, overlapValue: 123, secondValue: 0x4567,
        });
    });
});

Deno.test({ name: 'worker_threads: transfer validation and serialization fail atomically without poisoning the pipe', timeout: 10000 }, () => withEvalWorker(`
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', bytes => parentPort.postMessage(bytes));
`, async worker => {
    const bytes = Uint8Array.of(1, 2, 77, 4);
    const buffer = bytes.buffer;
    const invalid = { name: 'DataCloneError' };
    throws(() => worker.postMessage({ buffer }, [buffer, buffer]), invalid);
    throws(() => Reflect.apply(worker.postMessage, worker, [{ buffer }, [buffer, {}]]), invalid);
    throws(() => worker.postMessage({ buffer, notCloneable() {} }, [buffer]), invalid);
    strictEqual(buffer.byteLength, 4);
    const reply = await nextWorkerMessage(worker, () => worker.postMessage(bytes, [buffer]));
    strictEqual(buffer.byteLength, 0);
    deepStrictEqual(reply, Uint8Array.of(1, 2, 77, 4));
}));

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
    const first = new Uint8Array(buffer, 0, 4);
    const second = new Uint8Array(buffer, 2, 4);
    second[3] = 6;
    await withEvalWorker(src, async worker => {
        const reply = await nextWorkerMessage(worker, () => {
            worker.postMessage({ a: first, b: second });
            second[3] = 42;
        });
        deepStrictEqual(reply, { sameBuffer: true, aOffset: 0, bOffset: 2, bFourth: 6 });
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
            const reply = await nextWorkerMessage(worker, () => {
                if (source === 'Worker postMessage') worker.postMessage(data);
            });
            deepStrictEqual(reply, {
                isDate: true, dateTime: 123456, isRegExp: true, regexSource: 'node-worker',
                regexFlags: 'gy', regexLastIndex: 0, isTypeError: true, errorName: 'TypeError',
                errorMessage: 'bad main payload', errorHasCode: false, errorCause: 'nested',
                instanceProtoIsObject: true, instanceValue: 33, symbolCount: 0,
                circular: true, mapKeyMatchesRef: true, setHasRef: true,
            });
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
    try {
        await withEvalWorker(src, async worker => {
            deepStrictEqual(await nextWorkerMessage(worker), { a: 1 });
        });
    } finally {
        setEnvironmentData('cno-env-key', undefined);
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
    await withEvalWorker(src, async worker => {
        strictEqual(buffer.byteLength, 0);
        deepStrictEqual(await nextWorkerMessage(worker), {
            isUint8Array: true, byteOffset: 2, length: 3, second: 92, bufferLength: 8,
        });
    }, { workerData: { view }, transferList: [buffer] });
});

for (const source of ['workerData', 'postMessage']) {
    Deno.test({ name: 'worker_threads: ' + source + ' preserves a bidirectional port in Error.cause', timeout: 15000 }, async () => {
        const channel = new MessageChannel();
        const payload = new Error('wrapped', { cause: channel.port2 });
        const transferList = [channel.port2];
        const worker = new Worker(`
            const { parentPort, workerData, MessagePort } = require('node:worker_threads');
            function serve({ cause: port }) {
                if (!(port instanceof MessagePort)) throw new Error('missing port in error cause');
                port.on('message', value => port.postMessage({ reply: value }));
                parentPort.postMessage('ready');
            }
            if (workerData) serve(workerData);
            else parentPort.once('message', serve);
        `, source === 'workerData' ? { eval: true, workerData: payload, transferList } : { eval: true });
        try {
            const ready = await nextWorkerMessage(worker, () => {
                if (source === 'postMessage') worker.postMessage(payload, transferList);
            });
            strictEqual(ready, 'ready');
            const reply = once(channel.port1, 'message');
            channel.port1.postMessage('rpc');
            deepStrictEqual(await withTimeout(reply, 3000, 'port reply'), [{ reply: 'rpc' }]);
        } finally {
            await worker.terminate();
            channel.port1.close();
            channel.port2.close();
        }
    });
}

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
        const replies = nextWorkerMessages(worker, 2, () => worker.postMessage('close'));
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
    channel.port1.postMessage('before', [queuedPort.port2]);
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        parentPort.postMessage('ready');
        parentPort.once('message', () => {
            const received = [];
            let port;
            workerData.port.onmessage = event => {
                received.push(event.data);
                if (received.length === 1) port = event.ports[0];
                else parentPort.postMessage({ received, port }, [port]);
            };
        });
    `, {
        eval: true,
        workerData: { port: channel.port2 },
        transferList: [channel.port2],
    });
    let returned: MessagePort | undefined;
    try {
        strictEqual(await nextWorkerMessage(worker), 'ready');
        const result = await withTimeout(nextWorkerMessage<{ received: string[]; port: MessagePort }>(worker, () => {
            channel.port1.postMessage('after');
            worker.postMessage('start');
        }), 10000, 'queued port messages');
        returned = result.port;
        deepStrictEqual(result.received, ['before', 'after']);
        ok(returned instanceof MessagePort);
        const reply = once(returned, 'message');
        queuedPort.port1.postMessage('queued-event-port-round-trip');
        deepStrictEqual(await withTimeout(reply, 10000, 'queued event.ports'), ['queued-event-port-round-trip']);
    } finally {
        await worker.terminate();
        returned?.close();
        channel.port1.close();
        channel.port2.close();
        queuedPort.port1.close();
        queuedPort.port2.close();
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
            const result = await nextWorkerMessage<{ port: MessagePort }>(worker, () => {
                if (transferSource === 'event.ports') worker.postMessage({ port: channel.port2 }, [channel.port2]);
            });
            returned = result.port;
            ok(returned instanceof MessagePort);
            const forward = once(returned, 'message');
            const reverse = once(channel.port1, 'message');
            channel.port1.postMessage('forward');
            returned.postMessage('reverse');
            deepStrictEqual(await withTimeout(Promise.all([forward, reverse]), 5000, transferSource), [['forward'], ['reverse']]);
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

        const reply = once(returned, 'message');
        returned.postMessage('round-trip');
        deepStrictEqual(await withTimeout(reply, 3000, 'forwarded port reply'), [{ fromA: 'round-trip' }]);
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
        const reply = once(channel.port1, 'message');
        channel.port1.postMessage('through-two-workers');
        deepStrictEqual(await withTimeout(reply, 5000, 'nested worker reply'), [{ onward: 'through-two-workers' }]);

        const closed = once(channel.port1, 'close');
        channel.port1.postMessage('close-onward-port');
        await withTimeout(closed, 5000, 'nested worker close');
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
        Atomics.wait(signalView, 0, 0, 5000);
        strictEqual(Atomics.load(signalView, 0), 1, 'worker did not publish its messages');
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
        const replies = channels.map(({ port1 }) => once(port1, 'message'));
        channels.forEach((channel, index) => channel.port1.postMessage('worker-' + index));
        deepStrictEqual(await withTimeout(Promise.all(replies), 10000, 'parallel port replies'), [
            [{ index: 0, value: 'worker-0' }],
            [{ index: 1, value: 'worker-1' }],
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
    await withEvalWorker(src, async worker => {
        strictEqual(buffer.byteLength, 0, 'workerData transfer must detach before construction returns');
        deepStrictEqual(await nextWorkerMessage(worker), { length: size, first: 19, middle: 101, last: 227 });
    }, { workerData: { buffer }, transferList: [buffer] });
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
    ok(isMainThread);
    ok(Number.isInteger(threadId) && threadId >= 0);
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

Deno.test('worker_threads: clone and transfer restrictions apply to nested payloads without detaching', () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const value = { blocked: true };
        const buffer = new ArrayBuffer(4);
        markAsUncloneable(value);
        throws(() => port1.postMessage({ buffer, value }, [buffer]), { name: 'DataCloneError' });
        strictEqual(buffer.byteLength, 4);
        strictEqual(isMarkedAsUntransferable(buffer), false);
        markAsUntransferable(buffer);
        strictEqual(isMarkedAsUntransferable(buffer), true);
        throws(() => port1.postMessage({ buffer }, [buffer]), { name: 'DataCloneError' });
        strictEqual(buffer.byteLength, 4);
        strictEqual(receiveMessageOnPort(port2), undefined);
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
        const got = once(moved, 'message');
        port2.postMessage('hello');
        deepStrictEqual(await withTimeout(got, 3000, 'moved port'), ['hello']);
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
    worker.on('message', message => {
        messages.push(message);
        if (message === 'ready') worker.postMessage('exit-now');
    });
    const [code] = await withTimeout(once(worker, 'exit'), 5000, 'process.exit');
    strictEqual(code, 0);
    deepStrictEqual(messages, ['ready'], 'process.exit must skip both catch and following code');
}));
