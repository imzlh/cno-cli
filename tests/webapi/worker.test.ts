import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ADD_WASM } from '../_helpers/wasm.ts';
import { withTempDir } from '../_helpers/temp';
import { withTimeout } from '../_helpers/timeout.ts';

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

async function repliesFrom(worker: Worker, count: number, start?: () => void, port?: MessagePort): Promise<MessageEvent[]> {
    const { promise, resolve, reject } = Promise.withResolvers<MessageEvent[]>();
    const replies: MessageEvent[] = [];
    const receiver = port ?? worker;
    const fail = (event: Event) => reject(event instanceof ErrorEvent
        ? event.error ?? new Error(event.message) : new Error('Worker message could not be decoded'));
    worker.addEventListener('error', fail);
    worker.addEventListener('messageerror', fail);
    port?.addEventListener('messageerror', fail);
    receiver.onmessage = event => {
        if (replies.push(event) === count) resolve(replies);
    };
    try {
        start?.();
        return await withTimeout(promise, 5000, 'Worker exchange');
    } finally {
        receiver.onmessage = null;
        worker.removeEventListener('error', fail);
        worker.removeEventListener('messageerror', fail);
        port?.removeEventListener('messageerror', fail);
    }
}

async function nextMessage<T = unknown>(worker: Worker, start?: () => void, port?: MessagePort): Promise<T> {
    const [reply] = await repliesFrom(worker, 1, start, port);
    return reply.data;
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
            const { stdout } = await runWorkerProcess(testCase.name, source, {
                timeout: 3000, env: { UV_THREADPOOL_SIZE: '1' },
            });
            strictEqual(stdout, 'fifo-open-terminated');
        }
    });
});

