import { deepStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';
import { withTimeout } from '../_helpers/timeout';

const { bytesEqual } = import.meta.use('algorithm');

Deno.test('tee and body clones: lopsided reads preserve each chunk and its ownership', async () => {
    const chunks = Array.from({ length: 64 }, (_, index) => new Uint8Array(16384).fill(index));
    for (const kind of ['tee', 'request', 'response']) {
        let position = 0;
        const source = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(chunks[position++]!);
                if (position === chunks.length) controller.close();
            },
        });
        const init = { body: source, method: 'POST', duplex: 'half' };
        const owner = kind === 'request' ? new Request('http://x/', init) : new Response(source);
        const clone = kind === 'tee' ? null : owner.clone();
        const [original, copy] = clone ? [owner.body!, clone.body!] : source.tee();
        const left = original.getReader(), right = copy.getReader();
        strictEqual(owner.bodyUsed, false);
        const leading = await Promise.all(chunks.slice(0, 10).map(() => left.read()));
        strictEqual(owner.bodyUsed, true);
        for (const expected of chunks) {
            const { value } = await right.read();
            ok(value && bytesEqual(value, expected));
            if (clone) value.fill(255);
            else strictEqual(value, expected);
        }
        strictEqual((await right.read()).done, true);
        for (const [index, expected] of chunks.entries()) {
            const { value } = leading[index] ?? await left.read();
            ok(value && bytesEqual(value, expected));
            strictEqual(value[0], index);
        }
        strictEqual((await left.read()).done, true);
        strictEqual(position, chunks.length);
    }
});

Deno.test('tee: underlying cancel runs only after BOTH branches cancel', async () => {
    for (const pendingRead of [false, true]) {
        for (const outcome of ['fulfilled', 'undefined', 'object'] as const) {
            const label = `${outcome}, pending read: ${pendingRead}`;
            const reason = outcome === 'undefined' ? undefined : { failed: 'cancel' };
            const underlying = Promise.withResolvers<void>();
            const pulling = Promise.withResolvers<void>();
            const seen: unknown[] = [];
            const source = new ReadableStream({
                pull() { pulling.resolve(); },
                cancel(value) {
                    seen.push(value);
                    return underlying.promise;
                },
            }, { highWaterMark: 0 });
            const readers = source.tee().map(branch => branch.getReader());
            const reads = pendingRead ? readers.map(reader => reader.read()) : [];
            if (pendingRead) await withTimeout(pulling.promise, 1000, label);
            const settled = [false, false];
            const first = readers[0]!.cancel('reasonA');
            void first.then(() => { settled[0] = true; }, () => { settled[0] = true; });
            await Promise.resolve();
            strictEqual(seen.length, 0, 'one cancelled branch must preserve the source');
            strictEqual(settled[0], false, 'one cancellation must wait for the other branch');

            const second = readers[1]!.cancel('reasonB');
            void second.then(() => { settled[1] = true; }, () => { settled[1] = true; });
            const result = Promise.all([first, second].map(promise => outcome === 'fulfilled'
                ? promise
                : rejects(promise, error => Object.is(error, reason))));
            const completedReads = await withTimeout(Promise.all(reads), 1000, label);
            for (const read of completedReads) strictEqual(read.done, true);
            await new Promise(resolve => setTimeout(resolve, 0));
            deepStrictEqual(settled, [false, false], 'in-flight reads must not settle cancellation');
            deepStrictEqual(seen, [['reasonA', 'reasonB']], 'source cancellation runs once with ordered reasons');

            if (outcome === 'fulfilled') underlying.resolve();
            else underlying.reject(reason);
            await withTimeout(result, 1000, label);
            deepStrictEqual(settled, [true, true], 'both cancellations adopt the underlying result');
            await withTimeout(Promise.all(readers.map(reader => reader.closed)), 1000, label);
        }
    }
});

Deno.test('tee: locks the source and closes idle branches after the last chunk', async () => {
    for (const queued of [false, true]) {
        let controller!: ReadableStreamDefaultController<number>;
        const source = new ReadableStream<number>({ start(value) { controller = value; } });
        const branches = source.tee();
        const [left, right] = branches;
        branches.reverse();
        ok(source.locked && !left.locked && !right.locked);
        throws(() => source.getReader(), TypeError);
        const canceled = left.cancel();
        const reader = right.getReader();
        if (queued) controller.enqueue(42);
        controller.close();
        if (queued) deepStrictEqual(await reader.read(), { value: 42, done: false });
        await withTimeout(Promise.all([canceled, reader.closed]), 1000, 'tee source close');
    }
});

