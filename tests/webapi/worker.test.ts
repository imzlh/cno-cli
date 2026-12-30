import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ADD_WASM } from '../_helpers/wasm.ts';
import { withTempDir } from '../_helpers/temp';
import { withTimeout } from '../_helpers/timeout.ts';

async function assertNoMessage(port: MessagePort, send: () => void, label: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let listener: EventListener | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            listener = (event) => reject(new Error(`${label}: received unexpected message ${String((event as MessageEvent).data)}`));
            port.addEventListener('message', listener);
            port.start();
            timer = setTimeout(resolve, 100);
            send();
        });
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (listener) port.removeEventListener('message', listener);
    }
}

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function writeWorker(source: string): string {
    const file = Deno.makeTempFileSync({ prefix: 'cno-web-worker-', suffix: '.ts' });
    writeFileSync(file, source);
    return file;
}

async function withWorkerFile<T>(
    source: string,
    run: (worker: Worker) => T | Promise<T>,
    options?: WorkerOptions,
): Promise<T> {
    const file = writeWorker(source);
    let worker: Worker | undefined;
    try {
        worker = new Worker(file, options);
        return await run(worker);
    } finally {
        try {
            worker?.terminate();
        } finally {
            unlinkSync(file);
        }
    }
}

function nextWorkerMessage<T>(worker: Worker, start?: () => void): Promise<T> {
    return new Promise((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = reject;
        start?.();
    });
}

function nextPortMessage<T = unknown>(port: MessagePort): Promise<T> {
    return new Promise((resolve) => {
        port.onmessage = (event) => resolve(event.data);
    });
}

function closeMessageChannels(channels: MessageChannel[]): void {
    for (const channel of channels) {
        channel.port1.close();
        channel.port2.close();
    }
}

Deno.test({
    name: 'Worker: terminate cancels a pending FIFO open',
    ignore: Deno.build.os !== 'linux',
    timeout: 10000,
}, async () => {
    await withTempDir('worker-fifo-open-teardown', async root => {
        for (const testCase of [
            { name: 'reader', write: false, mode: 0o666, unlink: false },
            { name: 'writer', write: true, mode: 0o666, unlink: false },
            { name: 'reader-0400-unlink', write: false, mode: 0o400, unlink: true },
            { name: 'writer-0200-unlink', write: true, mode: 0o200, unlink: true },
        ]) {
            const { write } = testCase;
            const fifo = join(root, `pending-${testCase.name}.fifo`);
            strictEqual(new Deno.Command('mkfifo', { args: [fifo] }).outputSync().code, 0);
            Deno.chmodSync(fifo, testCase.mode);
            const workerSource = `
                self.onmessage = ({ data }) => {
                    const pending = Deno.open(data.path, { read: !data.write, write: data.write });
                    self.postMessage('queued');
                    pending.catch(() => {});
                };
            `;
            const source = `
                const openatNumbers = {
                    x86_64: [257, 2],
                    x86: [295, 5],
                    arm: [322, 5],
                    aarch64: [56],
                }[Deno.build.arch];
                if (!openatNumbers) throw new Error('Unsupported syscall table: ' + Deno.build.arch);
                const worker = new Worker('data:application/typescript;base64,' + btoa(${JSON.stringify(workerSource)}));
                await new Promise((resolve, reject) => {
                    worker.onmessage = event => event.data === 'queued' ? resolve() : reject(new Error('Unexpected Worker message'));
                    worker.onerror = reject;
                    worker.postMessage({ path: ${JSON.stringify(fifo)}, write: ${write} });
                });
                let blocked = false;
                const deadline = Date.now() + 2000;
                while (Date.now() < deadline && !blocked) {
                    for (const task of Deno.readDirSync('/proc/self/task')) {
                        const taskPath = '/proc/self/task/' + task.name;
                        if (Deno.readTextFileSync(taskPath + '/comm').trim() !== 'libuv-worker') continue;
                        const syscallNumber = Number(Deno.readTextFileSync(taskPath + '/syscall').trim().split(/\\s+/, 1)[0]);
                        if (openatNumbers.includes(syscallNumber)) {
                            blocked = true;
                            break;
                        }
                    }
                    if (!blocked) await new Promise(resolve => setTimeout(resolve, 5));
                }
                if (!blocked) throw new Error('libuv worker never entered the blocking FIFO open');
                if (${testCase.unlink ? 'true' : 'false'}) Deno.removeSync(${JSON.stringify(fifo)});
                worker.terminate();
                console.log('fifo-open-terminated');
            `;
            const result = await runWorkerProcess(source, 3000, { UV_THREADPOOL_SIZE: '1' }, 'SIGKILL');
            strictEqual(result.timedOut, false, `Worker.terminate() hung: ${result.stderr}`);
            strictEqual(result.code, 0, result.stderr);
            strictEqual(result.stdout.trim(), 'fifo-open-terminated');
        }
    });
});

async function waitForQueuedMessages(worker: Worker): Promise<void> {
    const channel = new MessageChannel();
    const ready = Promise.withResolvers<void>();
    const fail = (event: Event) => ready.reject(
        event instanceof ErrorEvent ? event.error : new Error('Worker message could not be decoded'),
    );
    const timer = setTimeout(() => ready.reject(new Error('Worker queue handshake timed out')), 3000);
    worker.addEventListener('error', fail);
    worker.addEventListener('messageerror', fail);
    channel.port2.onmessage = (event) => {
        if (event.data === 'queued') ready.resolve();
        else ready.reject(new Error('Unexpected Worker queue handshake'));
    };
    try {
        // The reply follows the payloads on the same native pipe, so the parent
        // has queued them without ever installing a Worker message listener.
        worker.postMessage(undefined, [channel.port1]);
        await ready.promise;
    } finally {
        clearTimeout(timer);
        worker.removeEventListener('error', fail);
        worker.removeEventListener('messageerror', fail);
        channel.port1.close();
        channel.port2.close();
    }
}

async function waitForWorkerExit(worker: Worker): Promise<void> {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
        try {
            worker.postMessage(() => {});
            return;
        } catch (error) {
            const name = (error as Error).name;
            strictEqual(name, 'DataCloneError');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Worker did not exit');
}

async function runWorkerProcess(
    source: string,
    timeoutMs = 10000,
    env: Record<string, string> = {},
    killSignal: Deno.Signal = 'SIGTERM',
    watchdog?: { progressFile: string; startupTimeoutMs: number; terminationTimeoutMs: number },
): Promise<{
    code: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
}> {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-web-worker-exit-' });
    const file = `${dir}/main.ts`;
    Deno.writeTextFileSync(file, source);
    const child = new Deno.Command(Deno.execPath(), {
        args: ['run', '--no-lock', file],
        stdout: 'piped',
        stderr: 'piped',
        env: { CTS_SILENT: 'true', ...env },
    }).spawn();
    let timedOut = false;
    let watching = true;
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
        timedOut = true;
        try { child.kill(killSignal); } catch {}
    };
    const arm = (duration: number) => {
        clearTimeout(timer);
        timer = setTimeout(expire, duration);
    };
    arm(watchdog?.startupTimeoutMs ?? timeoutMs);
    if (watchdog) {
        void (async () => {
            let phase = 'startup';
            while (watching && phase !== 'terminated') {
                try {
                    const next = Deno.readTextFileSync(watchdog.progressFile);
                    if (next === 'terminate-start' && phase === 'startup') {
                        phase = 'terminating';
                        arm(watchdog.terminationTimeoutMs);
                    } else if (next === 'terminated') {
                        phase = next;
                        arm(watchdog.terminationTimeoutMs);
                    }
                } catch {}
                if (watching && phase !== 'terminated') await new Promise(resolve => setTimeout(resolve, 10));
            }
        })();
    }

    try {
        const output = await child.output();
        return {
            code: output.code,
            stdout: decodeUtf8(output.stdout),
            stderr: decodeUtf8(output.stderr),
            timedOut,
        };
    } finally {
        watching = false;
        clearTimeout(timer);
        Deno.removeSync(dir, { recursive: true });
    }
}

