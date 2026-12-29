import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { Broadcast, broadcast, broadcastProtocol, duplex, ondrain, push, tap, text } from 'node:stream/iter';

async function nextBatch(reader: AsyncIterator<Uint8Array[]>): Promise<string[] | null> {
    const result = await reader.next();
    return result.done ? null : result.value.map(chunk => Buffer.from(chunk).toString());
}

Deno.test('stream/iter: byte pressure, operation cancellation and end wait for accepted work', async () => {
    const { writer, readable } = push({ budget: 3 });
    const reader = readable[Symbol.asyncIterator]();
    strictEqual(writer.writeSync(''), true);
    strictEqual(writer.writevSync(['A', '界']), true);
    strictEqual(writer.canWrite, false);
    strictEqual(writer.writeSync('not accepted'), false);
    const cancelled = new AbortController();
    const blocked = writer.write('not counted', { signal: cancelled.signal });
    await rejects(writer.write('overflow'), { name: 'RangeError', code: 'ERR_INVALID_STATE' });
    const reason = new Error('operation cancelled');
    cancelled.abort(reason);
    await rejects(blocked, error => error === reason);
    const resumed = writer.write('B');
    const drain = ondrain(writer);
    deepStrictEqual(await nextBatch(reader), ['A', '界']);
    await resumed;
    strictEqual(await drain, true);
    strictEqual(writer.writeSync('C'), true);
    const closing = new AbortController();
    const firstEnd = writer.end({ signal: closing.signal });
    closing.abort(reason);
    await rejects(firstEnd, error => error === reason);
    strictEqual(writer.canWrite, null);
    strictEqual(ondrain(writer), null);
    deepStrictEqual(await nextBatch(reader), ['B', 'C']);
    strictEqual(writer.endSync(), -1);
    strictEqual(await nextBatch(reader), null);
    strictEqual(await writer.end(), 6);
    strictEqual(writer.endSync(), 6);
});

Deno.test('stream/iter: pending reads, failures and iterator return settle both sides', async () => {
    const { writer, readable } = push({ budget: 1, backpressure: 'unbounded' });
    const first = readable[Symbol.asyncIterator]();
    const second = readable[Symbol.asyncIterator]();
    const reads = [nextBatch(first), nextBatch(second), nextBatch(first)];
    writer.writeSync('X');
    writer.writeSync('Y');
    writer.writeSync('Z');
    deepStrictEqual(await Promise.all(reads), [['X'], ['Y'], ['Z']]);
    const writes = ['1', '2', '3', '4'].map(value => writer.write(value));
    deepStrictEqual(await nextBatch(second), ['1']);
    await Promise.all(writes.slice(0, 2));
    const pending = Promise.all(writes.slice(2).map(write => rejects(write, { code: 'ERR_INVALID_STATE' })));
    const drain = ondrain(writer);
    await first.return!();
    await pending;
    strictEqual(await drain, false);
    strictEqual(await nextBatch(second), null);
    await rejects(writer.end(), { code: 'ERR_INVALID_STATE' });

    const failed = push({ budget: 1 });
    failed.writer.writeSync('buffered');
    const error = new Error('upstream');
    const pendingDrain = ondrain(failed.writer)!;
    failed.writer.fail(error);
    await rejects(pendingDrain, actual => actual === error);
    const reader = failed.readable[Symbol.asyncIterator]();
    deepStrictEqual(await nextBatch(reader), ['buffered']);
    await rejects(reader.next(), actual => actual === error);
    await rejects(failed.writer.write('X'), actual => actual === error);
});

Deno.test('stream/iter: queued views keep identity but detached data cannot leak past the writer', async () => {
    const { writer, readable } = push({ budget: 1 });
    const reader = readable[Symbol.asyncIterator]();
    const live = new Uint8Array([65]);
    writer.writeSync(live);
    const queued = new Uint8Array([66]);
    const pending = writer.write(queued);
    structuredClone(queued.buffer, { transfer: [queued.buffer] });
    live[0] = 67;
    const result = await reader.next();
    strictEqual(result.value[0], live);
    strictEqual(result.value[0][0], 67);
    await rejects(pending, { code: 'ERR_INVALID_STATE' });
    strictEqual(writer.canWrite, true);
    writer.writeSync(live);
    structuredClone(live.buffer, { transfer: [live.buffer] });
    await rejects(reader.next(), { code: 'ERR_INVALID_STATE' });
    await rejects(writer.end(), { code: 'ERR_INVALID_STATE' });
});

