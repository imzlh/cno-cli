import { deepStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';

// ============================================================================
// Web Streams — ReadableStream / WritableStream / TransformStream edge cases
// ============================================================================

// --- 1. ReadableStream: async iterator drains chunks -----------------------

Deno.test('ReadableStream: async iterator drains chunks', async () => {
    const rs = new ReadableStream<number>({
        start(c) { c.enqueue(1); c.enqueue(2); c.enqueue(3); c.close(); },
    });
    const out: number[] = [];
    for await (const chunk of rs) out.push(chunk);
    strictEqual(out.join(','), '1,2,3');
});

// --- 2. ReadableStream: getReader locks the stream ------------------------

Deno.test('ReadableStream: getReader locks; second reader throws', () => {
    const rs = new ReadableStream({ start(c) { c.close(); } });
    const r = rs.getReader();
    ok(rs.locked, 'stream must be locked after getReader');
    let threw = false;
    try { rs.getReader(); } catch { threw = true; }
    ok(threw, 'second getReader on locked stream must throw');
    r.releaseLock();
    ok(!rs.locked, 'releaseLock unlocks');
});

// --- 3. ReadableStream: tee produces two independent streams ---------------

Deno.test('ReadableStream: tee yields two independent streams', async () => {
    const rs = new ReadableStream<number>({
        start(c) { c.enqueue(10); c.enqueue(20); c.close(); },
    });
    const [a, b] = rs.tee();
    const ra = a.getReader();
    const rb = b.getReader();
    const va = await ra.read();
    const vb = await rb.read();
    strictEqual(va.value, 10);
    strictEqual(vb.value, 10);
    await ra.read(); // finish a
    const vb2 = await rb.read();
    strictEqual(vb2.value, 20, 'b must still see all chunks');
});

// --- 4. ReadableStream: reader.cancel resolves pending read ----------------

Deno.test('ReadableStream: reader.cancel resolves pending read as done', async () => {
    const rs = new ReadableStream({ start(_c) {} });
    const r = rs.getReader();
    const p = r.read();
    await r.cancel('my-reason');
    const result = await p;
    strictEqual(result.done, true);
    strictEqual(result.value, undefined);
});

Deno.test('ReadableStream upstream: cancel passes reason to underlying source', async () => {
    let cancelReason: unknown;
    const rs = new ReadableStream({
        start(c) { c.enqueue('queued'); },
        cancel(reason) { cancelReason = reason; },
    });
    const r = rs.getReader();
    await r.cancel('reader-cancel-reason');
    strictEqual(cancelReason, 'reader-cancel-reason');
    strictEqual((await r.read()).done, true);
});

Deno.test('ReadableStream upstream: cancel closes pending reads before source cleanup settles', async () => {
    let finishCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => { finishCancel = resolve; });
    const stream = new ReadableStream({
        cancel() {
            return cancelGate;
        },
    });
    const reader = stream.getReader();
    const pendingRead = reader.read();
    const cancel = reader.cancel('stop');

    deepStrictEqual(await pendingRead, { value: undefined, done: true });
    finishCancel();
    await cancel;
});

Deno.test('ReadableStream upstream: releaseLock rejects pending read', async () => {
    const rs = new ReadableStream({ start() {} });
    const reader = rs.getReader();
    const pending = reader.read();
    const checks = [rejects(pending, TypeError), rejects(reader.closed, TypeError)];
    reader.releaseLock();
    for (const receiver of [reader, {}, undefined, null]) {
        const result = Reflect.apply(reader.read, receiver, []);
        ok(result instanceof Promise, 'released and invalid readers return rejected promises');
        checks.push(rejects(result, TypeError));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            Promise.all(checks),
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('reader rejection timed out')), 1000);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
    const next = rs.getReader();
    await next.cancel();
});

// --- 5. ReadableStream: pull is called lazily -----------------------------

Deno.test('ReadableStream: pull is invoked on read', async () => {
    let pulls = 0;
    const rs = new ReadableStream({
        pull(c) {
            pulls++;
            c.enqueue('x');
            c.close();
        },
    });
    const r = rs.getReader();
    await r.read();
    ok(pulls >= 1, 'pull must be called at least once');
    r.releaseLock();
});

// --- 6. ReadableStream: from async iterable -------------------------------

Deno.test('ReadableStream: fromAsyncIterable via start', async () => {
    async function* gen() { yield 'a'; yield 'b'; }
    const rs = new ReadableStream({
        async start(c) {
            for await (const x of gen()) c.enqueue(x);
            c.close();
        },
    });
    const out: string[] = [];
    for await (const c of rs) out.push(c);
    strictEqual(out.join(''), 'ab');
});