Deno.test({ name: 'Worker upstream: data URL worker echoes messages and receives name', timeout: 10000 }, async () => {
    const source = `
        if (self.name !== 'data-worker') {
            throw new Error('invalid worker name: ' + self.name);
        }
        self.onmessage = (event) => {
            self.postMessage({
                data: event.data,
                memoryKeys: Object.keys(Deno.memoryUsage()),
                userAgent: typeof navigator.userAgent,
                hardwareConcurrency: typeof navigator.hardwareConcurrency,
            });
            self.close();
        };
    `;
    const worker = new Worker(`data:application/typescript;base64,${btoa(source)}`, {
        type: 'module',
        name: 'data-worker',
    });
    try {
        const reply = await nextWorkerMessage<{
            data: string; memoryKeys: string[]; userAgent: string; hardwareConcurrency: string;
        }>(
            worker, () => worker.postMessage('Hello World'),
        );
        strictEqual(reply.data, 'Hello World');
        strictEqual(JSON.stringify(reply.memoryKeys.sort()), JSON.stringify(['external', 'heapTotal', 'heapUsed', 'rss']));
        strictEqual(reply.userAgent, 'string');
        strictEqual(reply.hardwareConcurrency, 'number');
    } finally {
        worker.terminate();
    }
});

Deno.test({ name: 'Worker: deno permissions none denies host capabilities', timeout: 10000 }, async () => {
    const plugin = URL.createObjectURL(new Blob([`
        export async function check({ file, executable }) {
            const permissions = Deno.permissions;
            for (const name of ['read', 'write', 'env', 'run', 'net', 'sys', 'import', 'ffi']) {
                const descriptor = { name };
                for (const operation of ['query', 'querySync', 'request', 'requestSync', 'revoke', 'revokeSync']) {
                    const status = await permissions[operation](descriptor);
                    if (status.state !== 'denied' || status.partial) return [name, operation, status.state];
                }
            }
            const result = [];
            for (const operation of [
                () => Deno.env.get('CNO_WORKER_TEST'),
                () => Deno.readTextFile(new URL(file)),
                () => Deno.writeTextFile(new URL(file), 'unexpected'),
                () => fetch(file),
                () => fetch('http://127.0.0.1:1/'),
                () => new Deno.Command(executable, { args: ['--version'] }).output(),
                () => import(file),
                () => new Worker('data:text/javascript,'),
            ]) {
                try { await operation(); result.push('allowed'); }
                catch (error) { result.push(/^Requires (\\w+) access/.exec(error.message)?.[1] ?? error.message); }
            }
            result.push(await (await fetch('data:text/plain,ok')).text());
            return result;
        }
    `], { type: 'application/javascript' }));
    const source = `self.onmessage = async ({ data }) => {
        try { self.postMessage(await (await import(data.plugin)).check(data)); }
        catch (error) { self.postMessage(error.message); }
    };`;
    const path = writeWorker('export default "parent"');
    let worker: Worker | undefined;
    try {
        const file = pathToFileURL(path).href;
        strictEqual((await import(file)).default, 'parent');
        const options = { type: 'module', deno: { permissions: 'none' }, __cno_denied_permissions: false } as const;
        worker = new Worker(`data:application/javascript;base64,${btoa(source)}`, options);
        const reply = nextWorkerMessage(worker);
        worker.postMessage({ plugin, file, executable: Deno.execPath() });
        deepStrictEqual(await reply, ['env', 'read', 'write', 'read', 'net', 'run', 'read', 'run', 'ok']);
        strictEqual(await Deno.readTextFile(path), 'export default "parent"');
    } finally {
        worker?.terminate();
        URL.revokeObjectURL(plugin);
        unlinkSync(path);
    }
});

Deno.test({ name: 'Worker upstream: blob URL worker can dynamically import blob modules', timeout: 10000 }, async () => {
    const moduleCode = `
        const hash = await crypto.subtle.digest('SHA-1', new TextEncoder().encode('data'));
        const storage = new Uint8Array(10).fill(0xa5);
        const bytes = storage.subarray(1, 9);
        const random = crypto.getRandomValues(bytes);
        export default {
            value: 'blob-module', hashLength: hash.byteLength,
            randomLength: random.length, sameRandomView: random === bytes,
            randomGuards: [storage[0], storage[9]],
        };
    `;
    const workerUrl = URL.createObjectURL(new Blob([`
        self.postMessage('worker ready');
        self.onmessage = async (event) => {
            self.postMessage('before import');
            const moduleUrl = URL.createObjectURL(new Blob([event.data.moduleCode]));
            const mod = await import(moduleUrl);
            URL.revokeObjectURL(moduleUrl);
            self.postMessage(mod.default);
            self.close();
        };
    `]));
    const worker = new Worker(workerUrl, { type: 'module' });
    try {
        const messages: unknown[] = await new Promise((resolve, reject) => {
            const out: unknown[] = [];
            worker.onerror = reject;
            worker.onmessage = (event) => {
                out.push(event.data);
                if (event.data === 'worker ready') worker.postMessage({ moduleCode });
                else if (typeof event.data === 'object') resolve(out);
            };
        });
        strictEqual(JSON.stringify(messages), JSON.stringify([
            'worker ready',
            'before import',
            {
                value: 'blob-module', hashLength: 20,
                randomLength: 8, sameRandomView: true, randomGuards: [0xa5, 0xa5],
            },
        ]));
    } finally {
        worker.terminate();
        URL.revokeObjectURL(workerUrl);
    }
});

Deno.test({ name: 'Worker: imports live parent blob URLs on demand and keeps loaded modules', timeout: 10000 }, async () => {
    const entry = URL.createObjectURL(new Blob([`
        import { isMainThread, parentPort, workerData } from 'node:worker_threads';
        self.onmessage = async ({ data }) => {
            try {
                const module = await import(data);
                self.postMessage([module.default, module === await import(data.replace('blob:', 'BLOB:'))]);
            } catch (error) {
                self.postMessage(error.message);
            }
        };
        self.postMessage([isMainThread, parentPort, workerData]);
    `], { type: 'application/javascript' }));
    const worker = new Worker(entry, { type: 'module' });
    const script = URL.createObjectURL(new Blob(['export default "你好"'], { type: 'application/javascript' }));
    const revoked = URL.createObjectURL(new Blob(['export default "unreachable"']));
    const load = (url: string) => nextWorkerMessage(worker, () => worker.postMessage(url));
    try {
        deepStrictEqual(await nextWorkerMessage(worker), [true, null, null]);
        URL.revokeObjectURL(revoked);
        ok(String(await load(revoked)).includes('Invalid object URL'));
        deepStrictEqual(await load(script), ['你好', true]);
        URL.revokeObjectURL(script);
        deepStrictEqual(await load(script), ['你好', true]);
    } finally {
        worker.terminate();
        URL.revokeObjectURL(entry);
        URL.revokeObjectURL(script);
        URL.revokeObjectURL(revoked);
    }
});

for (const useOptions of [false, true]) {
    Deno.test({ name: `Worker: postMessage transfers ArrayBuffer views (${useOptions ? 'options' : 'array'})`, timeout: 10000 }, () => withWorkerFile(`
            self.onmessage = (event) => {
                const view = event.data.view;
                self.postMessage({
                    isUint8Array: view instanceof Uint8Array,
                    byteOffset: view.byteOffset,
                    length: view.length,
                    first: view[0],
                    second: view[1],
                    bufferLength: view.buffer.byteLength,
                });
            };
        `, async (worker) => {
        const values = useOptions ? [51, 52, 53] : [10, 11, 12];
        const buffer = new ArrayBuffer(8);
        const view = new Uint8Array(buffer, 2, 3);
        view.set(values);
        const reply = await nextWorkerMessage<{
            isUint8Array: boolean; byteOffset: number; length: number;
            first: number; second: number; bufferLength: number;
        }>(worker, () => {
            if (useOptions) worker.postMessage({ view }, { transfer: [buffer] });
            else worker.postMessage({ view }, [buffer]);
        });
        ok(reply.isUint8Array);
        strictEqual(reply.byteOffset, 2);
        strictEqual(reply.length, 3);
        strictEqual(reply.first, values[0]);
        strictEqual(reply.second, values[1]);
        strictEqual(reply.bufferLength, 8);
        strictEqual(buffer.byteLength, 0);
    }));
}

