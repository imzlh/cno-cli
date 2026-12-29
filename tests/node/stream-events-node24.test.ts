import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { EventEmitter } from 'node:events';
import {
    PassThrough,
    Readable,
    Writable,
    destroy,
    duplexPair,
    isDestroyed,
    isErrored,
} from 'node:stream';
import { finished as finishedPromise } from 'node:stream/promises';

Deno.test('node24 events: synchronous listener exceptions propagate unchanged', () => {
    const emitter = new EventEmitter();
    let errorEvents = 0;
    const failure = new Error('listener failed');
    emitter.on('error', () => { errorEvents++; });
    emitter.on('work', () => { throw failure; });

    throws(() => emitter.emit('work'), (error: unknown) => error === failure);
    strictEqual(errorEvents, 0);
});

Deno.test('node24 events: once is removed before reentrant invocation', () => {
    const emitter = new EventEmitter();
    const order: string[] = [];
    const listener = () => {
        order.push('once');
        emitter.emit('ready');
    };

    emitter.on('removeListener', (name, removed) => {
        if (name === 'ready' && removed === listener) order.push('removed');
    });
    emitter.once('ready', listener);
    emitter.on('ready', () => order.push('normal'));
    emitter.emit('ready');

    deepStrictEqual(order, ['removed', 'once', 'normal', 'normal']);
});

Deno.test('node24 events: duplicate removal targets the most recent listener', () => {
    const emitter = new EventEmitter();
    const listener = () => {};
    emitter.on('ready', listener);
    emitter.once('ready', listener);
    emitter.on('ready', listener);

    emitter.removeListener('ready', listener);
    const raw = emitter.rawListeners('ready');
    strictEqual(raw.length, 2);
    strictEqual(raw[0], listener);
    ok(raw[1] !== listener);
    strictEqual(emitter.listenerCount('ready', raw[1]), 1);
});

Deno.test('node24 events: defaults stay dynamic until overridden per emitter', () => {
    const previousDefault = EventEmitter.defaultMaxListeners;
    const previousCapture = EventEmitter.captureRejections;
    const emitter = new EventEmitter();
    try {
        EventEmitter.defaultMaxListeners = 23;
        strictEqual(emitter.getMaxListeners(), 23);
        emitter.setMaxListeners(4);
        EventEmitter.defaultMaxListeners = 31;
        strictEqual(emitter.getMaxListeners(), 4);

        throws(
            () => { EventEmitter.defaultMaxListeners = -1; },
            (error: unknown) => Reflect.get(error as object, 'code') === 'ERR_OUT_OF_RANGE',
        );
        throws(
            () => { (EventEmitter as unknown as { captureRejections: unknown }).captureRejections = 1; },
            (error: unknown) => Reflect.get(error as object, 'code') === 'ERR_INVALID_ARG_TYPE',
        );
    } finally {
        EventEmitter.defaultMaxListeners = previousDefault;
        EventEmitter.captureRejections = previousCapture;
    }
});

Deno.test('node24 events: non-symbol event names use property-key coercion', () => {
    const emitter = new EventEmitter();
    let called = false;
    (emitter.on as (name: unknown, listener: () => void) => EventEmitter)(1, () => { called = true; });
    strictEqual(emitter.emit('1'), true);
    strictEqual(called, true);
});

Deno.test('node24 events: symbol names remain distinct and Infinity is a valid limit', () => {
    const emitter = new EventEmitter();
    const first = Symbol('ready');
    const second = Symbol('ready');
    let called = 0;
    emitter.on(first, () => { called++; });
    strictEqual(emitter.emit(second), false);
    strictEqual(emitter.emit(first), true);
    strictEqual(called, 1);

    strictEqual(emitter.setMaxListeners(Infinity), emitter);
    strictEqual(emitter.getMaxListeners(), Infinity);
    throws(
        () => emitter.setMaxListeners(NaN),
        (error: unknown) => Reflect.get(error as object, 'code') === 'ERR_OUT_OF_RANGE',
    );
});

Deno.test('node24 stream: destroy uses AbortError and isDestroyed reads stream state', async () => {
    const target = new PassThrough();
    let seen: Error & { code?: string } | undefined;
    target.on('error', (error) => { seen = error as Error & { code?: string }; });

    strictEqual(destroy(target), undefined);
    strictEqual(isDestroyed(target), true);
    strictEqual(isDestroyed({}), null);
    // Node defers the 'error' emit past the microtask queue (destroy() schedules
    // emitErrorCloseNT), so the error is not observable synchronously.
    strictEqual(seen, undefined);
    await new Promise((resolve) => setImmediate(resolve));
    strictEqual(seen?.name, 'AbortError');
    strictEqual(seen?.code, 'ABORT_ERR');
});

Deno.test('node24 stream: isErrored distinguishes normal completion from failure', () => {
    const normal = new Readable({ read() {} });
    normal.push(null);
    normal.read();
    strictEqual(isErrored(normal), false);

    const failed = new Readable({ read() {} });
    failed.on('error', () => {});
    failed.destroy(new Error('boom'));
    strictEqual(isErrored(failed), true);
});