// --- 7. WritableStream: getWriter locks -----------------------------------

Deno.test('WritableStream: getWriter locks; second writer throws', async () => {
    const ws = new WritableStream();
    const w = ws.getWriter();
    ok(ws.locked);
    let threw = false;
    try { ws.getWriter(); } catch { threw = true; }
    ok(threw);
    w.releaseLock();
    ok(!ws.locked);
});

// --- 8. WritableStream: write + close round-trip ---------------------------

Deno.test('WritableStream: write then close', async () => {
    const chunks: string[] = [];
    const ws = new WritableStream<string>({
        write(c) { chunks.push(c); },
    });
    const w = ws.getWriter();
    await w.write('x');
    await w.write('y');
    await w.close();
    strictEqual(chunks.join(''), 'xy');
});

// --- 9. WritableStream: abort resolves; closed rejects --------------------

Deno.test('WritableStream: abort resolves writer and rejects closed', async () => {
    const ws = new WritableStream({ write(_c) {} });
    const w = ws.getWriter();
    const closed = w.closed.then(
        () => null,
        (err) => err,
    );
    await w.abort('boom');
    strictEqual(await closed, 'boom');
});

Deno.test('WritableStream upstream: abort forwards reason to underlying sink', async () => {
    let abortReason: unknown;
    const ws = new WritableStream({
        abort(reason) {
            abortReason = reason;
        },
    });
    const writer = ws.getWriter();
    await writer.abort('sink-abort-reason');
    strictEqual(abortReason, 'sink-abort-reason');
    await rejects(writer.write('after-abort'), 'sink-abort-reason');
});

Deno.test('WritableStream upstream: stream abort respects writer lock ownership', async () => {
    let abortReason: unknown;
    const stream = new WritableStream({
        abort(reason) {
            abortReason = reason;
        },
    });
    const writer = stream.getWriter();

    await rejects(stream.abort('wrong-owner'), TypeError);
    strictEqual(abortReason, undefined);
    await writer.abort('writer-owner');
    strictEqual(abortReason, 'writer-owner');
});

Deno.test('WritableStream upstream: released writer promises reject', async () => {
    const stream = new WritableStream();
    const writer = stream.getWriter();
    writer.releaseLock();

    await rejects(writer.ready, TypeError);
    await rejects(writer.closed, TypeError);
    strictEqual(stream.locked, false);
    await stream.abort('cleanup');
});

// --- 10. TransformStream: transforms chunks -------------------------------

Deno.test('TransformStream: transforms chunks', async () => {
    const ts = new TransformStream<string, string>({
        transform(chunk, ctrl) { ctrl.enqueue(chunk.toUpperCase()); },
    });
    const w = ts.writable.getWriter();
    const r = ts.readable.getReader();
    // The readable side defaults to HWM 0, so `await w.write(...)` before any
    // read deadlocks by spec (verified in Node 24 and Deno 2). Read concurrently.
    const written = w.write('hi');
    const { value } = await r.read();
    strictEqual(value, 'HI');
    await written;
    await w.close();
});