Deno.test({ name: 'Worker: postMessage transfer-only ArrayBuffer detaches without payload reference', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            self.postMessage({
                tag: event.data.tag,
                hasBuffer: 'buffer' in event.data,
            });
        };
    `, async (worker) => {
    const buffer = new ArrayBuffer(4);
    new Uint8Array(buffer).set([1, 2, 3, 4]);
    const reply = await nextWorkerMessage<{ tag: string; hasBuffer: boolean }>(
        worker, () => worker.postMessage({ tag: 'buffer-only' }, [buffer]),
    );
    strictEqual(buffer.byteLength, 0);
    strictEqual(reply.tag, 'buffer-only');
    strictEqual(reply.hasBuffer, false);
}));

Deno.test({ name: 'Worker: postMessage preserves shared backing buffer without transfer', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            const a = event.data.a;
            const b = event.data.b;
            self.postMessage({
                sameBuffer: a.buffer === b.buffer,
                aOffset: a.byteOffset,
                bOffset: b.byteOffset,
                bFourth: b[3],
            });
        };
    `, async (worker) => {
    const buffer = new ArrayBuffer(8);
    const a = new Uint8Array(buffer, 0, 4);
    const b = new Uint8Array(buffer, 2, 4);
    a.set([1, 2, 3, 4]);
    b.set([5, 6], 2);
    const reply = await nextWorkerMessage<{
        sameBuffer: boolean; aOffset: number; bOffset: number; bFourth: number;
    }>(worker, () => worker.postMessage({ a, b }));
    ok(reply.sameBuffer);
    strictEqual(reply.aOffset, 0);
    strictEqual(reply.bOffset, 2);
    strictEqual(reply.bFourth, 6);
    strictEqual(buffer.byteLength, 8);
}));

Deno.test({ name: 'Worker: postMessage clones structured data types', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            const data = event.data;
            const mapKey = Array.from(data.map.keys())[0];
            self.postMessage({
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
        };
    `, async (worker) => {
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
    const regex = /worker-data/gy;
    regex.lastIndex = 3;
    const error = new TypeError('bad main payload') as TypeError & { code?: string; cause?: unknown };
    error.code = 'DROP_ME';
    error.cause = { reason: 'nested' };
    const reply = await nextWorkerMessage(worker, () => {
        worker.postMessage({
            date: new Date(123456),
            regex,
            error,
            instance,
            circular,
            ref,
            map: new Map([[ref, 'value']]),
            set: new Set([ref]),
        });
    });
    deepStrictEqual(reply, {
        isDate: true, dateTime: 123456, isRegExp: true, regexSource: 'worker-data',
        regexFlags: 'gy', regexLastIndex: 0, isTypeError: true,
        errorName: 'TypeError', errorMessage: 'bad main payload', errorHasCode: false, errorCause: 'nested',
        instanceProtoIsObject: true, instanceValue: 33, symbolCount: 0,
        circular: true, mapKeyMatchesRef: true, setHasRef: true,
    });
}));

Deno.test({ name: 'Worker: postMessage is queued until worker installs onmessage', timeout: 10000 }, () => withWorkerFile(`
        queueMicrotask(() => {
            self.onmessage = (event) => {
                self.postMessage({ value: event.data });
            };
        });
    `, async (worker) => {
    const reply = await nextWorkerMessage<{ value: string }>(worker, () => worker.postMessage('queued'));
    strictEqual(reply.value, 'queued');
}));

Deno.test({ name: 'Worker: message listener cleanup releases its control pipe', timeout: 50000 }, async () => {
    const workerProgram = (workerSource: string, receiveMessage: boolean) => `
        const source = ${JSON.stringify(workerSource)};
        const worker = new Worker('data:application/typescript;base64,' + btoa(source), { type: 'module' });
        ${receiveMessage ? `
            worker.onmessage = (event) => console.log(String(event.data));
            worker.postMessage('go');
        ` : ''}
    `;
    const cases = [
        {
            name: 'once',
            source: workerProgram(`
                self.addEventListener('message', () => self.postMessage('once'), { once: true });
            `, true),
            output: 'once',
        },
        {
            name: 'abort signal',
            source: workerProgram(`
                const controller = new AbortController();
                self.addEventListener('message', () => {}, { signal: controller.signal });
                controller.abort();
            `, false),
            output: '',
        },
        {
            name: 'duplicate and capture listeners',
            source: workerProgram(`
                // Ensure the parent message is queued before registration so
                // listener identity/capture cleanup is exercised deterministically.
                await new Promise((resolve) => setTimeout(resolve, 20));
                let calls = 0;
                const listener = () => {
                    calls++;
                    self.removeEventListener('message', listener, true);
                    self.postMessage(calls);
                };
                self.addEventListener('message', listener);
                self.addEventListener('message', listener);
                self.addEventListener('message', listener, true);
                self.removeEventListener('message', listener);
            `, true),
            output: '1',
        },
    ];

    for (const testCase of cases) {
        const result = await runWorkerProcess(testCase.source);
        strictEqual(result.timedOut, false, `${testCase.name}: process did not exit`);
        strictEqual(result.code, 0, `${testCase.name}: ${result.stderr}`);
        strictEqual(result.stdout.trim(), testCase.output, `${testCase.name}: ${result.stdout}`);
    }
});

Deno.test({ name: 'Worker: self.close completes teardown when a BroadcastChannel close listener throws', timeout: 10000 }, async () => {
    for (const thrown of ["new Error('close listener failed')", 'undefined', 'null']) {
        await withWorkerFile(`
            const { pipe } = import.meta.use('worker');
            const receive = pipe.onmessage;
            const receiveError = pipe.onmessageerror;
            const firstError = ${thrown};
            const first = new BroadcastChannel('cno-worker-close-throw-first-${Deno.pid}-${Date.now()}');
            const second = new BroadcastChannel('cno-worker-close-throw-second-${Deno.pid}-${Date.now()}');
            let secondCloseEvents = 0;
            let messages = 0;
            let messageErrors = 0;
            first.addEventListener('close', () => {
                receive('reentrant-close');
                receiveError(new TypeError('reentrant error'));
                self.close();
                throw firstError;
            });
            second.addEventListener('close', () => {
                secondCloseEvents++;
                throw new Error('later close error');
            });
            self.onmessageerror = () => { messageErrors++; };
            self.onmessage = () => {
                messages++;
                let preservedError = false;
                try { self.close(); } catch (error) { preservedError = error === firstError; }
                self.postMessage({
                    firstClosed: first.closed, secondClosed: second.closed, secondCloseEvents,
                    messages, messageErrors, preservedError,
                    receiving: typeof pipe.onmessage === 'function' || typeof pipe.onmessageerror === 'function',
                });
            };
            self.postMessage('ready');
        `, async (worker) => {
            const ready = nextWorkerMessage<unknown>(worker);
            strictEqual(await ready, 'ready');

            const closed = nextWorkerMessage<unknown>(worker);
            worker.postMessage('close');
            deepStrictEqual(await closed, {
                firstClosed: true, secondClosed: true, secondCloseEvents: 1,
                messages: 1, messageErrors: 0, preservedError: true, receiving: false,
            });
            await waitForWorkerExit(worker);
        }, { type: 'module' });
    }
});

Deno.test({ name: 'Worker: self.close discards queued messages before and during flush', timeout: 10000 }, async () => {
    for (const closeBeforeFlush of [false, true]) {
        await withWorkerFile(`
            const { pipe } = import.meta.use('worker');
            const receive = pipe.onmessage;
            const messages = [];
            receive('first');
            receive('second');
            self.onmessage = (event) => {
                messages.push(event.data);
                try { self.close(); } catch {}
            };
            if (${closeBeforeFlush}) {
                try { self.close(); } catch {}
            }
            queueMicrotask(() => {
                receive('after-close');
                self.postMessage(messages);
            });
        `, async (worker) => {
            const messages = await nextWorkerMessage<unknown>(worker);
            deepStrictEqual(messages, closeBeforeFlush ? [] : ['first']);
            await waitForWorkerExit(worker);
        }, { type: 'module' });
    }
});

Deno.test({ name: 'Worker: recoverable messageerror preserves pipe leases and local channels', timeout: 10000 }, async () => {
    const channelName = `cno-worker-messageerror-${Deno.pid}-${Date.now()}`;
    const file = writeWorker(`
        const { pipe } = import.meta.use('worker');
        const channel = new BroadcastChannel(${JSON.stringify(channelName)});
        channel.onmessage = (event) => self.postMessage({ type: 'broadcast', data: event.data });
        let transferredPort: MessagePort | undefined;
        self.onmessageerror = () => self.postMessage({ type: 'messageerror' });
        self.onmessage = (event) => {
            if (event.data === 'init') {
                transferredPort = event.ports[0];
                transferredPort.onmessage = (message) => transferredPort?.postMessage('port:' + message.data);
                self.postMessage({ type: 'port-ready' });
            } else if (event.data === 'bad-frame') {
                pipe.onmessageerror?.(new TypeError('invalid structured clone'));
                self.postMessage({ type: 'worker-message', data: 'after-messageerror' });
            } else if (event.data === 'release-channels') {
                channel.close();
                transferredPort?.close();
                self.postMessage({ type: 'channels-released' });
            } else {
                self.postMessage({ type: 'worker-message', data: event.data });
            }
        };
    `);
    const worker = new Worker(file, { type: 'module' });
    const channel = new BroadcastChannel(channelName);
    const ports = new MessageChannel();
    type WorkerReply = { type: string; data?: unknown };
    const received: WorkerReply[] = [];
    const waiters: Array<(data: WorkerReply) => void> = [];
    worker.onmessage = (event) => {
        const waiter = waiters.shift();
        const data = event.data as WorkerReply;
        if (waiter) waiter(data);
        else received.push(data);
    };
    const nextMessage = (): Promise<WorkerReply> => {
        const queued = received.shift();
        if (queued !== undefined) return Promise.resolve(queued);
        return new Promise((resolve) => waiters.push(resolve));
    };
    try {
        const portReady = nextMessage();
        worker.postMessage('init', [ports.port1]);
        strictEqual((await portReady).type, 'port-ready');

        worker.postMessage('bad-frame');
        strictEqual((await nextMessage()).type, 'messageerror');
        const afterMessageError = await nextMessage();
        strictEqual(afterMessageError.type, 'worker-message');
        strictEqual(afterMessageError.data, 'after-messageerror');

        worker.postMessage('still-listening');
        const workerMessage = await nextMessage();
        strictEqual(workerMessage.type, 'worker-message');
        strictEqual(workerMessage.data, 'still-listening');

        channel.postMessage('still-subscribed');
        const broadcast = await nextMessage();
        strictEqual(broadcast.type, 'broadcast');
        strictEqual(broadcast.data, 'still-subscribed');

        const portReply = nextPortMessage<unknown>(ports.port2);
        ports.port2.postMessage('ping');
        strictEqual(await portReply, 'port:ping');

        worker.postMessage('release-channels');
        strictEqual((await nextMessage()).type, 'channels-released');
        worker.postMessage('still-referenced');
        const afterChannelRelease = await nextMessage();
        strictEqual(afterChannelRelease.type, 'worker-message');
        strictEqual(afterChannelRelease.data, 'still-referenced');
    } finally {
        worker.terminate();
        channel.close();
        ports.port2.close();
        unlinkSync(file);
    }
});

Deno.test({ name: 'Worker: listener-free message gaps are not replayed after re-registration', timeout: 10000 }, () => withWorkerFile(`
        const first = () => {};
        self.addEventListener('message', first);
        self.removeEventListener('message', first);
        self.postMessage('ready');
        setTimeout(() => {
            self.addEventListener('message', (event) => {
                self.postMessage(event.data);
                self.close();
            }, { once: true });
            self.postMessage('listening');
        }, 100);
    `, async (worker) => {
    const received = await new Promise<unknown>((resolve, reject) => {
        worker.onerror = reject;
        worker.onmessage = (event) => {
            if (event.data === 'ready') worker.postMessage('dropped');
            else if (event.data === 'listening') worker.postMessage('live');
            else resolve(event.data);
        };
    });
    strictEqual(received, 'live');
}));

Deno.test({ name: 'Worker upstream: postMessage undefined round-trips without messageerror', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            self.postMessage({
                isUndefined: typeof event.data === 'undefined',
                hasDataProperty: 'data' in event,
            });
            self.postMessage(undefined);
        };
    `, async (worker) => {
    const replies = await new Promise<unknown[]>((resolve, reject) => {
        const messages: unknown[] = [];
        worker.onmessage = (event) => {
            messages.push(event.data);
            if (messages.length === 2) resolve(messages);
        };
        worker.onmessageerror = () => reject(new Error('unexpected messageerror'));
        worker.onerror = reject;
        worker.postMessage(undefined);
    });
    deepStrictEqual(replies, [{ isUndefined: true, hasDataProperty: true }, undefined]);
}, { type: 'module' }));

Deno.test({ name: 'Worker: message event handlers run in registration order', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            self.postMessage(event.data);
        };
    `, async (worker) => {
    const order: number[] = [];
    const done = new Promise<void>((resolve, reject) => {
        worker.addEventListener('message', () => order.push(1));
        worker.onmessage = () => order.push(2);
        worker.addEventListener('message', () => order.push(3));
        worker.addEventListener('message', () => resolve());
        worker.onerror = reject;
    });
    worker.postMessage('order');
    await done;
    strictEqual(JSON.stringify(order), JSON.stringify([1, 2, 3]));
}));

Deno.test({ name: 'Worker upstream: handler can run while module top-level await is pending', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = () => {
            self.postMessage('triggered worker handler');
            self.close();
        };
        self.postMessage('ready');
        await new Promise((resolve) => setTimeout(resolve, 1000));
        self.postMessage('never');
    `, async (worker) => {
    await new Promise<void>((resolve, reject) => {
        worker.onerror = reject;
        worker.onmessage = (event) => {
            if (event.data === 'ready') worker.postMessage('trigger worker handler');
            else if (event.data === 'triggered worker handler') resolve();
            else reject(new Error(`unexpected worker message: ${String(event.data)}`));
        };
    });
}, { type: 'module' }));