Deno.test('stream/iter: a broadcast retains unread batches and follows its slowest subscriber', async () => {
    const { writer, broadcast: bus } = broadcast({ budget: 3 });
    writer.writevSync(['A', 'B']);
    const fast = bus.push()[Symbol.asyncIterator]();
    const slow = bus.push()[Symbol.asyncIterator]();
    writer.writeSync('C');
    const drain = ondrain(writer);
    deepStrictEqual(await nextBatch(fast), ['A', 'B']);
    deepStrictEqual(await nextBatch(fast), ['C']);
    strictEqual(writer.canWrite, false);
    deepStrictEqual(await nextBatch(slow), ['A', 'B']);
    strictEqual(await drain, true);
    const late = bus.push();
    strictEqual(bus.consumerCount, 3);
    writer.writeSync('D');
    const ending = writer.end();
    await slow.return!();
    deepStrictEqual(await nextBatch(fast), ['D']);
    strictEqual(await nextBatch(fast), null);
    strictEqual(writer.endSync(), -1);
    strictEqual(await text(late), 'CD');
    strictEqual(await ending, 4);
    strictEqual(bus.consumerCount, 0);
});

Deno.test('stream/iter: drop policies evict whole batches, not bytes, and count accepted input', async () => {
    for (const backpressure of ['drop-oldest', 'drop-newest'] as const) {
        const options = { budget: 3, backpressure };
        const channel = push(options);
        const fanout = broadcast(options);
        const first = fanout.broadcast.push();
        const second = fanout.broadcast.push();
        for (const writer of [channel.writer, fanout.writer]) {
            writer.writevSync(['A', '界']);
            strictEqual(writer.writeSync('B'), true);
            await writer.write('C');
            writer.endSync();
        }
        const expected = backpressure === 'drop-oldest' ? 'BC' : 'A界';
        for (const source of [channel.readable, first, second]) strictEqual(await text(source), expected);
        strictEqual(await channel.writer.end(), 6);
        strictEqual(await fanout.writer.end(), 6);
    }
});

Deno.test('stream/iter: aborting a subscription detaches only that consumer, cancel releases the writer', async () => {
    const { writer, broadcast: bus } = broadcast({ budget: 1 });
    const controller = new AbortController();
    const reason = new Error('stop');
    const reading = text(bus.push({ signal: controller.signal }));
    const remaining = bus.push()[Symbol.asyncIterator]();
    controller.abort(reason);
    await rejects(reading, actual => actual === reason);
    strictEqual(bus.consumerCount, 1);
    strictEqual(writer.writeSync('X'), true);
    const pending = writer.write('Y');
    const drain = ondrain(writer);
    bus.cancel(reason);
    await rejects(pending, { name: 'AbortError' });
    strictEqual(await drain, false);
    await rejects(remaining.next(), actual => actual === reason);
    strictEqual(await writer.end(), 1);
    strictEqual(bus.consumerCount, 0);
});

Deno.test('stream/iter: Broadcast.from pumps once, supports the protocol, and returns a blocked source on cancel', async () => {
    const seen: Array<number | null> = [];
    const channel = push(tap(batch => { seen.push(batch?.length ?? null); return null; }));
    const { broadcast: bus, writer } = Broadcast.from(channel.readable, { budget: 1 });
    const left = text(bus.push());
    const right = text(bus.push());
    await channel.writer.writev(['a', 'b']);
    await channel.writer.end();
    deepStrictEqual(await Promise.all([left, right]), ['ab', 'ab']);
    deepStrictEqual(seen, [2, null]);
    strictEqual(await writer.end(), 2);
    const options = { budget: 1 };
    const source = {
        [broadcastProtocol](received: typeof options) {
            strictEqual(this, source);
            strictEqual(received, options);
            return bus;
        },
    };
    strictEqual(Broadcast.from(source, options), bus);
    throws(() => Broadcast.from({ [broadcastProtocol]: () => null } as never), { code: 'ERR_INVALID_RETURN_VALUE' });

    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const blocked = Broadcast.from({
        [Symbol.asyncIterator]() {
            return {
                next() { started.resolve(); return new Promise<IteratorResult<Uint8Array[]>>(() => {}); },
                async return() { released.resolve(); return { done: true as const, value: undefined }; },
            };
        },
    });
    await started.promise;
    blocked.broadcast.cancel();
    await released.promise;
});

Deno.test('stream/iter: duplex independent limits, half-close, simultaneous close and cancellation', async () => {
    const [left, right] = duplex({ a: { budget: 1 }, b: { budget: 4 } });
    left.writer.writeSync('X');
    right.writer.writeSync('Y');
    strictEqual(left.writer.canWrite, false);
    strictEqual(right.writer.canWrite, true);
    const ending = left.writer.end();
    strictEqual(await text(right.readable), 'X');
    strictEqual(await ending, 1);
    await right.writer.write('Z');
    right.writer.endSync();
    strictEqual(await text(left.readable), 'YZ');
    await Promise.all([left.close(), right.close()]);

    const pair = duplex();
    for (const endpoint of pair) endpoint.writer.writeSync('unread');
    const closing = pair[0].close();
    strictEqual(pair[0].close(), closing);
    await Promise.all([closing, pair[1][Symbol.asyncDispose]()]);

    const controller = new AbortController();
    const peers = duplex({ signal: controller.signal });
    const reason = new Error('closed');
    const reads = peers.map(peer => text(peer.readable));
    controller.abort(reason);
    await Promise.all(reads.map(read => rejects(read, actual => actual === reason)));
    for (const peer of peers) await rejects(peer.writer.end(), actual => actual === reason);
});