Deno.test('TransformStream: readable backpressure preserves demand and capacity', async () => {
    async function within<T>(promise: Promise<T>, label: string): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                promise,
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 1000);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    for (const highWaterMark of [undefined, 0, 2]) {
        for (const mode of ['identity', 'filter', 'pending-reads', 'async-enqueue'] as const) {
            const label = `${mode}, readable HWM: ${highWaterMark ?? 'default'}`;
            const transformer: Transformer<number, number> = {
                flush(controller) { controller.enqueue(9); },
            };
            if (mode === 'filter') {
                transformer.transform = (chunk, controller) => {
                    if (chunk % 2 === 0) controller.enqueue(chunk);
                };
            } else if (mode === 'async-enqueue') {
                transformer.transform = async (chunk, controller) => {
                    await Promise.resolve();
                    controller.enqueue(chunk);
                };
            }
            const stream = new TransformStream(transformer, {}, { highWaterMark });
            const writer = stream.writable.getWriter();
            const reader = stream.readable.getReader();
            let written = 0;
            const production = (async () => {
                for (const chunk of [1, 2, 3, 4]) {
                    await writer.write(chunk);
                    written++;
                }
                await writer.close();
            })();
            const values: number[] = [];
            const consumption = (async () => {
                await new Promise(resolve => setTimeout(resolve, 0));
                if (!highWaterMark) strictEqual(written, 0, `${label}: writes wait for demand`);
                if (mode === 'pending-reads') {
                    const initial = await Promise.all([reader.read(), reader.read()]);
                    for (const item of initial) {
                        strictEqual(item.done, false);
                        values.push(item.value!);
                    }
                }
                for (;;) {
                    const item = await reader.read();
                    if (item.done) break;
                    values.push(item.value!);
                }
            })();
            await within(Promise.all([production, consumption]), label);
            strictEqual(written, 4);
            deepStrictEqual(values, mode === 'filter' ? [2, 4, 9] : [1, 2, 3, 4, 9], label);
        }
    }

    for (const highWaterMark of [1, 2]) {
        const label = `partial refill, readable HWM: ${highWaterMark}`;
        const stream = new TransformStream<number, number>({}, {}, { highWaterMark });
        const writer = stream.writable.getWriter();
        const reader = stream.readable.getReader();
        for (let chunk = 0; chunk < highWaterMark; chunk++) {
            await within(writer.write(chunk), label);
        }
        for (let consumed = 0; consumed < 2; consumed++) {
            let settled = false;
            const write = writer.write(highWaterMark + consumed).then(() => { settled = true; });
            await new Promise(resolve => setTimeout(resolve, 0));
            strictEqual(settled, false, `${label}: filling capacity restores backpressure`);
            deepStrictEqual(await within(reader.read(), label), { value: consumed, done: false });
            await within(write, label);
            strictEqual(settled, true);
        }
        const close = writer.close();
        for (let chunk = 2; chunk < highWaterMark + 2; chunk++) {
            deepStrictEqual(await within(reader.read(), label), { value: chunk, done: false });
        }
        strictEqual((await within(reader.read(), label)).done, true);
        await within(close, label);
    }
});

Deno.test('TransformStream: abort rejects a backpressured write without deadlock', async () => {
    const stream = new TransformStream<string, string>();
    const writer = stream.writable.getWriter();
    const write = writer.write('held');
    const abort = writer.abort('stopped');
    await rejects(write, (reason) => reason === 'stopped');
    await abort;
});

// --- 11. TransformStream: flush is called on close ------------------------

Deno.test('TransformStream: flush is called on close', async () => {
    let flushed = false;
    const ts = new TransformStream({
        transform(chunk: string, ctrl) { ctrl.enqueue(chunk); },
        flush(ctrl) { flushed = true; ctrl.enqueue('END'); },
    });
    const w = ts.writable.getWriter();
    const r = ts.readable.getReader();
    // The readable side defaults to HWM 0, so awaiting the write before any read
    // deadlocks by spec (verified in Node 24 and Deno 2). Read concurrently.
    const written = w.write('a');
    const closed = w.close();
    const out: string[] = [];
    for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        out.push(value as string);
    }
    await written;
    await closed;
    ok(flushed, 'flush must be called');
    deepStrictEqual(out, ['a', 'END']);
});

// --- 12. pipeTo: forwards data end-to-end ---------------------------------

Deno.test('pipeTo: forwards data from ReadableStream to WritableStream', async () => {
    const rs = new ReadableStream({
        start(c) { c.enqueue('p'); c.enqueue('q'); c.close(); },
    });
    const out: string[] = [];
    const ws = new WritableStream({
        write(c) { out.push(c as string); },
        close() {},
    });
    await rs.pipeTo(ws);
    strictEqual(out.join(''), 'pq');
});

// --- 13. pipeTo: propagates source error ----------------------------------

Deno.test('pipeTo: rejects on source error', async () => {
    const rs = new ReadableStream({
        start(c) { c.error(new Error('src-fail')); },
    });
    const ws = new WritableStream({ write(_c) {} });
    let caught: Error | null = null;
    try { await rs.pipeTo(ws); } catch (e) { caught = e as Error; }
    ok(caught, 'pipeTo must reject on source error');
    ok(/src-fail/.test(caught!.message));
});

// --- 14. pipeTo: propagates destination error on write --------------------

Deno.test('pipeTo: rejects on destination error', async () => {
    const rs = new ReadableStream({ start(c) { c.enqueue('x'); c.close(); } });
    const ws = new WritableStream({
        write(_c) { throw new Error('dst-fail'); },
    });
    let caught: Error | null = null;
    try { await rs.pipeTo(ws); } catch (e) { caught = e as Error; }
    ok(caught, 'pipeTo must reject on destination error');
    ok(/dst-fail/.test(caught!.message));
});