Deno.test({ name: 'Worker: terminate interrupts blocked worker execution', timeout: 30000 }, async () => {
    const cases = [
        {
            name: 'Atomics.wait',
            workerSource: `self.onmessage = ({ data }) => {
                self.postMessage('ready');
                const state = new Int32Array(data);
                try {
                    Atomics.wait(state, 0, 0);
                } catch {
                    Atomics.store(state, 1, 1);
                }
                Atomics.store(state, 2, 1);
            };`,
            expected: 'terminated 0 0',
        },
        {
            name: 'busy JavaScript loop',
            workerSource: `self.onmessage = () => {
                self.postMessage('ready');
                while (true) {}
            };`,
            expected: 'terminated',
        },
        {
            name: 'busy exit listener',
            workerSource: `import process from 'node:process';
                process.on('exit', () => {
                    Deno.writeTextFileSync(__TERMINATION_LISTENER_FILE__, 'entered');
                    while (true) {}
                });
                self.onmessage = () => self.postMessage('ready');`,
            expected: 'terminated',
            exitListenerMarker: true,
        },
    ];

    for (const testCase of cases) {
        const progressFile = Deno.makeTempFileSync({ prefix: 'worker-termination-phase-' });
        const exitListenerFile = `${progressFile}.exit-listener`;
        const workerSource = testCase.workerSource.replace(
            '__TERMINATION_LISTENER_FILE__',
            JSON.stringify(exitListenerFile),
        );
        const source = `
            const workerSource = ${JSON.stringify(workerSource)};
            const worker = new Worker('data:application/typescript;base64,' + btoa(workerSource), { type: 'module' });
            const state = new Int32Array(new SharedArrayBuffer(12));
            worker.onerror = event => {
                console.error('worker error:', event.message);
                Deno.exit(1);
            };
            worker.onmessage = () => {
                Deno.writeTextFileSync(${JSON.stringify(progressFile)}, 'ready');
                setTimeout(() => {
                    Deno.writeTextFileSync(${JSON.stringify(progressFile)}, 'terminate-start');
                    worker.terminate();
                    Deno.writeTextFileSync(${JSON.stringify(progressFile)}, 'terminated');
                    console.log('terminated' + (${JSON.stringify(testCase.name)} === 'Atomics.wait'
                        ? ' ' + Atomics.load(state, 1) + ' ' + Atomics.load(state, 2)
                        : ''));
                }, 25);
            };
            worker.postMessage(${JSON.stringify(testCase.name)} === 'Atomics.wait' ? state.buffer : 'start');
        `;
        try {
            const result = await runWorkerProcess(source, 3000, {}, 'SIGKILL', {
                progressFile,
                startupTimeoutMs: 15000,
                terminationTimeoutMs: 3000,
            });
            strictEqual(result.timedOut, false, `${testCase.name}: termination did not finish by stage deadline`);
            strictEqual(result.code, 0, `${testCase.name}: ${result.stderr}`);
            strictEqual(result.stdout.trim(), testCase.expected, `${testCase.name}: ${result.stdout}`);
            if (testCase.exitListenerMarker) {
                strictEqual(Deno.readTextFileSync(exitListenerFile), 'entered', 'terminate must interrupt the exit listener');
            }
            ok(!result.stderr.includes('InternalError: interrupted'), `${testCase.name}: ${result.stderr}`);
        } finally {
            Deno.removeSync(progressFile);
            if (testCase.exitListenerMarker) Deno.removeSync(exitListenerFile);
        }
    }

    const isolation = await runWorkerProcess(`
        const source = ${JSON.stringify(`self.onmessage = ({ data }) => {
            self.postMessage('ready');
            Atomics.wait(new Int32Array(data), 0, 0);
            self.postMessage('awake');
        };`)};
        const shared = new SharedArrayBuffer(4);
        const first = new Worker('data:application/typescript;base64,' + btoa(source), { type: 'module' });
        const second = new Worker('data:application/typescript;base64,' + btoa(source), { type: 'module' });
        let ready = 0;
        let secondAwoke = false;
        const checkReady = () => {
            ready++;
            if (ready !== 2) return;
            setTimeout(() => {
                first.terminate();
                setTimeout(() => {
                    second.terminate();
                    console.log(secondAwoke ? 'cross-runtime wake' : 'isolated');
                }, 25);
            }, 25);
        };
        first.onmessage = (event) => event.data === 'ready' ? checkReady() : undefined;
        second.onmessage = (event) => {
            if (event.data === 'ready') checkReady();
            else if (event.data === 'awake') secondAwoke = true;
        };
        first.postMessage(shared);
        second.postMessage(shared);
    `, 3000);
    strictEqual(isolation.timedOut, false, `runtime targeting: termination did not hang`);
    strictEqual(isolation.code, 0, `runtime targeting: ${isolation.stderr}`);
    strictEqual(isolation.stdout.trim(), 'isolated', `runtime targeting: ${isolation.stdout}`);
    ok(!isolation.stderr.includes('InternalError: interrupted'), `runtime targeting: ${isolation.stderr}`);
});