Deno.test('node24 stream: synchronous reentrant writes preserve error and completion order', async () => {
    for (const failure of [null, new Error('outer write failed')]) {
        const order: string[] = [];
        const record = (name: string) => (error?: Error | null) => {
            strictEqual(error, failure);
            order.push(name);
        };
        const sink = new Writable({
            write(chunk, _encoding, callback) {
                order.push(`write:${chunk}`);
                if (String(chunk) === 'outer') sink.write('inner', record('inner'));
                callback(failure);
            },
        });
        sink.on('error', record('error'));
        sink.on('finish', () => order.push('finish'));
        sink.on('close', () => order.push('close'));
        sink.write('outer', record('outer'));
        order.push('returned');
        strictEqual(sink.end(record('end')), sink);
        process.nextTick(() => order.push('tick'));
        await new Promise(resolve => setImmediate(resolve));
        deepStrictEqual(order, failure
            ? ['write:outer', 'returned', 'outer', 'inner', 'end', 'tick', 'error', 'close']
            : ['write:outer', 'write:inner', 'returned', 'inner', 'outer', 'tick', 'end', 'finish', 'close']);
        strictEqual(sink.writableLength, 0);
        strictEqual(sink.destroyed, true);
    }
});

Deno.test('node24 stream: destroying an active write separates I/O and queued callback errors', async () => {
    for (const writeFails of [false, true]) {
        for (const hasCause of [false, true]) {
            const cause = new Error('destroy cause');
            const ioError = new Error('write failed');
            const events: string[] = [];
            const callbacks: Array<Error | null | undefined> = [];
            let starts = 0;
            let completeWrite!: (error?: Error | null) => void;
            let completeDestroy!: (error?: Error | null) => void;
            const target = new Writable({
                write(_chunk, _encoding, callback) {
                    starts++;
                    completeWrite = callback;
                },
                destroy(error, callback) {
                    strictEqual(error, hasCause ? cause : null);
                    completeDestroy = callback;
                },
            });
            target.on('error', error => {
                strictEqual(error, cause);
                events.push('error');
            });
            const closed = new Promise<void>(resolve => target.once('close', () => {
                events.push('close');
                resolve();
            }));
            for (const chunk of ['first', 'second']) {
                target.write(chunk, error => {
                    callbacks.push(error);
                    events.push(chunk);
                });
            }
            target.end((error?: Error | null) => {
                callbacks.push(error);
                events.push('end');
            });
            target.destroy(hasCause ? cause : undefined);
            strictEqual(callbacks.length, 0);
            completeWrite(writeFails ? ioError : null);
            strictEqual(starts, 1, 'destroyed streams must not start buffered writes');
            deepStrictEqual(events, ['first', 'second', 'end']);
            strictEqual(callbacks[0] ?? null, writeFails ? ioError : null);
            for (const error of callbacks.slice(1)) {
                if (hasCause || writeFails) strictEqual(error, hasCause ? cause : ioError);
                else strictEqual((error as NodeJS.ErrnoException).code, 'ERR_STREAM_DESTROYED');
            }
            strictEqual(target.errored ?? null, hasCause ? cause : writeFails ? ioError : null);
            strictEqual(target.writableLength, 0);
            completeDestroy(hasCause ? cause : null);
            deepStrictEqual(events, ['first', 'second', 'end']);
            await closed;
            deepStrictEqual(events, ['first', 'second', 'end', ...(hasCause ? ['error'] : []), 'close']);
        }
    }
});

Deno.test('node24 stream: corked writev counts undecoded strings and byte views before drain', async () => {
    const order: string[] = [];
    const sink = new Writable({
        highWaterMark: 3,
        decodeStrings: false,
        writev(chunks, callback) {
            order.push('writev');
            deepStrictEqual(chunks.map(({ chunk, encoding }) => [String(chunk), encoding]), [
                ['💡', 'latin1'], ['b', 'buffer'],
            ]);
            callback();
        },
    });
    sink.setDefaultEncoding('latin1');
    sink.on('drain', () => order.push('drain'));
    sink.cork();
    strictEqual(sink.write('💡', () => order.push('text')), true);
    strictEqual(sink.write(Uint8Array.of(98), () => order.push('bytes')), false);
    strictEqual(sink.writableLength, 3);
    strictEqual(sink.writableNeedDrain, true);
    sink.uncork();
    deepStrictEqual(order, ['writev']);
    await new Promise(resolve => setImmediate(resolve));
    deepStrictEqual(order, ['writev', 'drain', 'text', 'bytes']);
    strictEqual(sink.writableLength, 0);
    strictEqual(sink.writableNeedDrain, false);
});