async function waitForQueuedMessages(worker: Worker): Promise<void> {
    const { port1, port2 } = new MessageChannel();
    try {
        // The reply follows the payloads on the same native pipe, so the parent
        // has queued them without ever installing a Worker message listener.
        strictEqual(await nextMessage(worker, () => worker.postMessage(undefined, [port1]), port2), 'queued');
    } finally {
        port1.close();
        port2.close();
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

function runWorkerProcess(
    label: string,
    source: string,
    { timeout = 10000, startupTimeout, env }: {
        timeout?: number;
        startupTimeout?: number;
        env?: Record<string, string>;
    } = {},
) {
    return withTempDir('web-worker-exit', async dir => {
        const file = join(dir, 'main.ts');
        Deno.writeTextFileSync(file, source);
        const child = new Deno.Command(Deno.execPath(), {
            args: ['run', '--no-lock', file],
            stdout: 'piped', stderr: 'piped',
            env: { CTS_SILENT: 'true', ...env },
        }).spawn();
        const milestones = startupTimeout ? ['terminate-start', 'terminated'] : [];
        let phase = 0;
        let timedOut = false;
        const expire = () => {
            timedOut = true;
            try { child.kill('SIGKILL'); } catch {}
        };
        let timer = setTimeout(expire, startupTimeout ?? timeout);
        const readOutput = async () => {
            if (!milestones.length) return child.stdout.text();
            let output = '';
            for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
                output += chunk;
                while (phase < milestones.length && output.includes(milestones[phase])) {
                    phase++;
                    clearTimeout(timer);
                    timer = setTimeout(expire, timeout);
                }
            }
            return output;
        };
        try {
            const [{ code }, stdout, stderr] = await Promise.all([child.status, readOutput(), child.stderr.text()]);
            strictEqual(timedOut, false, label + ' timed out waiting for ' + (milestones[phase] ?? 'exit') + ': ' + stderr);
            strictEqual(code, 0, label + ': ' + stderr);
            return { stdout: stdout.trim(), stderr };
        } finally {
            clearTimeout(timer);
            await child[Symbol.asyncDispose]();
        }
    });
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
        const reply = await nextMessage<{
            data: string; memoryKeys: string[]; userAgent: string; hardwareConcurrency: string;
        }>(
            worker, () => worker.postMessage('Hello World'),
        );
        strictEqual(reply.data, 'Hello World');
        deepStrictEqual(reply.memoryKeys.sort(), ['external', 'heapTotal', 'heapUsed', 'rss']);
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
        const reply = nextMessage(worker);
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
        strictEqual(await nextMessage(worker), 'worker ready');
        const messages = await repliesFrom(worker, 2, () => worker.postMessage({ moduleCode }));
        deepStrictEqual(messages.map(event => event.data), [
            'before import',
            {
                value: 'blob-module', hashLength: 20,
                randomLength: 8, sameRandomView: true, randomGuards: [0xa5, 0xa5],
            },
        ]);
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
    const load = (url: string) => nextMessage(worker, () => worker.postMessage(url));
    try {
        deepStrictEqual(await nextMessage(worker), [true, null, null]);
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

Deno.test({ name: 'Worker: transfer lists and options move offset views in both directions', timeout: 10000 }, () => withWorkerFile(`
    self.onmessage = ({ data: { view, options } }) => {
        if (!(view instanceof Uint8Array) || view.byteOffset !== 2 || view.buffer.byteLength !== 8) {
            throw new Error('Worker received an invalid view');
        }
        const buffer = view.buffer;
        if (options) self.postMessage(view, { transfer: [buffer] });
        else self.postMessage(view, [buffer]);
        self.postMessage(buffer.byteLength);
    };
`, async worker => {
    for (const options of [false, true]) {
        const buffer = new ArrayBuffer(8);
        const view = new Uint8Array(buffer, 2, 3);
        const values = options ? [51, 52, 53] : [10, 11, 12];
        view.set(values);
        const messages = repliesFrom(worker, 2, () => {
            if (options) worker.postMessage({ view, options }, { transfer: [buffer] });
            else worker.postMessage({ view, options }, [buffer]);
            strictEqual(buffer.byteLength, 0);
        });
        const [{ data: returned }, { data: remaining }] = await messages;
        strictEqual(remaining, 0);
        ok(returned instanceof Uint8Array);
        strictEqual(returned.byteOffset, 2);
        strictEqual(returned.buffer.byteLength, 8);
        deepStrictEqual([...returned], values);
    }
}));

Deno.test({ name: 'Worker: transfers detach unreferenced buffers without adding them to the payload', timeout: 10000 }, () => withWorkerFile(`
    self.onmessage = ({ data }) => {
        if ('buffer' in data) throw new Error('Unexpected payload buffer');
        const buffer = new ArrayBuffer(4);
        self.postMessage(data, [buffer]);
        self.postMessage(buffer.byteLength);
    };
`, async worker => {
    const buffer = new ArrayBuffer(4);
    const replies = repliesFrom(worker, 2, () => {
        worker.postMessage({ tag: 'buffer-only' }, [buffer]);
        strictEqual(buffer.byteLength, 0);
    });
    deepStrictEqual((await replies).map(event => event.data), [{ tag: 'buffer-only' }, 0]);
}));

Deno.test({ name: 'Worker: cloned views share their backing buffer but not the original', timeout: 10000 }, () => withWorkerFile(`
    self.onmessage = ({ data: { first, second } }) => {
        if (first.buffer !== second.buffer) throw new Error('Worker received separate buffers');
        first[2] = 9;
        self.postMessage({ first, second });
    };
`, async worker => {
    const buffer = new ArrayBuffer(8);
    const first = new Uint8Array(buffer, 0, 4);
    const second = new Uint8Array(buffer, 2, 4);
    first.set([1, 2, 3, 4]);
    second.set([5, 6], 2);
    const copy = await nextMessage<{ first: Uint8Array; second: Uint8Array }>(worker,
        () => worker.postMessage({ first, second }));
    ok(copy.first instanceof Uint8Array && copy.second instanceof Uint8Array);
    strictEqual(copy.first.buffer, copy.second.buffer);
    strictEqual(copy.first.byteOffset, 0);
    strictEqual(copy.second.byteOffset, 2);
    deepStrictEqual([...copy.first], [1, 2, 9, 4]);
    deepStrictEqual([...copy.second], [9, 4, 5, 6]);
    strictEqual(buffer.byteLength, 8);
    strictEqual(second[0], 3);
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
    const reply = await nextMessage(worker, () => {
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
    const reply = await nextMessage<{ value: string }>(worker, () => worker.postMessage('queued'));
    strictEqual(reply.value, 'queued');
}));

Deno.test({ name: 'Worker: message listener cleanup releases its control pipe', timeout: 50000 }, async () => {
    const workerProgram = (workerSource: string, receiveMessage: boolean) => `
        const source = ${JSON.stringify(workerSource)};
        const worker = new Worker('data:application/typescript;base64,' + btoa(source), { type: 'module' });
        worker.onerror = event => { console.error(event.message); Deno.exit(1); };
        ${receiveMessage ? `
            worker.onmessage = ({ ports, data }) => {
                if (ports.length) ports[0].postMessage('register');
                else console.log(String(data));
            };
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
                const { port1, port2 } = new MessageChannel();
                self.postMessage('barrier', [port2]);
                await new Promise(resolve => port1.onmessage = resolve);
                let calls = 0;
                const listener = () => {
                    calls++;
                    self.removeEventListener('message', listener, true);
                    self.postMessage(calls);
                    port1.close();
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
        const { stdout } = await runWorkerProcess(testCase.name, testCase.source);
        strictEqual(stdout, testCase.output, testCase.name);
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
            strictEqual(await nextMessage(worker), 'ready');
            deepStrictEqual(await nextMessage(worker, () => worker.postMessage('close')), {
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
            const messages = await nextMessage(worker);
            deepStrictEqual(messages, closeBeforeFlush ? [] : ['first']);
            await waitForWorkerExit(worker);
        }, { type: 'module' });
    }
});

Deno.test({ name: 'Worker: recoverable messageerror preserves pipe leases and local channels', timeout: 10000 }, async () => {
    const channelName = `cno-worker-messageerror-${Deno.pid}-${Date.now()}`;
    await withWorkerFile(`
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
    `, async worker => {
        const channel = new BroadcastChannel(channelName);
        const { port1, port2 } = new MessageChannel();
        try {
            deepStrictEqual(await nextMessage(worker, () => worker.postMessage('init', [port1])), { type: 'port-ready' });
            const replies = await repliesFrom(worker, 2, () => worker.postMessage('bad-frame'));
            deepStrictEqual(replies.map(reply => reply.data), [
                { type: 'messageerror' }, { type: 'worker-message', data: 'after-messageerror' },
            ]);
            deepStrictEqual(await nextMessage(worker, () => worker.postMessage('still-listening')),
                { type: 'worker-message', data: 'still-listening' });
            deepStrictEqual(await nextMessage(worker, () => channel.postMessage('still-subscribed')),
                { type: 'broadcast', data: 'still-subscribed' });
            strictEqual(await nextMessage(worker, () => port2.postMessage('ping'), port2), 'port:ping');
            deepStrictEqual(await nextMessage(worker, () => worker.postMessage('release-channels')),
                { type: 'channels-released' });
            deepStrictEqual(await nextMessage(worker, () => worker.postMessage('still-referenced')),
                { type: 'worker-message', data: 'still-referenced' });
        } finally {
            channel.close();
            port1.close();
            port2.close();
        }
    }, { type: 'module' });
});

Deno.test({ name: 'Worker: listener-free message gaps are not replayed after re-registration', timeout: 10000 }, () => withWorkerFile(`
    const begin = ({ ports: [control] }) => {
        self.removeEventListener('message', begin);
        control.onmessage = () => {
            self.addEventListener('message', event => self.postMessage(event.data), { once: true });
            self.postMessage('listening');
        };
        self.postMessage('ready');
    };
    self.addEventListener('message', begin);
`, async worker => {
    const { port1, port2 } = new MessageChannel();
    try {
        strictEqual(await nextMessage(worker, () => worker.postMessage(null, [port1])), 'ready');
        worker.addEventListener('message', event => {
            if (event.data === 'listening') worker.postMessage('live');
        });
        const replies = repliesFrom(worker, 2, () => {
            worker.postMessage('dropped');
            port2.postMessage('listen');
        });
        deepStrictEqual((await replies).map(event => event.data), ['listening', 'live']);
    } finally {
        port1.close();
        port2.close();
    }
}));

Deno.test({ name: 'Worker: postMessage undefined round-trips without messageerror', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            self.postMessage({
                isUndefined: typeof event.data === 'undefined',
                hasDataProperty: 'data' in event,
            });
            self.postMessage(undefined);
        };
    `, async (worker) => {
    const replies = await repliesFrom(worker, 2, () => worker.postMessage(undefined));
    deepStrictEqual(replies.map(event => event.data), [{ isUndefined: true, hasDataProperty: true }, undefined]);
}, { type: 'module' }));

Deno.test({ name: 'Worker upstream: handler can run while module top-level await is pending', timeout: 10000 }, () => withWorkerFile(`
    self.onmessage = ({ data }) => {
        self.postMessage(data);
        self.close();
    };
    self.postMessage('ready');
    await new Promise(() => {});
`, async worker => {
    strictEqual(await nextMessage(worker), 'ready');
    strictEqual(await nextMessage(worker, () => worker.postMessage('trigger')), 'trigger');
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
                    console.log('entered');
                    while (true) {}
                });
                self.onmessage = () => self.postMessage('ready');`,
            expected: 'entered\nterminated',
        },
    ];

    for (const { name, workerSource, expected } of cases) {
        const source = `
            const workerSource = ${JSON.stringify(workerSource)};
            const worker = new Worker('data:application/typescript;base64,' + btoa(workerSource), { type: 'module' });
            const state = new Int32Array(new SharedArrayBuffer(12));
            worker.onerror = event => {
                console.error('worker error:', event.message);
                Deno.exit(1);
            };
            worker.onmessage = () => {
                setTimeout(() => {
                    console.log('terminate-start');
                    worker.terminate();
                    console.log('terminated' + (${name === 'Atomics.wait'}
                        ? ' ' + Atomics.load(state, 1) + ' ' + Atomics.load(state, 2)
                        : ''));
                }, 25);
            };
            worker.postMessage(${name === 'Atomics.wait'} ? state.buffer : 'start');
        `;
        const { stdout, stderr } = await runWorkerProcess(name, source, { startupTimeout: 15000, timeout: 3000 });
        strictEqual(stdout.replaceAll('\r', ''), 'terminate-start\n' + expected, name);
        ok(!stderr.includes('InternalError: interrupted'), name + ': ' + stderr);
    }

    const isolation = await runWorkerProcess('runtime targeting', `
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
        first.onerror = second.onerror = event => { console.error(event.message); Deno.exit(1); };
        first.onmessage = (event) => event.data === 'ready' ? checkReady() : undefined;
        second.onmessage = (event) => {
            if (event.data === 'ready') checkReady();
            else if (event.data === 'awake') secondAwoke = true;
        };
        first.postMessage(shared);
        second.postMessage(shared);
    `, { timeout: 3000 });
    strictEqual(isolation.stdout, 'isolated');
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
        const reply = await nextMessage<
            { type: 'nested'; data: { name: string; value: string } } | { type: 'error'; message: string }
        >(worker, () => worker.postMessage('hello nested'));
        ok(reply.type === 'nested');
        strictEqual(reply.data.name, 'nested-child');
        strictEqual(reply.data.value, 'hello nested');
    } finally {
        worker.terminate();
    }
}));