Deno.test({ name: 'Worker: nested workers can exchange messages', timeout: 10000 }, () => withTempDir('web-worker-nested', async (dir) => {
    const childFile = `${dir}/child.ts`;
    const parentFile = `${dir}/parent.ts`;
    writeFileSync(childFile, `
        self.onmessage = (event) => {
            self.postMessage({ name: self.name, value: event.data });
        };
    `);
    writeFileSync(parentFile, `
        self.onmessage = (event) => {
            const child = new Worker(${JSON.stringify(childFile)}, { type: 'module', name: 'nested-child' });
            child.onmessage = (message) => {
                self.postMessage({ type: 'nested', data: message.data });
                child.terminate();
            };
            child.onerror = (error) => {
                self.postMessage({ type: 'error', message: error.message });
            };
            child.postMessage(event.data);
        };
    `);
    const worker = new Worker(parentFile, { type: 'module', name: 'nested-parent' });
    try {
        const reply = await nextWorkerMessage<
            { type: 'nested'; data: { name: string; value: string } } | { type: 'error'; message: string }
        >(worker, () => worker.postMessage('hello nested'));
        ok(reply.type === 'nested');
        strictEqual(reply.data.name, 'nested-child');
        strictEqual(reply.data.value, 'hello nested');
    } finally {
        worker.terminate();
    }
}));

for (const [name, source, message] of [
    ['runtime errors dispatch cancelable error events', "throw new Error('worker boom')", 'worker boom'],
    ['unhandled rejections dispatch error events', "Promise.reject(new Error('worker rejection'))", 'worker rejection'],
] as const) {
    Deno.test({ name: `Worker: ${name}`, timeout: 10000 }, () => withWorkerFile(`
            setTimeout(() => {
                ${source};
            }, 0);
        `, async (worker) => {
        const event = await new Promise<ErrorEvent>((resolve, reject) => {
            worker.onmessage = () => reject(new Error('unexpected worker message'));
            worker.onerror = (error) => {
                error.preventDefault();
                resolve(error);
            };
        });
        strictEqual(event.message, message);
        ok(event.error instanceof Error);
        strictEqual((event.error as Error).message, message);
        strictEqual(event.defaultPrevented, true);
    }, { type: 'module' }));
}

Deno.test({ name: 'Worker: preventDefault on rejection error suppresses core stderr', timeout: 15000 }, async () => {
    const workerFile = writeWorker(`
        setTimeout(() => {
            Promise.reject(new Error('quiet worker rejection'));
        }, 0);
    `);
    try {
        const { code, stdout, stderr, timedOut } = await runWorkerProcess(`
            const worker = new Worker(${JSON.stringify(workerFile)}, { type: 'module' });
            await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('worker error timeout')), 5000);
                worker.onmessage = () => reject(new Error('unexpected worker message'));
                worker.onerror = (event) => {
                    event.preventDefault();
                    clearTimeout(timeout);
                    resolve(undefined);
                };
            });
            worker.terminate();
            console.log('worker-error-handled');
        `);
        strictEqual(timedOut, false, stderr);
        strictEqual(code, 0, stderr);
        ok(stdout.includes('worker-error-handled'), stdout);
        strictEqual(stderr.includes('[CORE] PROMISE_REJECTION'), false, stderr);
        strictEqual(stderr.includes('quiet worker rejection'), false, stderr);
    } finally {
        unlinkSync(workerFile);
    }
});

for (const useOptions of [false, true]) {
    Deno.test({ name: `Worker: self.postMessage transfers ArrayBuffer views (${useOptions ? 'options' : 'array'})`, timeout: 10000 }, async () => {
        const values = useOptions ? [61, 62, 63] : [31, 32, 33];
        await withWorkerFile(`
            const buffer = new ArrayBuffer(8);
            const view = new Uint8Array(buffer, 2, 3);
            view.set(${JSON.stringify(values)});
            if (${useOptions}) self.postMessage({ view }, { transfer: [buffer] });
            else self.postMessage({ view }, [buffer]);
            self.postMessage({ afterDetach: buffer.byteLength });
        `, async (worker) => {
            const messages: any[] = await new Promise((resolve, reject) => {
                const out: any[] = [];
                worker.onmessage = (event) => {
                    out.push(event.data);
                    if (out.length === 2) resolve(out);
                };
                worker.onerror = reject;
            });
            const received = messages[0].view;
            const index = useOptions ? 2 : 1;
            ok(received instanceof Uint8Array);
            strictEqual(received.byteOffset, 2);
            strictEqual(received.length, 3);
            strictEqual(received[index], values[index]);
            strictEqual(received.buffer.byteLength, 8);
            strictEqual(messages[1].afterDetach, 0);
        });
    });
}

Deno.test({ name: 'Worker upstream: message handler errors dispatch cancelable error events', timeout: 10000 }, () => withWorkerFile(`
        self.postMessage('ready');
        self.onmessage = () => {
            throw new Error('message handler boom');
        };
    `, async (worker) => {
    const event = await new Promise<ErrorEvent>((resolve, reject) => {
        worker.onmessage = () => worker.postMessage('go');
        worker.onerror = (error) => {
            error.preventDefault();
            resolve(error);
        };
        setTimeout(() => reject(new Error('worker error timeout')), 5000);
    });
    strictEqual(event.message, 'message handler boom');
    ok(event.error instanceof Error);
    strictEqual((event.error as Error).message, 'message handler boom');
    strictEqual(event.defaultPrevented, true);
}, { type: 'module', name: 'handler-error-worker' }));