Deno.test('node24 stream: ending a corked stream respects destruction and synchronous write failures', async () => {
    const failure = new Error('write failed');
    for (const destroyed of [true, false]) {
        const events: string[] = [];
        const writable = new Writable({
            highWaterMark: 1,
            write(chunk, _encoding, callback) {
                events.push(`write:${chunk}`);
                callback(failure);
            },
            final(callback) { events.push('final'); callback(); },
        });
        const record = (name: string) => (error?: Error | null) => {
            if (destroyed) strictEqual((error as NodeJS.ErrnoException).code, 'ERR_STREAM_DESTROYED');
            else strictEqual(error, failure);
            events.push(name);
        };
        writable.on('error', record('error'));
        writable.on('close', () => events.push('close'));
        writable.cork();
        writable.write('a', record('a'));
        if (destroyed) writable.destroy();
        writable.end(record('end'));
        if (!destroyed) strictEqual(writable.write('b', record('b')), false);
        await new Promise(resolve => setImmediate(resolve));
        deepStrictEqual(events, destroyed ? ['a', 'end', 'close'] : ['write:a', 'a', 'b', 'end', 'error', 'close']);
        strictEqual(writable.writableLength, 0);
        strictEqual(writable.writableNeedDrain, false);
    }
});

Deno.test('node24 stream: duplexPair applies directional options', () => {
    const [first, second] = duplexPair({
        allowHalfOpen: false,
        readableObjectMode: true,
        writableObjectMode: false,
        readableHighWaterMark: 3,
        writableHighWaterMark: 5,
    });

    for (const endpoint of [first, second]) {
        strictEqual(endpoint.allowHalfOpen, false);
        strictEqual(endpoint.readableObjectMode, true);
        strictEqual(endpoint.writableObjectMode, false);
        strictEqual(endpoint.readableHighWaterMark, 3);
        strictEqual(endpoint.writableHighWaterMark, 5);
    }
    first.destroy();
});

Deno.test('node24 stream: duplexPair retains queued writes under backpressure and supports replies', () => {
    const [left, right] = duplexPair({ objectMode: true, highWaterMark: 1 });
    const callbacks: string[] = [];
    left.on('drain', () => callbacks.push('drain'));

    strictEqual(left.write(1, () => callbacks.push('one')), false);
    strictEqual(left.write(2, () => callbacks.push('two')), false);
    strictEqual(left.write(3, () => callbacks.push('three')), false);
    strictEqual(left.writableLength, 3);
    strictEqual(right.readableLength, 1);

    strictEqual(right.read(), 1);
    deepStrictEqual(callbacks, ['one']);
    strictEqual(left.writableLength, 2);
    strictEqual(right.readableLength, 1);

    strictEqual(right.read(), 2);
    deepStrictEqual(callbacks, ['one', 'two']);
    strictEqual(left.writableLength, 1);
    strictEqual(right.readableLength, 1);

    strictEqual(right.read(), 3);
    deepStrictEqual(callbacks, ['one', 'two', 'drain', 'three']);
    strictEqual(left.writableLength, 0);

    right.write('reply');
    strictEqual(left.read(), 'reply');
    left.destroy();
});

Deno.test('node24 stream: duplexPair half-open and error lifecycle matches Node', async () => {
    const [left, right] = duplexPair({ objectMode: true, allowHalfOpen: false });
    const events: string[] = [];
    left.on('error', () => events.push('left-error'));
    left.on('close', () => events.push('left-close'));
    right.on('close', () => events.push('right-close'));
    right.resume();
    left.end('payload');

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    ok(right.writableEnded, 'allowHalfOpen=false ends the opposite writable side');
    ok(!events.includes('right-close'), 'pair waits for both readable sides before closing');
    left.resume();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    ok(events.includes('right-close'));
    ok(events.includes('left-close'));
    left.destroy();

    const [failed, peer] = duplexPair({ objectMode: true });
    const failure = new Error('pair failure');
    let peerError = false;
    failed.on('error', (error) => {
        strictEqual(error, failure);
    });
    peer.on('error', () => { peerError = true; });
    failed.destroy(failure);
    strictEqual(failed.destroyed, true);
    // Node defers propagation of an errored destroy() to the opposite endpoint,
    // so the peer is still alive synchronously and never sees the error itself.
    strictEqual(peer.destroyed, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    strictEqual(peer.destroyed, true);
    strictEqual(peerError, false);
});

Deno.test('node24 stream: Readable.from rejects null iterator values', async () => {
    const readable = Readable.from([1, null, 2]);
    await rejects(async () => {
        for await (const _value of readable) {}
    }, (error: unknown) => error instanceof TypeError && Reflect.get(error, 'code') === 'ERR_STREAM_NULL_VALUES');
});

Deno.test('node24 stream: finished waits for both Duplex sides', async () => {
    const target = new PassThrough();
    let settled = false;
    const completion = finishedPromise(target).then(() => { settled = true; });
    target.end('payload');
    await Promise.resolve();
    strictEqual(settled, false);
    target.resume();
    await completion;
    strictEqual(settled, true);
});

Deno.test('node24 stream: finished reports abort and premature close codes', async () => {
    const prematurelyClosed = new PassThrough();
    const premature = finishedPromise(prematurelyClosed);
    prematurelyClosed.destroy();
    await rejects(premature, { code: 'ERR_STREAM_PREMATURE_CLOSE' });

    const pending = new PassThrough();
    const controller = new AbortController();
    const aborted = finishedPromise(pending, { signal: controller.signal });
    controller.abort('stop');
    await rejects(aborted, { name: 'AbortError', code: 'ABORT_ERR', cause: 'stop' });
    pending.destroy();
});
