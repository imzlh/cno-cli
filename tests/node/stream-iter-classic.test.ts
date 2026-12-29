import { deepStrictEqual, notStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { once } from 'node:events';
import { Duplex, Readable, Writable } from 'node:stream';
import { fromReadable, fromWritable, ondrain, textSync, toAsyncStreamable, toReadable, toReadableSync, toWritable } from 'node:stream/iter';
import { finished } from 'node:stream/promises';
import { withTimeout } from '../_helpers/timeout.ts';

function pausedSink() {
    const delivered: string[] = [];
    const callbacks: Array<() => void> = [];
    const sink = new Writable({
        highWaterMark: 1,
        write(chunk, _encoding, callback) {
            delivered.push(chunk.toString());
            callbacks.push(callback);
        },
    });
    return { delivered, sink, release: () => callbacks.shift()!() };
}

Deno.test('stream/iter classic: writer pressure limits waiting writes and isolates aborted operations', async () => {
    const { sink, delivered, release } = pausedSink();
    const writer = fromWritable(sink);
    strictEqual(writer, fromWritable(sink, { backpressure: 'strict' }));
    notStrictEqual(writer, fromWritable(sink, { backpressure: 'unbounded' }));
    strictEqual(writer.writeSync('not written'), false);
    strictEqual(writer.endSync(), -1);
    const first = writer.write('界');
    strictEqual(writer.canWrite, false);
    await withTimeout(first);
    const controller = new AbortController();
    const reason = new Error('withdrawn');
    const cancelled = writer.write('not counted', { signal: controller.signal });
    await rejects(writer.write('overflow'), { name: 'RangeError', code: 'ERR_INVALID_STATE' });
    controller.abort(reason);
    await rejects(cancelled, error => error === reason);
    const second = writer.write('b');
    const ready = ondrain(writer)!;
    deepStrictEqual(delivered, ['界']);
    release();
    await withTimeout(second);
    strictEqual(writer.canWrite, false);
    release();
    strictEqual(await withTimeout(ready), true);
    strictEqual(writer.canWrite, true);
    strictEqual(await writer.end(), 4);
    strictEqual(writer.canWrite, null);
    strictEqual(ondrain(writer), null);
    await rejects(writer.write('late'), { code: 'ERR_STREAM_WRITE_AFTER_END' });
    deepStrictEqual(delivered, ['界', 'b']);
    deepStrictEqual(sink.eventNames(), []);
});

Deno.test('stream/iter classic: end waits for queued writes while drop-newest still counts input', async () => {
    for (const backpressure of ['unbounded', 'drop-newest'] as const) {
        const { sink, delivered, release } = pausedSink();
        const writer = fromWritable(sink, { backpressure });
        const writes = ['a', 'b', '界'].map(value => writer.write(value));
        const controller = new AbortController();
        const end = writer.end({ signal: controller.signal });
        const completion = writer.end();
        const reason = new Error('cancel only this wait');
        controller.abort(reason);
        await rejects(end, error => error === reason);
        strictEqual(writer.canWrite, null);
        deepStrictEqual(delivered, ['a']);
        release();
        if (backpressure === 'unbounded') {
            await withTimeout(writes[1]);
            release();
            await withTimeout(writes[2]);
            release();
        }
        await withTimeout(Promise.all(writes));
        strictEqual(await withTimeout(completion), 5);
        strictEqual(sink.writableFinished, true);
        deepStrictEqual(delivered, backpressure === 'unbounded' ? ['a', 'b', '界'] : ['a']);
        deepStrictEqual(sink.eventNames(), []);
    }
    throws(() => fromWritable(new Writable({ objectMode: true })), { code: 'ERR_INVALID_STATE' });
    throws(() => fromWritable(new Writable(), { backpressure: 'drop-oldest' }), { code: 'ERR_INVALID_ARG_VALUE' });
});

Deno.test('stream/iter classic: failure rejects pending writes, drain and end with the same reason', async () => {
    const { sink } = pausedSink();
    const writer = fromWritable(sink);
    const first = writer.write('a');
    strictEqual(writer.canWrite, false);
    await first;
    const reason = new Error('broken pipe');
    const pending = [writer.write('b'), ondrain(writer)!, writer.end()];
    const closed = new Promise<void>(resolve => sink.once('close', resolve));
    sink.destroy(reason);
    await withTimeout(Promise.all(pending.map(operation => rejects(operation, error => error === reason))));
    await withTimeout(closed);
    await rejects(writer.end(), error => error === reason);
    deepStrictEqual(sink.eventNames(), []);
});

Deno.test('stream/iter classic: buffered object-mode reads stay bounded and cancellation wakes a blocked next', async () => {
    const source = new Readable({ objectMode: true, read() {} });
    for (let index = 0; index < 256; index++) source.push('x');
    source.push(Promise.resolve(['y', ['z']]));
    source.push([{ [toAsyncStreamable]() { return ['!', '?']; } }]);
    source.push(null);
    const adapter = fromReadable(source);
    strictEqual(fromReadable(source), adapter);
    const batches = await Array.fromAsync(adapter);
    deepStrictEqual(batches.map(batch => batch.length), [128, 128, 4]);
    strictEqual(textSync(batches.at(-1)!), 'yz!?');
    const protocol = { [toAsyncStreamable]() { return adapter; } };
    strictEqual(fromReadable(protocol as never), adapter);

    const stalled = new Readable({ read() {}, destroy(_error, callback) { callback(); } });
    const reader = fromReadable(stalled)[Symbol.asyncIterator]();
    const pending = Array.from({ length: 4 }, () => reader.next());
    const closed = new Promise<void>(resolve => stalled.once('close', resolve));
    const results = await withTimeout(Promise.all([...pending, reader.return!(), reader.next()]));
    strictEqual(results.every(step => step.done), true);
    await withTimeout(closed);
    strictEqual(stalled.destroyed, true);
    deepStrictEqual(stalled.eventNames(), []);
});

Deno.test('stream/iter classic: close detaches a suspended reader and reports teardown failure only once', async () => {
    const failure = new Error('teardown');
    const closing = new Readable({
        read() { this.push('last'); this.push(null); },
        destroy(_error, callback) { queueMicrotask(() => callback(failure)); },
    });
    const closed = new Promise<void>(resolve => closing.once('close', resolve));
    const reader = fromReadable(closing)[Symbol.asyncIterator]();
    const first = await withTimeout(reader.next());
    strictEqual(textSync(first.value), 'last');
    await withTimeout(closed);
    deepStrictEqual(closing.eventNames(), []);
    await rejects(withTimeout(reader.next()), error => error === failure);
    strictEqual((await withTimeout(reader.next())).done, true);

    const empty = new Duplex({
        writable: false,
        read() { this.push(null); },
        destroy(_error, callback) { queueMicrotask(() => callback(failure)); },
    });
    const { next } = fromReadable(empty)[Symbol.asyncIterator]();
    const [head, ...rest] = await withTimeout(Promise.allSettled(Array.from({ length: 4 }, () => next())));
    deepStrictEqual(head, { status: 'rejected', reason: failure });
    strictEqual(rest.every(result => result.status === 'fulfilled' && result.value.done), true);
    deepStrictEqual(empty.eventNames(), []);

    const silent = new Readable({
        emitClose: false,
        read() { this.push('last'); this.push(null); },
        destroy(_error, callback) { queueMicrotask(() => callback(failure)); },
    });
    const lateError = once(silent, 'error');
    const silentReader = fromReadable(silent)[Symbol.asyncIterator]();
    strictEqual(textSync((await withTimeout(silentReader.next())).value), 'last');
    strictEqual((await withTimeout(lateError))[0], failure);
    strictEqual((await withTimeout(silentReader.next())).done, true);
    deepStrictEqual(silent.eventNames(), []);
});

Deno.test('stream/iter classic: readable adapters respect pressure, return owned iterators and abort blocked sources', async () => {
    let visits = 0;
    let returns = 0;
    const batch = [Uint8Array.of(65), Uint8Array.of(66)];
    const sync = toReadableSync({
        *[Symbol.iterator]() {
            try { visits++; yield batch; visits++; yield batch; } finally { returns++; }
        },
    }, { highWaterMark: 1 });
    strictEqual(sync.read(1).toString(), 'A');
    strictEqual(visits, 1);
    sync.destroy();
    await once(sync, 'close');
    strictEqual(returns, 1);

    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const source = {
        [Symbol.asyncIterator]() { return this; },
        next() { entered.resolve(); return new Promise<IteratorResult<Uint8Array[]>>(() => {}); },
        async return() { returns++; return { done: true, value: undefined } as const; },
    };
    const stream = toReadable(source, { signal: controller.signal });
    const reason = new Error('stop');
    const completion = finished(stream);
    stream.resume();
    await withTimeout(entered.promise);
    controller.abort(reason);
    await rejects(withTimeout(completion), { name: 'AbortError', code: 'ABORT_ERR', cause: reason });
    strictEqual(returns, 2);
    throws(() => toReadable(['not async']), { code: 'ERR_INVALID_ARG_TYPE' });
    throws(() => toReadableSync([], { highWaterMark: -1 }), { code: 'ERR_OUT_OF_RANGE' });
});

Deno.test('stream/iter classic: corked writes prefer vector dispatch and preserve non-Error failures', async () => {
    const events: string[] = [];
    const sink = toWritable({
        writeSync(chunk) { events.push('sync:' + textSync(chunk)); return true; },
        async write() { throw new Error('unexpected fallback'); },
        writevSync() { events.push('try vector'); return false; },
        async writev(chunks) { events.push('vector:' + textSync(chunks)); },
        endSync() { events.push('sync end'); return 3; },
        async end() { throw new Error('unexpected end'); },
        fail() { events.push('unexpected fail'); },
    });
    const complete = finished(sink);
    sink.write('a');
    sink.cork();
    sink.write('b');
    sink.write('c');
    sink.uncork();
    sink.end();
    await withTimeout(complete);
    deepStrictEqual(events, ['sync:a', 'try vector', 'vector:bc', 'sync end']);
    for (const reason of [0, 'failed']) {
        const failures: unknown[] = [];
        const rejected = toWritable({
            async write() { throw reason; },
            fail(value) { failures.push(value); },
        });
        const result = finished(rejected);
        rejected.end('x');
        await rejects(withTimeout(result), { code: reason ? 'ERR_OPERATION_FAILED' : 'ERR_FALSY_VALUE_REJECTION', reason });
        deepStrictEqual(failures, [reason]);
    }
});