Deno.test('tee: source error reaches both branches', async () => {
    const reasons = [undefined, null, false, 0, '', NaN, new Error('tee-src-boom')];
    for (const reason of reasons) {
        for (const clone of [false, true]) {
            for (const mode of ['idle', 'pending', 'buffered'] as const) {
                const label = `${String(reason)}, ${clone ? 'Response.clone' : 'tee'}, ${mode}`;
                let controller!: ReadableStreamDefaultController<Uint8Array>;
                const pulling = Promise.withResolvers<void>();
                const source = new ReadableStream<Uint8Array>({
                    start(value) { controller = value; },
                    pull() { pulling.resolve(); },
                }, { highWaterMark: 0 });
                const response = clone ? new Response(source) : null;
                const copied = response?.clone();
                const branches = response
                    ? [response.body!, copied!.body!]
                    : source.tee();
                const readers = branches.map(branch => branch.getReader());
                const closed = readers.map(reader => rejects(reader.closed, error => Object.is(error, reason)));
                let reads: Array<Promise<ReadableStreamReadResult<Uint8Array>>>;
                if (mode === 'pending') {
                    reads = readers.map(reader => reader.read());
                    await withTimeout(pulling.promise, 1000, label);
                } else {
                    reads = [];
                    if (mode === 'buffered') {
                        const first = readers[0]!.read();
                        await withTimeout(pulling.promise, 1000, label);
                        controller.enqueue(new Uint8Array([42]));
                        strictEqual((await withTimeout(first, 1000, label)).value![0], 42);
                    }
                }
                controller.error(reason);
                if (mode !== 'pending') {
                    await withTimeout(Promise.all(closed), 1000, label);
                    reads = readers.map(reader => reader.read());
                }
                await withTimeout(Promise.all([
                    ...closed,
                    ...reads.map(read => rejects(read, error => Object.is(error, reason))),
                ]), 1000, label);
                await withTimeout(Promise.all(readers.map(reader =>
                    rejects(reader.read(), error => Object.is(error, reason)))), 1000, label);
            }
        }
    }

    for (const pendingRead of [false, true]) {
        for (const reason of [undefined, new Error('tee-cancelled-source')]) {
            let controller!: ReadableStreamDefaultController;
            let cancelCalls = 0;
            const pulling = Promise.withResolvers<void>();
            const source = new ReadableStream({
                start(value) { controller = value; },
                pull() { pulling.resolve(); },
                cancel() { cancelCalls++; },
            }, { highWaterMark: 0 });
            const [cancelled, active] = source.tee();
            const cancellation = cancelled.cancel('left');
            const reader = active.getReader();
            const closed = rejects(reader.closed, error => Object.is(error, reason));
            const read = pendingRead ? reader.read() : null;
            if (pendingRead) await withTimeout(pulling.promise, 1000, 'cancelled branch source error');
            controller.error(reason);
            await withTimeout(Promise.all([
                cancellation,
                closed,
                rejects(read ?? reader.read(), error => Object.is(error, reason)),
            ]), 1000, 'cancelled branch source error');
            strictEqual(cancelCalls, 0, 'source errors must fulfill a single branch cancellation');
        }
    }

    for (const tee of [false, true]) {
        for (const enqueue of [false, true]) {
            const reason = new Error('tee-sync-pull');
            const start = Promise.withResolvers<void>();
            const source = new ReadableStream<string>({
                start() { return start.promise; },
                pull(controller) {
                    if (enqueue) controller.enqueue('chunk');
                    throw reason;
                },
            }, { highWaterMark: 0 });
            const readers = (tee ? source.tee() : [source]).map(branch => branch.getReader());
            const reads = readers.map(reader => reader.read());
            const closed = readers.map(reader => rejects(reader.closed, error => error === reason));
            start.resolve();
            await withTimeout(Promise.all(reads.map(async read => {
                if (enqueue) deepStrictEqual(await read, { value: 'chunk', done: false });
                else await rejects(read, error => error === reason);
            })), 1000, 'synchronous source pull error');
            await withTimeout(Promise.all(closed), 1000, 'synchronous source pull closed');
            await withTimeout(Promise.all(readers.map(reader =>
                rejects(reader.read(), error => error === reason))), 1000, 'synchronous source pull after error');
        }
    }

    let controller!: ReadableStreamDefaultController<string>;
    const pulling = Promise.withResolvers<void>();
    const reason = new Error('tee-delivered-chunk');
    const source = new ReadableStream<string>({
        start(value) { controller = value; },
        pull() { pulling.resolve(); },
    }, { highWaterMark: 0 });
    const readers = source.tee().map(branch => branch.getReader());
    const reads = readers.map(reader => reader.read());
    const closed = readers.map(reader => rejects(reader.closed, error => error === reason));
    await withTimeout(pulling.promise, 1000, 'source read must be pending');
    controller.enqueue('chunk');
    controller.error(reason);
    const delivered = await withTimeout(Promise.all(reads), 1000, 'already delivered source chunk');
    for (const chunk of delivered) deepStrictEqual(chunk, { value: 'chunk', done: false });
    await withTimeout(Promise.all(closed), 1000, 'source errors after delivering a chunk');
});

Deno.test('Body clones isolate the full backing store even when the second reader starts late', async () => {
    for (const cloneFirst of [true, false]) {
        const payload = Uint8Array.from({ length: 300 * 1024 }, (_, index) => index * 31 + 7);
        const response = new Response(payload);
        const clone = response.clone();
        const [leading, lagging] = cloneFirst ? [clone, response] : [response, clone];
        const bytes = await leading.bytes();
        ok(bytesEqual(bytes, payload));
        bytes.fill(0);
        strictEqual(lagging.bodyUsed, false);
        ok(bytesEqual(new Uint8Array(await lagging.arrayBuffer()), payload));
    }
});

Deno.test('Response.clone: clone-of-clone chain keeps every link readable', async () => {
    for (const reverse of [false, true]) {
        const original = new Response('chain-payload');
        const first = original.clone();
        const second = first.clone();
        const chain = [original, first, second, second.clone()];
        if (reverse) chain.reverse();
        for (const response of chain) strictEqual(await response.text(), 'chain-payload');
    }
});

Deno.test('Body: consumption is shared across reader methods', async () => {
    for (const [first, second] of [
        ['text', 'arrayBuffer'], ['json', 'text'], ['arrayBuffer', 'blob'], ['bytes', 'text'],
    ] as const) {
        const response = new Response('{"key":1}');
        await response[first]();
        strictEqual(response.bodyUsed, true);
        await rejects(response[second](), TypeError);
    }
});