Deno.test({ name: 'Worker upstream: terminating pending TLA workers is stable', timeout: 15000 }, async () => {
    const continuationDelay = 2000;
    const source = `
        self.postMessage('started');
        await new Promise((resolve) => {
            self.onmessage = (event) => {
                if (event.data === 'continue') {
                    self.onmessage = arm => {
                        if (arm.data !== 'arm') return;
                        self.onmessage = null;
                        setTimeout(resolve, ${continuationDelay});
                        self.postMessage('armed');
                    };
                    self.postMessage('pending');
                }
            };
        });
        self.postMessage('late');
    `;
    const url = `data:application/typescript;base64,${btoa(source)}`;
    const workers: Array<{ worker: Worker; messages: string[]; failure?: Error }> = [];
    try {
        const started: Promise<void>[] = [];
        const pending: Promise<void>[] = [];
        const armed: Promise<void>[] = [];
        const terminated: Promise<void>[] = [];
        const failures: Promise<never>[] = [];
        for (let i = 0; i < 10; i++) {
            const worker = new Worker(url, { type: 'module' });
            const messages: string[] = [];
            const probe: { worker: Worker; messages: string[]; failure?: Error } = { worker, messages };
            workers.push(probe);

            let rejectFailure!: (error: Error) => void;
            const failure = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
            const fail = (error: Error): void => {
                probe.failure ??= error;
                rejectFailure(error);
            };
            // Late worker errors must remain observable even between the two
            // handshakes and during the post-termination quiet period.
            void failure.catch(() => {});
            failures.push(failure);
            const startedSignal = Promise.withResolvers<void>();
            const pendingSignal = Promise.withResolvers<void>();
            const armedSignal = Promise.withResolvers<void>();
            const terminatedSignal = Promise.withResolvers<void>();
            worker.onmessage = (event) => {
                const message = String(event.data);
                messages.push(message);
                if (message === 'started') startedSignal.resolve();
                else if (message === 'pending') pendingSignal.resolve();
                else if (message === 'armed') {
                    armedSignal.resolve();
                    worker.terminate();
                    worker.terminate();
                    terminatedSignal.resolve();
                }
                else fail(new Error(`unexpected worker message: ${message}`));
            };
            worker.onerror = (event) => fail(event.error instanceof Error ? event.error : new Error(event.message || 'worker error'));
            worker.onmessageerror = () => fail(new Error('worker message decode failed'));

            started.push(startedSignal.promise);
            pending.push(pendingSignal.promise);
            armed.push(armedSignal.promise);
            terminated.push(terminatedSignal.promise);
        }

        const waitForPhase = (signals: Promise<void>[], phase: string) => {
            let timer: ReturnType<typeof setTimeout>;
            const deadline = new Promise<void>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`workers did not reach ${phase}`)), 5000);
            });
            return Promise.race([Promise.all(signals), ...failures, deadline]).finally(() => clearTimeout(timer));
        };
        await waitForPhase(started, 'module evaluation');
        for (const { worker } of workers) worker.postMessage('continue');
        await waitForPhase(pending, 'pending top-level await');
        for (const { worker } of workers) worker.postMessage('arm');
        await waitForPhase(armed, 'continuation timers');
        await waitForPhase(terminated, 'termination');
        await new Promise((resolve) => setTimeout(resolve, continuationDelay + 100));
        for (const { messages, failure } of workers) {
            if (failure) throw failure;
            deepStrictEqual(messages, ['started', 'pending', 'armed']);
        }
    } finally {
        for (const { worker } of workers) worker.terminate();
    }
});

Deno.test({ name: 'Worker: WebAssembly streaming APIs work inside worker', timeout: 10000 }, () => withWorkerFile(`
        const bytes = new Uint8Array([${Array.from(ADD_WASM).join(',')}]);
        const response = () => new Response(bytes, {
            headers: { 'Content-Type': 'application/wasm' },
        });
        const module = await WebAssembly.compileStreaming(Promise.resolve(response()));
        const instance = await WebAssembly.instantiate(module);
        const streamed = await WebAssembly.instantiateStreaming(Promise.resolve(response()));
        self.postMessage({
            compiled: instance.exports.add(4, 6),
            streamed: streamed.instance.exports.add(8, 9),
        });
    `, async (worker) => {
    const reply = await nextWorkerMessage<{ compiled: number; streamed: number }>(worker);
    strictEqual(reply.compiled, 10);
    strictEqual(reply.streamed, 17);
}));

Deno.test({ name: 'Worker: can import WebAssembly modules', timeout: 10000 }, () => withTempDir('web-worker-wasm', async (dir) => {
    const wasmFile = `${dir}/add.wasm`;
    const workerFile = `${dir}/worker.ts`;
    writeFileSync(wasmFile, ADD_WASM);
    writeFileSync(workerFile, `
        import wasm, { add } from './add.wasm';
        self.postMessage({
            named: add(20, 22),
            defaultExport: wasm.add(5, 7),
        });
    `);
    const worker = new Worker(workerFile);
    try {
        const reply = await nextWorkerMessage<{ named: number; defaultExport: number }>(worker);
        strictEqual(reply.named, 42);
        strictEqual(reply.defaultExport, 12);
        worker.terminate();

        const { instance } = await WebAssembly.instantiate(ADD_WASM);
        strictEqual((instance.exports as { add: (a: number, b: number) => number }).add(1, 2), 3);
    } finally {
        worker.terminate();
    }
}));

Deno.test({ name: 'Worker: WebAssembly remains usable across sequential workers', timeout: 10000 }, async () => {
    const runWorker = async (left: number, right: number) => {
        return withWorkerFile(`
            const bytes = new Uint8Array([${Array.from(ADD_WASM).join(',')}]);
            const { instance } = await WebAssembly.instantiate(bytes);
            self.postMessage(instance.exports.add(${left}, ${right}));
        `, (worker) => nextWorkerMessage<number>(worker));
    };

    strictEqual(await runWorker(2, 5), 7);
    strictEqual(await runWorker(11, 13), 24);

    const { instance } = await WebAssembly.instantiate(ADD_WASM);
    strictEqual((instance.exports as { add: (a: number, b: number) => number }).add(3, 4), 7);
});

Deno.test({ name: 'Worker: self.postMessage transfer-only ArrayBuffer detaches without payload reference', timeout: 10000 }, () => withWorkerFile(`
        const buffer = new ArrayBuffer(4);
        new Uint8Array(buffer).set([1, 2, 3, 4]);
        self.postMessage({ tag: 'buffer-only' }, [buffer]);
        self.postMessage({ afterDetach: buffer.byteLength });
    `, async (worker) => {
    const messages: any[] = await new Promise((resolve, reject) => {
        const out: any[] = [];
        worker.onmessage = (event) => {
            out.push(event.data);
            if (out.length === 2) resolve(out);
        };
        worker.onerror = reject;
    });
    strictEqual(messages[0].tag, 'buffer-only');
    strictEqual('buffer' in messages[0], false);
    strictEqual(messages[1].afterDetach, 0);
}));

Deno.test({ name: 'Worker: self.postMessage preserves shared backing buffer without transfer', timeout: 10000 }, () => withWorkerFile(`
        const buffer = new ArrayBuffer(8);
        const a = new Uint8Array(buffer, 0, 4);
        const b = new Uint8Array(buffer, 2, 4);
        a.set([1, 2, 3, 4]);
        b.set([5, 6], 2);
        self.postMessage({ a, b });
    `, async (worker) => {
    const received = await nextWorkerMessage<{ a: Uint8Array; b: Uint8Array }>(worker);
    ok(received.a instanceof Uint8Array);
    ok(received.b instanceof Uint8Array);
    strictEqual(received.a.buffer, received.b.buffer);
    strictEqual(received.a.byteOffset, 0);
    strictEqual(received.b.byteOffset, 2);
    strictEqual(received.b[3], 6);
}));