for (const [scenario, source, message] of [
    ['runtime errors', "setTimeout(() => { throw new Error('worker boom'); }, 0)", 'worker boom'],
    ['unhandled rejections', "setTimeout(() => Promise.reject(new Error('worker rejection')), 0)", 'worker rejection'],
    ['message handler errors', "self.onmessage = () => { throw new Error('handler boom'); }; self.postMessage('ready');", 'handler boom'],
]) {
    Deno.test({ name: 'Worker: ' + scenario + ' dispatch cancelable errors', timeout: 10000 }, () => withWorkerFile(source, async worker => {
        const failed = Promise.withResolvers<ErrorEvent>();
        worker.onmessage = ({ data }) => {
            if (scenario === 'message handler errors' && data === 'ready') worker.postMessage('go');
            else failed.reject(new Error('Unexpected worker message: ' + data));
        };
        worker.onerror = error => {
            error.preventDefault();
            failed.resolve(error);
        };
        const event = await withTimeout(failed.promise, 5000, scenario);
        strictEqual(event.message, message);
        ok(event.error instanceof Error);
        strictEqual(event.error.message, message);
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
        const { stdout, stderr } = await runWorkerProcess('worker rejection', `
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
        strictEqual(stdout, 'worker-error-handled');
        strictEqual(stderr.includes('[CORE] PROMISE_REJECTION'), false, stderr);
        strictEqual(stderr.includes('quiet worker rejection'), false, stderr);
    } finally {
        unlinkSync(workerFile);
    }
});

Deno.test({ name: 'Worker upstream: terminating pending TLA workers is stable', timeout: 15000 }, async () => {
    const source = `
        const { EventType } = import.meta.use('engine');
        const bus = import.meta.use('evbus');
        self.postMessage('started');
        let state;
        await new Promise(resolve => {
            self.onmessage = ({ data }) => {
                state = new Int32Array(data);
                bus.on(bus.RUNTIME_NAMESPACE, bus.RUNTIME_EVENT, ({ name }) => {
                    if (name === EventType.EXIT) Atomics.add(state, 0, 1);
                });
                self.onmessage = () => {
                    self.onmessage = null;
                    setTimeout(resolve, 2000);
                    self.postMessage('armed');
                };
                self.postMessage('pending');
            };
        });
        Atomics.add(state, 1, 1);
        self.postMessage('late');
    `;
    const url = 'data:application/typescript;base64,' + btoa(source);
    const workers: Worker[] = [];
    const count = 10;
    const state = new Int32Array(new SharedArrayBuffer(8));
    const phases = ['started', 'pending', 'armed'].map(name => ({
        name, remaining: count, ...Promise.withResolvers<void>(),
    }));
    const failed = Promise.withResolvers<never>();
    try {
        for (let index = 0; index < count; index++) {
            const worker = new Worker(url, { type: 'module' });
            workers.push(worker);
            let step = 0;
            worker.onerror = event => failed.reject(event.error ?? new Error(event.message));
            worker.onmessageerror = () => failed.reject(new Error('worker message decode failed'));
            worker.onmessage = ({ data }) => {
                const phase = phases[step++];
                if (!phase || data !== phase.name) return failed.reject(new Error('unexpected worker message: ' + data));
                if (data === 'armed') {
                    worker.terminate();
                    worker.terminate();
                }
                if (--phase.remaining === 0) phase.resolve();
            };
        }
        for (const phase of phases) {
            await withTimeout(Promise.race([phase.promise, failed.promise]), 5000, phase.name);
            if (phase.name !== 'armed') {
                for (const worker of workers) worker.postMessage(phase.name === 'started' ? state.buffer : 'arm');
            }
        }
        await Promise.race([tick(), failed.promise]);
        deepStrictEqual([...state], [count, 0]);
    } finally {
        for (const worker of workers) worker.terminate();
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
    const reply = await nextMessage<{ compiled: number; streamed: number }>(worker);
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
        const reply = await nextMessage<{ named: number; defaultExport: number }>(worker);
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
        `, (worker) => nextMessage<number>(worker));
    };

    strictEqual(await runWorker(2, 5), 7);
    strictEqual(await runWorker(11, 13), 24);

    const { instance } = await WebAssembly.instantiate(ADD_WASM);
    strictEqual((instance.exports as { add: (a: number, b: number) => number }).add(3, 4), 7);
});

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
    const data = await nextMessage<{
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

for (const mode of ['list', 'options', 'multiple', 'transfer only']) {
    Deno.test({ name: 'Worker: transferred ports relay messages in order (' + mode + ')', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = ({ data, ports }) => {
            for (const [index, port] of ports.entries()) {
                port.onmessage = event => port.postMessage({ index, echo: event.data });
            }
            self.postMessage({
                count: ports.length, tag: data.tag, fields: Object.keys(data),
                matches: ports.every((port, index) => data[index ? 'second' : 'first'] === port),
            });
        };
    `, async worker => {
        const channels = Array.from({ length: mode === 'multiple' ? 2 : 1 }, () => new MessageChannel());
        try {
            const transfer = channels.map(channel => channel.port1);
            const [first, second] = transfer;
            const payload = mode === 'transfer only' ? { tag: mode } : { tag: mode, first, second };
            const ready = nextMessage(worker, () => {
                if (mode === 'options') {
                    let reads = 0;
                    worker.postMessage(payload, { get transfer() { reads++; return transfer; } });
                    strictEqual(reads, 1);
                } else worker.postMessage(payload, transfer);
                throws(() => worker.postMessage(null, [first]), { name: 'DataCloneError' });
            });
            const relays = channels.map(({ port1, port2 }, index) => nextMessage(worker, () => {
                port1.postMessage('detached');
                port2.postMessage('ping-' + index);
            }, port2));
            const [status, replies] = await Promise.all([ready, Promise.all(relays)]);
            deepStrictEqual(status, {
                count: channels.length, tag: mode, fields: Object.keys(payload), matches: mode !== 'transfer only',
            });
            deepStrictEqual(replies, channels.map((_, index) => ({ index, echo: 'ping-' + index })));
        } finally {
            for (const { port1, port2 } of channels) {
                port1.close();
                port2.close();
            }
        }
    }));
}

Deno.test({ name: 'Worker: transferred ports retain a listener-free worker until all peers close', timeout: 10000 }, () => withWorkerFile(`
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
    `, async worker => {
    const first = new MessageChannel();
    const second = new MessageChannel();
    try {
        const ready = await nextMessage(worker, () => worker.postMessage(
            { first: first.port1, second: second.port1 }, { transfer: [first.port1, second.port1] },
        ));
        strictEqual(ready, 'ready');

        const order: string[] = [];
        const released = nextMessage<string>(worker).then(message => order.push(message));
        first.port2.close();
        const reply = nextMessage<string>(worker, () => second.port2.postMessage('remaining'), second.port2).then(message => {
            order.push(message);
            second.port2.close();
        });
        await Promise.all([reply, released]);
        deepStrictEqual(order, ['second:remaining', 'released']);
    } finally {
        first.port2.close();
        second.port2.close();
    }
}));

for (const mode of ['single', 'multiple', 'transfer only']) {
    Deno.test({ name: 'Worker: self.postMessage transfers ordered ports (' + mode + ')', timeout: 10000 }, () => withWorkerFile(`
        const mode = ${JSON.stringify(mode)};
        const channels = Array.from({ length: mode === 'multiple' ? 2 : 1 }, () => new MessageChannel());
        const transfer = channels.map(channel => channel.port2);
        const [first, second] = transfer;
        let repeatError;
        for (const [index, { port1 }] of channels.entries()) {
            port1.onmessage = event => port1.postMessage({ index, echo: event.data, repeatError });
        }
        self.postMessage(mode === 'transfer only' ? { tag: mode } : { first, second }, transfer);
        try { self.postMessage(null, [first]); }
        catch (error) { repeatError = error.name; }
    `, async worker => {
        const [{ data, ports }] = await repliesFrom(worker, 1);
        try {
            strictEqual(ports.length, mode === 'multiple' ? 2 : 1);
            if (mode === 'transfer only') deepStrictEqual(data, { tag: mode });
            else {
                strictEqual(data.first, ports[0]);
                strictEqual(data.second, ports[1]);
            }
            const replies = ports.map((port, index) => {
                ok(port instanceof MessagePort);
                return nextMessage(worker, () => port.postMessage('ping-' + index), port);
            });
            deepStrictEqual(await Promise.all(replies), ports.map((_, index) => ({
                index, echo: 'ping-' + index, repeatError: 'DataCloneError',
            })));
        } finally {
            for (const port of ports) port.close();
        }
    }));
}

Deno.test({ name: 'Worker: invalid transfer lists fail before detaching buffers or closing ports', timeout: 10000 }, () => withWorkerFile(`
    self.onmessage = () => {};
`, async worker => {
    const buffer = new ArrayBuffer(8);
    const { port1, port2 } = new MessageChannel();
    try {
        const invalid = { name: 'DataCloneError' };
        throws(() => worker.postMessage({ buffer }, [buffer, buffer]), invalid);
        throws(() => worker.postMessage({ port: port1 }), invalid);
        throws(() => worker.postMessage({ port: port1 }, [port1, port1]), invalid);
        throws(() => worker.postMessage({ buffer, port: port1 }, [buffer, port1, port1]), invalid);
        strictEqual(buffer.byteLength, 8);
        strictEqual(await nextMessage(worker, () => port1.postMessage('still-open'), port2), 'still-open');
    } finally {
        port1.close();
        port2.close();
    }
}));

Deno.test({ name: 'Worker: transferred MessagePort relays offset buffer views', timeout: 10000 }, () => withWorkerFile(`
    self.onmessage = ({ data: { port } }) => {
        port.onmessage = ({ data: view }) => {
            port.postMessage({
                typed: view instanceof Uint8Array, offset: view.byteOffset,
                bytes: [...view], length: view.buffer.byteLength,
            });
        };
    };
`, async worker => {
    const { port1, port2 } = new MessageChannel();
    try {
        worker.postMessage({ port: port1 }, [port1]);
        const buffer = new ArrayBuffer(8);
        const view = new Uint8Array(buffer, 2, 3);
        view.set([41, 42, 43]);
        const reply = await nextMessage(worker, () => {
            port2.postMessage(view, [buffer]);
            strictEqual(buffer.byteLength, 0);
        }, port2);
        deepStrictEqual(reply, { typed: true, offset: 2, bytes: [41, 42, 43], length: 8 });
    } finally {
        port1.close();
        port2.close();
    }
}));

Deno.test({ name: 'Worker: Deno.exit is not catchable inside worker', timeout: 10000 }, () => withWorkerFile(`
    self.postMessage('started');
    try { Deno.exit(0); }
    catch { self.postMessage('caught'); }
    self.postMessage('after exit');
`, async worker => {
    const messages: unknown[] = [];
    worker.onmessage = event => messages.push(event.data);
    worker.onerror = event => messages.push(event.message);
    worker.onmessageerror = event => messages.push(event);
    await waitForWorkerExit(worker);
    deepStrictEqual(messages, ['started']);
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
    strictEqual(await nextMessage(worker), 'ready');
    deepStrictEqual(await nextMessage(worker, () => worker.postMessage('trigger')), { ready: true, data: 'trigger' });
}, { type: 'module' }));

Deno.test({ name: 'Worker upstream: message and error listeners all receive events', timeout: 10000 }, () => withWorkerFile(`
        self.onmessage = (event) => {
            if (event.data === 'boom') {
                throw new Error('worker listener boom');
            }
            self.postMessage('pong');
        };
    `, async (worker) => {
    const calls: string[] = [];
    const message = Promise.withResolvers<void>();
    worker.onerror = message.reject;
    worker.addEventListener('message', () => calls.push('before'));
    worker.onmessage = () => calls.push('onmessage');
    worker.addEventListener('message', () => { calls.push('after'); message.resolve(); });
    worker.postMessage('ping');
    await withTimeout(message.promise, 5000, 'Worker message listeners');
    deepStrictEqual(calls, ['before', 'onmessage', 'after']);

    const failure = Promise.withResolvers<void>();
    worker.onerror = event => {
        event.preventDefault();
        calls.push('onerror');
    };
    worker.addEventListener('error', () => calls.push('error-listener-a'));
    worker.addEventListener('error', () => { calls.push('error-listener-b'); failure.resolve(); });
    worker.postMessage('boom');
    await withTimeout(failure.promise, 5000, 'Worker error listeners');
    deepStrictEqual(calls, ['before', 'onmessage', 'after', 'onerror', 'error-listener-a', 'error-listener-b']);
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
    import.meta.use('engine').gc.run();
    const reply = await nextMessage<{ marker: string; self: unknown }>(worker);
    strictEqual(reply.marker, 'queued-before-listener');
    strictEqual(reply.self, reply);
}, { type: 'module' }));

for (const stop of ['natural exit', 'terminate before flush', 'terminate during flush']) {
    Deno.test({ name: 'Worker: queued messages do not replay after ' + stop, timeout: 10000 }, async () => {
        for (const registration of ['onmessage', 'addEventListener']) {
            await withWorkerFile(`
                self.addEventListener('message', ({ ports }) => {
                    for (let index = 0; index < 3; index++) self.postMessage(index);
                    ports[0].postMessage('queued');
                    ports[0].close();
                }, { once: ${stop === 'natural exit'} });
            `, async worker => {
                await waitForQueuedMessages(worker);
                if (stop === 'natural exit') await waitForWorkerExit(worker);
                if (stop === 'terminate before flush') worker.terminate();
                const messages: number[] = [];
                const listener = (event: MessageEvent) => {
                    messages.push(event.data);
                    if (stop === 'terminate during flush') worker.terminate();
                };
                if (registration === 'onmessage') worker.onmessage = listener;
                else worker.addEventListener('message', listener);
                await tick();
                const expected = stop === 'terminate during flush' ? [0] : [];
                deepStrictEqual(messages, expected, registration);
                if (registration === 'onmessage') worker.onmessage = null;
                else worker.removeEventListener('message', listener);
                worker.addEventListener('message', event => messages.push(event.data));
                await tick();
                deepStrictEqual(messages, expected, 'terminated queue must not replay');
            }, { type: 'module' });
        }
    });
}