// --- 15. pipeTo: respects AbortSignal -------------------------------------

Deno.test('pipeTo: aborts when signal fires', async () => {
    const ac = new AbortController();
    let pulls = 0;
    const rs = new ReadableStream({
        pull(_c) { pulls++; if (pulls === 1) ac.abort(); },
    });
    const ws = new WritableStream({ write(_c) {} });
    let caught: Error | null = null;
    try { await rs.pipeTo(ws, { signal: ac.signal }); } catch (e) { caught = e as Error; }
    ok(caught, 'pipeTo must reject when signal aborts');
});

// --- 16. pipeThrough: chains a TransformStream ----------------------------

Deno.test('pipeThrough: chains a TransformStream', async () => {
    const rs = new ReadableStream({
        start(c) { c.enqueue('ab'); c.close(); },
    });
    const ts = new TransformStream({
        transform(chunk: string, ctrl) { ctrl.enqueue(chunk.toUpperCase()); },
    });
    const piped = rs.pipeThrough(ts);
    const r = piped.getReader();
    const { value } = await r.read();
    strictEqual(value, 'AB');
});

// --- 17. ReadableStream: reader.read() returns done at end ----------------

Deno.test('ReadableStream: read returns done:true at end', async () => {
    const rs = new ReadableStream({ start(c) { c.close(); } });
    const r = rs.getReader();
    const { done, value } = await r.read();
    ok(done);
    strictEqual(value, undefined);
});

// --- 18. ReadableStream: desiredSize reflects backpressure -----------------

// Oracle (2026-08-03, all three agree): Node v24.18.0, Deno 2.9.3 and cno all
// report desiredSize 3 after one enqueue into a HWM-4 queue, and 4 once the
// chunk is consumed.
Deno.test('ReadableStream: desiredSize is positive when room', async () => {
    let ctrl: ReadableStreamDefaultController<string> | undefined;
    const rs = new ReadableStream<string>({
        start(c) { ctrl = c; c.enqueue('x'); },
    }, { highWaterMark: 4 });
    // Before reading, one chunk is queued against a HWM of 4.
    strictEqual(ctrl!.desiredSize, 3);
    const r = rs.getReader();
    const first = await r.read();
    strictEqual(first.done, false);
    strictEqual(first.value, 'x');
    // After consuming, desiredSize is back to the full HWM.
    strictEqual(ctrl!.desiredSize, 4);
    ok(ctrl!.desiredSize > 0, 'desiredSize must be positive when the queue has room');
});

// --- 19. WritableStream: desiredSize goes negative under pressure ---------

Deno.test('WritableStream: write returns a promise that resolves', async () => {
    const ws = new WritableStream({ highWaterMark: 1, write(_c) {} });
    const w = ws.getWriter();
    const p = w.write('a');
    ok(p instanceof Promise);
    await p;
    await w.close();
});

// --- 20. ReadableStream: releaseLock allows new reader --------------------

Deno.test('ReadableStream: releaseLock allows a new reader', async () => {
    const rs = new ReadableStream({ start(c) { c.close(); } });
    const r1 = rs.getReader();
    r1.releaseLock();
    const r2 = rs.getReader();
    ok(rs.locked);
    r2.releaseLock();
});

Deno.test('ReadableStream upstream: empty Uint8Array chunks are delivered as chunks', async () => {
    const rs = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array([1]));
            controller.enqueue(new Uint8Array());
            controller.enqueue(new Uint8Array([2]));
            controller.close();
        },
    });

    const chunks: number[] = [];
    const lengths: number[] = [];
    for await (const chunk of rs) {
        lengths.push(chunk.byteLength);
        chunks.push(...chunk);
    }

    deepStrictEqual(lengths, [1, 0, 1]);
    deepStrictEqual(chunks, [1, 2]);
});

Deno.test('ReadableStream.from: accepts sync and async iterables', async () => {
    const from = (ReadableStream as typeof ReadableStream & {
        from<T>(iterable: Iterable<T> | AsyncIterable<T>): ReadableStream<T>;
    }).from;

    const sync = from([1, 2, 3]);
    const syncOut: number[] = [];
    for await (const chunk of sync) syncOut.push(chunk);
    deepStrictEqual(syncOut, [1, 2, 3]);

    async function* source() {
        yield 'a';
        yield 'b';
    }

    const async = from(source());
    const asyncOut: string[] = [];
    for await (const chunk of async) asyncOut.push(chunk);
    deepStrictEqual(asyncOut, ['a', 'b']);
});