Deno.test({ name: 'Worker: self.postMessage clones structured data types', timeout: 10000 }, () => withWorkerFile(`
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
        const regex = /from-worker/gi;
        regex.lastIndex = 4;
        const error = new RangeError('bad worker payload');
        error.code = 'DROP_ME';
        error.cause = { reason: 'worker-nested' };
        self.postMessage({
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
        instance: { value: number }; circular: { self: unknown }; ref: { id: number };
        map: Map<object, string>; set: Set<object>;
    }>(worker);
    ok(data.date instanceof Date);
    strictEqual(data.date.getTime(), 654321);
    ok(data.regex instanceof RegExp);
    strictEqual(data.regex.source, 'from-worker');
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

for (const useOptions of [false, true]) {
    Deno.test({ name: `Worker: transferred MessagePort relays messages (${useOptions ? 'options' : 'array'})`, timeout: 10000 }, async () => {
        const channels: MessageChannel[] = [];
        try {
            await withWorkerFile(`
            self.onmessage = (event) => {
                const port = event.data.port;
                port.onmessage = (message) => {
                    port.postMessage({ echo: message.data });
                };
            };
            `, async (worker) => {
                const currentChannel = new MessageChannel();
                channels.push(currentChannel);
                if (useOptions) worker.postMessage({ port: currentChannel.port1 }, { transfer: [currentChannel.port1] });
                else worker.postMessage({ port: currentChannel.port1 }, [currentChannel.port1]);
                const reply = nextPortMessage<{ echo: string }>(currentChannel.port2);
                const message = useOptions ? 'ping-options' : 'ping';
                currentChannel.port2.postMessage(message);
                strictEqual((await reply).echo, message);
            });
        } finally {
            closeMessageChannels(channels);
        }
    });
}

Deno.test({ name: 'Worker: postMessage exposes transfer-only MessagePort in event.ports', timeout: 10000 }, async () => {
    const channels: MessageChannel[] = [];
    try {
        await withWorkerFile(`
        self.onmessage = (event) => {
            const port = event.ports[0];
            port.onmessage = (message) => {
                port.postMessage({ echo: message.data });
            };
            self.postMessage({
                tag: event.data.tag,
                portCount: event.ports.length,
                hasPayloadPort: 'port' in event.data,
            });
        };
        `, async (worker) => {
            const currentChannel = new MessageChannel();
            channels.push(currentChannel);
            const ready = nextWorkerMessage<{ tag: string; portCount: number; hasPayloadPort: boolean }>(worker);
            worker.postMessage({ tag: 'transfer-only' }, [currentChannel.port1]);
            await assertNoMessage(currentChannel.port2, () => currentChannel.port1.postMessage('after-transfer'),
                'a transferred source port must not deliver later messages');
            const status = await ready;
            strictEqual(status.tag, 'transfer-only');
            strictEqual(status.portCount, 1);
            strictEqual(status.hasPayloadPort, false);
            throws(() => worker.postMessage({ tag: 'second' }, [currentChannel.port1]),
                'already transferred source port must not be transferable again');

            const reply = nextPortMessage<{ echo: string }>(currentChannel.port2);
            currentChannel.port2.postMessage('ping-transfer-only');
            strictEqual((await reply).echo, 'ping-transfer-only');
        });
    } finally {
        closeMessageChannels(channels);
    }
});

Deno.test({ name: 'Worker: postMessage exposes multiple transferred ports in order', timeout: 10000 }, async () => {
    const channels: MessageChannel[] = [];
    try {
        await withWorkerFile(`
        self.onmessage = (event) => {
            const first = event.ports[0];
            const second = event.ports[1];
            first.onmessage = (message) => {
                first.postMessage({ from: 'first', value: message.data });
            };
            second.onmessage = (message) => {
                second.postMessage({ from: 'second', value: message.data });
            };
            self.postMessage({
                length: event.ports.length,
                firstMatches: event.data.first === first,
                secondMatches: event.data.second === second,
            });
        };
        `, async (worker) => {
            const firstChannel = new MessageChannel();
            channels.push(firstChannel);
            const secondChannel = new MessageChannel();
            channels.push(secondChannel);
            const ready = nextWorkerMessage<{ length: number; firstMatches: boolean; secondMatches: boolean }>(worker);
            worker.postMessage(
                { first: firstChannel.port1, second: secondChannel.port1 },
                [firstChannel.port1, secondChannel.port1],
            );
            const status = await ready;
            strictEqual(status.length, 2);
            ok(status.firstMatches);
            ok(status.secondMatches);

            const firstReply = nextPortMessage<{ from: string }>(firstChannel.port2);
            const secondReply = nextPortMessage<{ from: string }>(secondChannel.port2);
            firstChannel.port2.postMessage('one');
            secondChannel.port2.postMessage('two');
            strictEqual((await firstReply).from, 'first');
            strictEqual((await secondReply).from, 'second');
        });
    } finally {
        closeMessageChannels(channels);
    }
});

Deno.test({ name: 'Worker: transferred ports retain a listener-free worker until all peers close', timeout: 10000 }, async () => {
    const file = writeWorker(`
        const pipe = import.meta.use('worker').pipe;
        const nativeUnref = pipe.unref;
        pipe.unref = () => {
            self.postMessage('released');
            nativeUnref.call(pipe);
        };
        self.addEventListener('message', (event) => {
            const [first, second] = event.ports;
            if (event.data.first !== first || event.data.second !== second) {
                throw new Error('Transferred port identity was lost');
            }
            second.onmessage = (message) => {
                if (!(message instanceof MessageEvent) || !(message instanceof Event)) {
                    throw new Error('Transferred port dispatched an invalid event');
                }
                second.postMessage('second:' + message.data);
            };
            self.postMessage('ready');
        }, { once: true });
    `);
    const worker = new Worker(file);
    const first = new MessageChannel();
    const second = new MessageChannel();
    try {
        const ready = nextWorkerMessage<string>(worker);
        worker.postMessage({ first: first.port1, second: second.port1 }, { transfer: [first.port1, second.port1] });
        strictEqual(await ready, 'ready');

        const released = new Promise<string>((resolve) => {
            worker.onmessage = (event) => resolve(event.data);
        });
        const reply = nextPortMessage<string>(second.port2);
        first.port2.close();
        second.port2.postMessage('remaining');
        strictEqual(await reply, 'second:remaining');
        second.port2.close();
        strictEqual(await released, 'released');
    } finally {
        worker.terminate();
        first.port2.close();
        second.port2.close();
        unlinkSync(file);
    }
});

for (const transferOnly of [false, true]) {
    const name = transferOnly
        ? 'exposes transfer-only MessagePort in event.ports'
        : 'transfers MessagePort to main';
    Deno.test({ name: `Worker: self.postMessage ${name}`, timeout: 10000 }, async () => {
        const transferred: MessagePort[] = [];
        try {
            await withWorkerFile(`
            const channel = new MessageChannel();
            let repeatError;
            channel.port1.onmessage = (event) => {
                channel.port1.postMessage({ echo: event.data, repeatError });
            };
            self.postMessage(${transferOnly ? "{ tag: 'transfer-only' }" : '{ port: channel.port2 }'}, [channel.port2]);
            try {
                self.postMessage({ tag: 'second' }, [channel.port2]);
            } catch (error) {
                repeatError = error.name;
            }
            `, async (worker) => {
                const message = await new Promise<MessageEvent>((resolve, reject) => {
                    worker.onmessage = (event) => resolve(event);
                    worker.onerror = reject;
                });
                ok(message.ports[0] instanceof MessagePort);
                if (transferOnly) {
                    strictEqual(message.data.tag, 'transfer-only');
                    strictEqual('port' in message.data, false);
                    strictEqual(message.ports.length, 1);
                } else {
                    ok(message.data.port instanceof MessagePort);
                    strictEqual(message.data.port, message.ports[0]);
                }
                const transferredPort = message.ports[0];
                transferred.push(transferredPort);

                const reply = nextPortMessage<{ echo: string; repeatError: string }>(transferredPort);
                transferredPort.postMessage('from-main');
                const result = await reply;
                strictEqual(result.echo, 'from-main');
                strictEqual(result.repeatError, 'DataCloneError');
            });
        } finally {
            for (const port of transferred) port.close();
        }
    });
}

Deno.test({ name: 'Worker: self.postMessage exposes multiple transferred ports in order', timeout: 10000 }, async () => {
    const transferred: MessagePort[] = [];
    try {
        await withWorkerFile(`
        const first = new MessageChannel();
        const second = new MessageChannel();
        first.port1.onmessage = (event) => {
            first.port1.postMessage({ from: 'first', value: event.data });
        };
        second.port1.onmessage = (event) => {
            second.port1.postMessage({ from: 'second', value: event.data });
        };
        self.postMessage({ first: first.port2, second: second.port2 }, [first.port2, second.port2]);
        `, async (worker) => {
            await new Promise<void>((resolve, reject) => {
                worker.onmessage = (event) => {
                    ok(event.data.first instanceof MessagePort);
                    ok(event.data.second instanceof MessagePort);
                    strictEqual(event.ports.length, 2);
                    strictEqual(event.data.first, event.ports[0]);
                    strictEqual(event.data.second, event.ports[1]);
                    transferred.push(event.ports[0], event.ports[1]);
                    resolve();
                };
                worker.onerror = reject;
            });
            const firstReply = nextPortMessage<{ from: string }>(transferred[0]);
            const secondReply = nextPortMessage<{ from: string }>(transferred[1]);
            transferred[0].postMessage('one');
            transferred[1].postMessage('two');
            strictEqual((await firstReply).from, 'first');
            strictEqual((await secondReply).from, 'second');
        });
    } finally {
        for (const port of transferred) port.close();
    }
});

Deno.test({ name: 'Worker: transferred MessagePort relays ArrayBuffer transfers', timeout: 10000 }, async () => {
    const channels: MessageChannel[] = [];
    try {
        await withWorkerFile(`
        self.onmessage = (event) => {
            const port = event.data.port;
            port.onmessage = (message) => {
                const view = message.data.view;
                port.postMessage({
                    isUint8Array: view instanceof Uint8Array,
                    byteOffset: view.byteOffset,
                    length: view.length,
                    second: view[1],
                    bufferLength: view.buffer.byteLength,
                });
            };
        };
        `, async (worker) => {
            const currentChannel = new MessageChannel();
            channels.push(currentChannel);
            worker.postMessage({ port: currentChannel.port1 }, [currentChannel.port1]);
            const buffer = new ArrayBuffer(8);
            const view = new Uint8Array(buffer, 2, 3);
            view.set([41, 42, 43]);
            const reply = nextPortMessage<{
                isUint8Array: boolean; byteOffset: number; length: number;
                second: number; bufferLength: number;
            }>(currentChannel.port2);
            currentChannel.port2.postMessage({ view }, [buffer]);
            const data = await reply;
            ok(data.isUint8Array);
            strictEqual(data.byteOffset, 2);
            strictEqual(data.length, 3);
            strictEqual(data.second, 42);
            strictEqual(data.bufferLength, 8);
            strictEqual(buffer.byteLength, 0);
        });
    } finally {
        closeMessageChannels(channels);
    }
});

for (const duplicate of [false, true]) {
    const name = duplicate
        ? 'Worker: duplicate MessagePort transfer throws before closing'
        : 'Worker: MessagePort without transfer list is rejected before closing';
    Deno.test({ name, timeout: 10000 }, async () => {
        const channels: MessageChannel[] = [];
        try {
            await withWorkerFile(`self.onmessage = () => {};`, async (worker) => {
                const currentChannel = new MessageChannel();
                channels.push(currentChannel);
                if (duplicate) {
                    throws(() => worker.postMessage(
                        { port: currentChannel.port1 },
                        [currentChannel.port1, currentChannel.port1],
                    ),
                        'duplicate transferred MessagePort must throw');
                } else {
                    throws(() => worker.postMessage({ port: currentChannel.port1 }),
                        'MessagePort must be listed in the transfer list');
                }

                const got = nextPortMessage<string>(currentChannel.port2);
                currentChannel.port1.postMessage('still-open');
                strictEqual(await got, 'still-open');
            });
        } finally {
            closeMessageChannels(channels);
        }
    });
}

Deno.test({ name: 'Worker: duplicate ArrayBuffer transfer throws before detach', timeout: 10000 }, () => withWorkerFile(`self.onmessage = () => {};`, (worker) => {
    const buffer = new ArrayBuffer(4);
    throws(() => worker.postMessage({ buffer }, [buffer, buffer]), 'duplicate transferred ArrayBuffer must throw');
    strictEqual(buffer.byteLength, 4);
}));

Deno.test({ name: 'Worker: Deno.exit is not catchable inside worker', timeout: 10000 }, () => withWorkerFile(`
        try {
            Deno.exit(0);
        } catch (e) {
            self.postMessage({ caught: String(e && e.message || e) });
        }
        self.postMessage({ afterExit: true });
    `, async (worker) => {
    const message = await Promise.race([
        nextWorkerMessage<unknown>(worker),
        new Promise((resolve) => setTimeout(() => resolve(undefined), 150)),
    ]);
    strictEqual(message, undefined);
}));

Deno.test({ name: 'Worker upstream: top-level await runs before message handlers', timeout: 10000 }, () => withWorkerFile(`
        let ready = false;
        await Promise.resolve().then(() => {
            ready = true;
        });
        self.postMessage('ready');
        self.onmessage = (event) => {
            self.postMessage({ ready, data: event.data });
        };
    `, async (worker) => {
    const messages: any[] = await new Promise((resolve, reject) => {
        const out: any[] = [];
        worker.onmessage = (event) => {
            out.push(event.data);
            if (event.data === 'ready') worker.postMessage('trigger');
            if (out.length === 2) resolve(out);
        };
        worker.onerror = reject;
    });
    strictEqual(messages[0], 'ready');
    strictEqual(messages[1].ready, true);
    strictEqual(messages[1].data, 'trigger');
}, { type: 'module' }));

Deno.test({ name: 'Worker upstream: message and error listeners all receive events', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            if (event.data === 'boom') {
                throw new Error('worker listener boom');
            }
            self.postMessage('pong');
        };
    `, async (worker) => {
    const messageCalls: string[] = [];
    const messageDone = new Promise<void>((resolve, reject) => {
        worker.onmessage = () => messageCalls.push('onmessage');
        worker.addEventListener('message', () => messageCalls.push('listener-a'));
        worker.addEventListener('message', () => {
            messageCalls.push('listener-b');
            resolve();
        });
        worker.onerror = reject;
        worker.postMessage('ping');
    });
    await messageDone;
    strictEqual(JSON.stringify(messageCalls), JSON.stringify(['onmessage', 'listener-a', 'listener-b']));

    const errorCalls: string[] = [];
    const errorDone = new Promise<void>((resolve) => {
        worker.onerror = (event) => {
            event.preventDefault();
            errorCalls.push('onerror');
        };
        worker.addEventListener('error', () => errorCalls.push('error-listener-a'));
        worker.addEventListener('error', () => {
            errorCalls.push('error-listener-b');
            resolve();
        });
        worker.postMessage('boom');
    });
    await errorDone;
    strictEqual(JSON.stringify(errorCalls), JSON.stringify(['onerror', 'error-listener-a', 'error-listener-b']));
}, { type: 'module' }));

