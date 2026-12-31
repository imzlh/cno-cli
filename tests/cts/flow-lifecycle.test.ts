import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { expectFetch, runAsync, StepType, type Flow, type ProgressCallback } from '../../cts/src/flow.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function* ticks(count: number): Flow<void> {
    for (let i = 0; i < count; i++) {
        yield { type: StepType.FLOW, flow: ticks(0) };
    }
}

Deno.test('cts flow: batch failure drains started work and leaves queued work unstarted', async () => {
    const events: string[] = [];
    const failure = new Error('first failure');
    function* slow(): Flow<void> {
        events.push('started');
        try {
            yield* ticks(5);
        } finally {
            events.push('released');
        }
    }
    function* failed(): Flow<void> {
        throw failure;
    }
    function* queued(): Flow<void> {
        events.push('queued');
    }
    function* batch(): Flow<void> {
        yield { type: StepType.FLOW_ALL, flows: [slow(), failed(), queued()], concurrency: 2 };
    }

    await rejects(runAsync(batch()), (error) => error === failure);
    deepStrictEqual(events, ['started', 'released']);
});

Deno.test('cts flow: draining sibling failures preserves the first error, including undefined', async () => {
    let released = false;
    function* first(): Flow<void> {
        throw undefined;
    }
    function* second(): Flow<void> {
        try {
            yield* ticks(3);
            throw new Error('later failure');
        } finally {
            released = true;
        }
    }
    function* batch(): Flow<void> {
        yield { type: StepType.FLOW_ALL, flows: [first(), second()], concurrency: 2 };
    }

    await rejects(runAsync(batch()), (error) => error === undefined);
    strictEqual(released, true);
});

Deno.test('cts flow: successful batches honor their concurrency limit and finish the queue', async () => {
    let active = 0;
    let peak = 0;
    const finished: number[] = [];
    function* child(index: number): Flow<void> {
        peak = Math.max(peak, ++active);
        try {
            yield* ticks(2);
            finished.push(index);
        } finally {
            active--;
        }
    }
    function* batch(): Flow<void> {
        yield {
            type: StepType.FLOW_ALL,
            flows: Array.from({ length: 5 }, (_, index) => child(index)),
            concurrency: 2,
        };
    }

    await runAsync(batch());
    strictEqual(peak, 2);
    strictEqual(active, 0);
    deepStrictEqual(finished, [0, 1, 2, 3, 4]);
});

Deno.test({ name: 'cts flow: concurrent and sequential fetches report transfer-local byte deltas', timeout: 10000 }, async () => {
    const sizes = [65536, 4096];
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0 }, request => {
        const size = sizes[Number(new URL(request.url).pathname.slice(1))]!;
        let remaining = size;
        return new Response(new ReadableStream({
            async pull(controller) {
                await new Promise(resolve => setTimeout(resolve, 10));
                if (remaining === 0) {
                    controller.close();
                    return;
                }
                const length = Math.min(remaining, 2048);
                remaining -= length;
                controller.enqueue(new Uint8Array(length));
            },
        }), { headers: { 'content-length': String(size) } });
    });
    let received = 0;
    let updates = 0;
    const onProgress: ProgressCallback = (done, total, delta) => {
        ok(done >= 0 && total >= 0);
        ok(delta !== undefined && delta >= 0);
        received += delta;
        updates++;
    };
    function* download(index: number): Flow<void> {
        const response = expectFetch(yield {
            type: StepType.NET_FETCH, url: `http://127.0.0.1:${server.addr.port}/${index}`,
            timeout: 3000, onProgress,
        });
        strictEqual(response.status, 200);
        strictEqual(response.body.byteLength, sizes[index]);
    }
    function* downloads(): Flow<void> {
        yield { type: StepType.FLOW_ALL, flows: [download(0), download(1)], concurrency: 2 };
        strictEqual(received, sizes[0]! + sizes[1]!);
        yield* download(1);
    }
    try {
        await withTimeout(runAsync(downloads()), 6000, 'flow progress downloads');
        strictEqual(received, sizes[0]! + sizes[1]! * 2);
        ok(updates > 3);
    } finally {
        await withTimeout(server.shutdown(), 1000, 'flow progress server shutdown');
    }
});