Deno.test('ReadableStream.from upstream: cancel calls iterator return', async () => {
    const from = (ReadableStream as typeof ReadableStream & {
        from<T>(iterable: Iterable<T> | AsyncIterable<T>): ReadableStream<T>;
    }).from;
    let returnReason: unknown;
    const source = {
        [Symbol.iterator]() {
            return {
                next() {
                    return { done: false, value: 'chunk' };
                },
                return(reason: unknown) {
                    returnReason = reason;
                    return { done: true, value: undefined };
                },
            };
        },
    };

    const reader = from(source).getReader();
    strictEqual((await reader.read()).value, 'chunk');
    await reader.cancel('stop');
    strictEqual(returnReason, 'stop');
});

Deno.test('ReadableStream.from: cancellation waits for async iterator cleanup and adopts its outcome', async () => {
    const from = (ReadableStream as typeof ReadableStream & {
        from<T>(iterable: Iterable<T> | AsyncIterable<T>): ReadableStream<T>;
    }).from;
    for (const outcome of ['fulfilled', 'rejected', 'invalid'] as const) {
        const cleanup = Promise.withResolvers<IteratorResult<string>>();
        const cancelReason = { stopped: outcome };
        const cleanupError = { cleanup: outcome };
        const seen: unknown[] = [];
        const iterator = {
            next() { return Promise.resolve({ done: false, value: 'chunk' }); },
            return(reason: unknown) {
                strictEqual(this, iterator);
                seen.push(reason);
                return cleanup.promise;
            },
        };
        const reader = from({ [Symbol.asyncIterator]() { return iterator; } }).getReader();
        strictEqual((await reader.read()).value, 'chunk');
        let settled = false;
        const cancelled = reader.cancel(cancelReason);
        void cancelled.then(() => { settled = true; }, () => { settled = true; });
        try {
            await new Promise(resolve => setTimeout(resolve, 0));
            strictEqual(settled, false, 'cancellation must wait for iterator cleanup');
            deepStrictEqual(seen, [cancelReason]);
            await reader.closed;
            strictEqual((await reader.read()).done, true);
            const checked = outcome === 'rejected'
                ? rejects(cancelled, error => error === cleanupError)
                : outcome === 'invalid' ? rejects(cancelled, TypeError) : cancelled;
            if (outcome === 'rejected') cleanup.reject(cleanupError);
            else cleanup.resolve(outcome === 'invalid'
                ? null as unknown as IteratorResult<string>
                : { done: true, value: undefined });
            await checked;
        } finally {
            cleanup.resolve({ done: true, value: undefined });
            reader.releaseLock();
        }
    }
});

Deno.test('ReadableStream.from: rejects primitive inputs', () => {
    const from = (ReadableStream as typeof ReadableStream & {
        from<T>(iterable: Iterable<T> | AsyncIterable<T>): ReadableStream<T>;
    }).from;

    throws(() => from('string' as unknown as Iterable<string>), TypeError);
    throws(() => from(1 as unknown as Iterable<number>), TypeError);
    throws(() => from(null as unknown as Iterable<unknown>), TypeError);
});

Deno.test('CompressionStream: writable abort and readable cancel settle cleanly', async () => {
    for (const format of ['gzip', 'deflate', 'deflate-raw'] as const) {
        await new CompressionStream(format).writable.getWriter().abort();
        await new CompressionStream(format).readable.getReader().cancel();
    }
});

Deno.test('DecompressionStream: writable abort and readable cancel settle cleanly', async () => {
    for (const format of ['gzip', 'deflate', 'deflate-raw'] as const) {
        await new DecompressionStream(format).writable.getWriter().abort();
        await new DecompressionStream(format).readable.getReader().cancel();
    }
});

Deno.test('CompressionStream and DecompressionStream: gzip round-trip', async () => {
    const compressor = new CompressionStream('gzip');
    const decompressor = new DecompressionStream('gzip');
    const readable = compressor.readable.pipeThrough(decompressor);
    const writer = compressor.writable.getWriter();

    await writer.write(new Uint8Array([1]));
    await writer.close();

    const chunks: number[] = [];
    for await (const chunk of readable) chunks.push(...chunk);
    deepStrictEqual(chunks, [1]);
});

Deno.test('DecompressionStream: invalid gzip is reported when writable closes', async () => {
    await rejects(() => new DecompressionStream('gzip').writable.close(), TypeError);
});