Deno.test({ name: 'Worker: queued messages survive GC before message listener registration', timeout: 10000 }, () => withWorkerFile(`
        const value = { marker: 'queued-before-listener' };
        value.self = value;
        self.onmessage = (event) => {
            event.ports[0].postMessage('queued');
            event.ports[0].close();
        };
        self.postMessage(value);
    `, async (worker) => {
    await waitForQueuedMessages(worker);
    const allocations: Uint8Array[] = [];
    for (let i = 0; i < 256; i++) {
        allocations.push(new Uint8Array(256 * 1024));
    }
    const reply = await nextWorkerMessage<{ marker: string; self: unknown }>(worker);
    strictEqual(reply.marker, 'queued-before-listener');
    strictEqual(reply.self, reply);
}, { type: 'module' }));

Deno.test({ name: 'Worker: late message listeners do not replay queued messages after natural exit', timeout: 10000 }, async () => {
    const file = writeWorker(`
        self.addEventListener('message', ({ ports }) => {
            for (let index = 0; index < 3; index++) self.postMessage(index);
            ports[0].postMessage('queued');
            ports[0].close();
        }, { once: true });
    `);
    try {
        for (const registration of ['onmessage', 'addEventListener'] as const) {
            const worker = new Worker(file, { type: 'module' });
            try {
                await waitForQueuedMessages(worker);
                await waitForWorkerExit(worker);
                const messages: number[] = [];
                const listener = (event: MessageEvent) => { messages.push(event.data); };
                if (registration === 'onmessage') worker.onmessage = listener;
                else worker.addEventListener('message', listener);
                await new Promise((resolve) => setTimeout(resolve, 0));
                strictEqual(JSON.stringify(messages), '[]', registration);
            } finally {
                worker.terminate();
            }
        }
    } finally {
        unlinkSync(file);
    }
});

Deno.test({ name: 'Worker: terminate discards queued messages before and during flush', timeout: 10000 }, async () => {
    const file = writeWorker(`
        self.onmessage = (event) => {
            event.ports[0].postMessage('queued');
            event.ports[0].close();
        };
        for (let i = 0; i < 3; i++) self.postMessage(i);
    `);
    try {
        for (const registration of ['onmessage', 'addEventListener'] as const) {
            for (const duringFlush of [false, true]) {
                const worker = new Worker(file, { type: 'module' });
                try {
                    await waitForQueuedMessages(worker);
                    const messages: number[] = [];
                    const listener = (event: MessageEvent) => {
                        messages.push(event.data);
                        worker.terminate();
                    };
                    if (!duringFlush) worker.terminate();
                    if (registration === 'onmessage') worker.onmessage = listener;
                    else worker.addEventListener('message', listener);
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    const expected = duringFlush ? '[0]' : '[]';
                    strictEqual(JSON.stringify(messages), expected, `${registration}, duringFlush=${duringFlush}`);

                    if (registration === 'onmessage') worker.onmessage = null;
                    else worker.removeEventListener('message', listener);
                    worker.addEventListener('message', (event) => { messages.push(event.data); });
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    strictEqual(JSON.stringify(messages), expected, 'terminated queue must not replay');
                } finally {
                    worker.terminate();
                }
            }
        }
    } finally {
        unlinkSync(file);
    }
});
