import { rejects, strictEqual } from 'node:assert';
import { createServer } from 'node:http';
import { getCurlInitHook, setCurlInitHook } from '../../cno/src/utils/network-hooks.ts';
import { fetch as observedFetch } from '../../cno/src/webapi/fetch/perform.ts';
import { withServer } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const algorithm = import.meta.use('algorithm');

Deno.test({ name: 'fetch: abort interrupts a pending upload read and releases its reader', timeout: 5000 }, async () => {
    const controller = new AbortController();
    const reason = new Error('upload canceled');
    const reading = Promise.withResolvers<void>();
    let cancelReason: unknown;
    const body = new ReadableStream<Uint8Array>({
        pull() {
            reading.resolve();
            return new Promise<void>(() => {});
        },
        cancel(value) {
            cancelReason = value;
            return new Promise<void>(() => {});
        },
    });
    const init = { method: 'POST', body, duplex: 'half' as const, signal: controller.signal };
    const pending = fetch('http://127.0.0.1:1/', init);
    const rejected = rejects(pending, error => error === reason);
    await reading.promise;
    controller.abort(reason);
    await rejected;
    strictEqual(cancelReason, reason);
    strictEqual(body.locked, false);
});

Deno.test('fetch: streamed POST preserves chunk order and binary bytes', () => withServer(createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => response.end(request.method + ':' + Buffer.concat(chunks).toString('hex')));
}), async port => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(Uint8Array.of(0, 1));
            controller.enqueue(Uint8Array.of(2, 255));
            controller.close();
        },
    });
    const init = { method: 'POST', body, duplex: 'half' as const };
    const response = await fetch('http://127.0.0.1:' + port, init);
    strictEqual(await response.text(), 'POST:000102ff');
    strictEqual(body.locked, false);
}));

Deno.test({ name: 'fetch: delayed consumption resumes the paused transport without losing bytes', timeout: 10000 }, async () => {
    const payload = new Uint8Array(1024 * 1024);
    for (let index = 0; index < payload.length; index += 4096) payload.fill(index / 4096, index, index + 4096);
    const paused = Promise.withResolvers<void>();
    const previous = getCurlInitHook();
    setCurlInitHook(handle => {
        const pause = handle.pauseRecv;
        handle.pauseRecv = () => {
            pause.call(handle);
            paused.resolve();
        };
    });
    try {
        await withServer(createServer((_request, response) => response.end(payload)), async port => {
            const controller = new AbortController();
            try {
                const response = await observedFetch('http://127.0.0.1:' + port, { signal: controller.signal });
                await withTimeout(paused.promise, 3000, 'receive pause');
                const bytes = await response.bytes();
                strictEqual(algorithm.bytesEqual(bytes, payload), true);
            } finally {
                controller.abort();
            }
        });
    } finally {
        setCurlInitHook(previous);
    }
});
