import { strictEqual } from 'node:assert';
import { clearTimeout, setTimeout } from 'node:timers';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { scriptIn } from '../_helpers/child-script.ts';
import { withTempDir } from '../_helpers/temp.ts';

function workerProcess(name: string, source: string, expectedCode = 0, expectedOutput = 'REACHED END') {
    Deno.test({ name: 'worker_threads: ' + name, timeout: 20000 }, () => withTempDir('worker-exit', async dir => {
        const file = scriptIn(dir, 'main.mjs', `
            import { deepStrictEqual, strictEqual } from 'node:assert';
            import { once } from 'node:events';
            import { MessageChannel, Worker } from 'node:worker_threads';

            async function receive(worker) {
                const { promise, resolve, reject } = Promise.withResolvers();
                const exited = code => reject(new Error('worker exited before replying: ' + code));
                const deadline = setTimeout(() => reject(new Error('worker never replied')), 8000);
                worker.once('exit', exited);
                worker.once('message', resolve);
                worker.once('error', reject);
                try {
                    return await promise;
                } finally {
                    clearTimeout(deadline);
                    worker.off('exit', exited);
                    worker.off('message', resolve);
                    worker.off('error', reject);
                }
            }

            ${source}
            console.log('REACHED END');
        `);
        const child = new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
            args: ['run', '--no-lock', file],
            stdout: 'piped', stderr: 'piped', env: { CTS_SILENT: 'true' },
        }).spawn();
        let timedOut = false;
        const deadline = setTimeout(() => {
            timedOut = true;
            try { child.kill('SIGKILL'); } catch {}
        }, 12000);
        try {
            const result = await child.output();
            const stdout = decodeUtf8(result.stdout).replaceAll('\r', '').trim();
            const diagnostic = 'stdout: ' + stdout + '\nstderr: ' + decodeUtf8(result.stderr);
            strictEqual(timedOut, false, 'worker process did not exit: ' + diagnostic);
            strictEqual(result.code, expectedCode, diagnostic);
            strictEqual(stdout, expectedOutput, diagnostic);
        } finally {
            clearTimeout(deadline);
            await child[Symbol.asyncDispose]();
        }
    }));
}

const PARKED_WORKER = `
    const worker = new Worker(\`
        const state = new Int32Array(new SharedArrayBuffer(4));
        require('node:worker_threads').parentPort.postMessage('parked');
        Atomics.wait(state, 0, 0);
        throw new Error('parked worker resumed');
    \`, { eval: true });
`;

workerProcess('terminate() on a parked worker keeps the parent loop responsive and emits exit once', `
    ${PARKED_WORKER}
    strictEqual(await receive(worker), 'parked');
    const exits = [];
    worker.on('exit', code => exits.push(code));
    const termination = worker.terminate();
    await new Promise(resolve => setImmediate(resolve));
    strictEqual(await termination, 1);
    strictEqual(await worker.terminate(), undefined);
    await new Promise(resolve => setImmediate(resolve));
    deepStrictEqual(exits, [1]);
`);

workerProcess('a responsive worker still terminates and round-trips first', `
    const worker = new Worker(\`
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', value => parentPort.postMessage('echo:' + value));
    \`, { eval: true });
    const reply = receive(worker);
    worker.postMessage('ping');
    strictEqual(await reply, 'echo:ping');
    strictEqual(await worker.terminate(), 1);
`);

workerProcess('process exits after terminate() and preserves process.exitCode', `
    ${PARKED_WORKER}
    strictEqual(await receive(worker), 'parked');
    process.exitCode = 7;
    strictEqual(await worker.terminate(), 1);
`, 7);

for (const code of [0, 7]) {
    workerProcess('unref on a parked worker allows process exit with code ' + code, `
        ${PARKED_WORKER}
        worker.unref();
        strictEqual(await receive(worker), 'parked');
        ${code ? 'process.exitCode = 7;' : ''}
    `, code);
}

workerProcess('unref lets the process exit when workerData transfers a MessagePort', `
    const channel = new MessageChannel();
    const worker = new Worker(\`
        const { parentPort, workerData } = require('node:worker_threads');
        workerData.port.on('message', () => {});
        parentPort.postMessage('port-ready');
    \`, { eval: true, workerData: { port: channel.port2 }, transferList: [channel.port2] });
    worker.unref();
    strictEqual(await receive(worker), 'port-ready');
`);

workerProcess('unref on a received MessagePort releases its worker pipe', `
    const worker = new Worker(\`
        const { parentPort, MessageChannel } = require('node:worker_threads');
        const channel = new MessageChannel();
        channel.port2.on('message', () => {});
        parentPort.postMessage(channel.port1, [channel.port1]);
        setInterval(() => {}, 1000);
    \`, { eval: true });
    worker.unref();
    const port = await receive(worker);
    port.on('message', () => {});
    port.unref();
`);

workerProcess('a responsive worker still gets full teardown, not a forced exit', `
    const worker = new Worker("require('node:worker_threads').parentPort.postMessage('hi')", { eval: true });
    worker.unref();
    worker.ref();
    const messages = [];
    worker.on('message', message => messages.push(message));
    strictEqual((await once(worker, 'exit'))[0], 0);
    deepStrictEqual(messages, ['hi']);
    process.once('exit', code => console.log('natural exit ' + code));
`, 0, 'REACHED END\nnatural exit 0');
