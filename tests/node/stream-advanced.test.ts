import { deepStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';
import { once } from 'node:events';
import { Stream, Readable, Writable, Duplex, Transform, PassThrough, pipeline, compose, getDefaultHighWaterMark, setDefaultHighWaterMark, isDisturbed, isReadable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { withTimeout } from '../_helpers/timeout';

Deno.test('stream: consumption disturbs a readable and EOF ends it', async () => {
    const source = new Readable({ read() { this.push('x'); this.push(null); } });
    ok(isReadable(source));
    ok(!isDisturbed(source));
    const ended = once(source, 'end');
    await once(source, 'data');
    ok(isDisturbed(source));
    await ended;
    ok(!isReadable(source));
});

Deno.test('stream: compose chains transforms and preserves their trailing flush output', async () => {
    const upper = new Transform({
        transform(chunk: Buffer, _e, cb) { cb(null, Buffer.from(chunk.toString().toUpperCase())); },
    });
    const bang = new Transform({
        transform(chunk: Buffer, _e, cb) { cb(null, Buffer.from(chunk.toString() + '!')); },
        flush(callback) { setImmediate(() => callback(null, '?')); },
    });
    strictEqual(compose(upper), upper);
    const combined = compose(upper, bang);
    const events: string[] = [];
    const closed = once(combined, 'close');
    combined.on('data', chunk => events.push(String(chunk)));
    combined.on('finish', () => events.push('finish'));
    combined.end('hi');
    await withTimeout(closed);
    deepStrictEqual(events, ['HI!', '?', 'finish']);
});

Deno.test('stream: compose validates before piping and closes every stage on early exit', async () => {
    const source = new Readable({ objectMode: true, read() {} });
    const middle = new PassThrough({ objectMode: true });
    throws(() => compose(source, middle, source as never), { code: 'ERR_INVALID_ARG_VALUE' });
    strictEqual(source.listenerCount('data'), 0);
    const sink = new Writable({ objectMode: true, write(_value, _encoding, done) { done(); } });
    const combined = compose(source, middle, sink);
    strictEqual(combined.writable, false);
    strictEqual(combined.readable, false);
    const closed = once(combined, 'close');
    middle.destroy();
    await rejects(withTimeout(closed), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    ok(source.destroyed && sink.destroyed);
});

Deno.test('stream: pipeline callback receives error on transform failure', async () => {
    const src = Readable.from(['x']);
    const bad = new Transform({
        transform(_c, _e, cb) { cb(new Error('transform-fail')); },
    });
    const dst = new Writable({ write(_c, _e, cb) { cb(); } });
    await rejects(new Promise<void>((resolve, reject) => {
        pipeline(src, bad, dst, (err) => err ? reject(err) : resolve());
    }), (error: Error) => /transform-fail/.test(error.message));
});

Deno.test('stream: _read errors update readable state and respect autoDestroy', async () => {
    for (const Stream of [Readable, Duplex]) {
        for (const autoDestroy of [true, false]) {
            const failure = new Error('read failed');
            const events: string[] = [];
            const readable = new Stream({
                autoDestroy,
                read() {
                    this.push('a');
                    this.push('b');
                    throw failure;
                },
            });
            readable.on('error', error => {
                strictEqual(error, failure);
                events.push('error');
            });
            readable.on('data', chunk => events.push(`data:${chunk}`));
            await new Promise<void>(resolve => readable.once(autoDestroy ? 'close' : 'error', () => resolve()));
            strictEqual(readable.errored, failure);
            strictEqual(readable.readable, false);
            strictEqual(readable.readableAborted, true);
            strictEqual(readable.destroyed, autoDestroy);
            strictEqual(readable.closed, autoDestroy);
            strictEqual(readable.readableLength, 0);
            strictEqual(readable.readableDidRead, autoDestroy);
            deepStrictEqual(events, autoDestroy ? ['data:a', 'data:b', 'error'] : ['error']);
        }
    }
});

Deno.test('stream: teardown keeps the original failure and emits at most one error', async () => {
    const failure = new Error('stream failed');
    const cleanup = new Error('cleanup failed');
    for (const Stream of [Readable, Duplex]) {
        for (const autoDestroy of [false, true]) {
            const events: string[] = [];
            const stream = new Stream({
                autoDestroy,
                read() { throw failure; },
                destroy(error, callback) {
                    events.push(`destroy:${error?.message}`);
                    callback(cleanup);
                },
            });
            stream.on('error', error => {
                strictEqual(error, autoDestroy ? cleanup : failure);
                events.push('error');
                if (!autoDestroy) stream.destroy(cleanup);
            });
            const closed = new Promise<void>(resolve => stream.once('close', resolve));
            stream.read();
            events.push('returned');
            await closed;
            strictEqual(stream.errored, failure);
            deepStrictEqual(events, autoDestroy
                ? ['destroy:stream failed', 'returned', 'error']
                : ['error', 'destroy:cleanup failed', 'returned']);
        }
    }
    for (const Stream of [Writable, Duplex]) {
        for (const [hookError, pending] of [[null, false], [cleanup, false], [cleanup, true]] as const) {
            const events: string[] = [];
            let completeWrite: (() => void) | undefined;
            const stream = new Stream({
                write(_chunk, _encoding, callback) { completeWrite = callback; },
                final(callback) {
                    events.push('final');
                    callback(failure);
                },
                destroy(error, callback) {
                    events.push(`destroy:${error?.message}`);
                    callback(hookError);
                },
            });
            stream.on('error', error => {
                strictEqual(error, hookError);
                events.push('error');
            });
            stream.on('close', () => events.push('close'));
            if (pending) stream.write('pending', () => events.push('write'));
            stream.end((error?: Error | null) => {
                strictEqual(error, failure);
                events.push('end');
            });
            completeWrite?.();
            await nextTurn();
            strictEqual(stream.errored, failure);
            deepStrictEqual(events, pending
                ? ['write', 'final', 'end', 'destroy:stream failed', 'error', 'close']
                : ['final', 'destroy:stream failed', ...(hookError ? ['error'] : []), 'close', 'end']);
        }
    }
});

Deno.test('stream: Readable.from emits Buffer as one binary chunk', async () => {
    const r = Readable.from(Buffer.from('abc'));
    const out: Buffer[] = [];
    for await (const chunk of r) out.push(Buffer.from(chunk as Buffer));
    strictEqual(out.length, 1);
    strictEqual(out[0].toString('utf8'), 'abc');
});

Deno.test('stream: Readable.from unwraps only sync iterator values and closes the iterator at EOF', async () => {
    const collect = async (stream: Readable) => {
        const chunks: unknown[] = [];
        stream.on('data', chunk => chunks.push(chunk));
        await once(stream, 'close');
        return chunks;
    };
    const sync = Readable.from([1, Promise.resolve(2)]);
    strictEqual(sync.read(), 1);
    deepStrictEqual(await collect(sync), [2]);

    const rawValue = Promise.resolve('raw');
    const values = [rawValue][Symbol.iterator]();
    let returnCalls = 0;
    const source: AsyncIterableIterator<Promise<string>> = {
        [Symbol.asyncIterator]() { return this; },
        async next() { return values.next(); },
        async return() {
            returnCalls++;
            return { done: true, value: undefined };
        },
    };
    const chunks = await collect(Readable.from(source));
    strictEqual(chunks.length, 1);
    strictEqual(chunks[0], rawValue);
    strictEqual(returnCalls, 1);
});

Deno.test('stream: Writable.end callback fires when already ended', async () => {
    const target = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    await new Promise<void>(resolve => target.end('data', resolve));
    const failure = await new Promise<NodeJS.ErrnoException>(resolve => target.end(resolve));
    strictEqual(failure.code, 'ERR_STREAM_ALREADY_FINISHED');
});

Deno.test('stream: default highWaterMark matches byte and object mode defaults', () => {
    const expectedByteMode = process.platform === 'win32' ? 16 * 1024 : 64 * 1024;
    strictEqual(getDefaultHighWaterMark(false), expectedByteMode);
    strictEqual(getDefaultHighWaterMark(true), 16);
    strictEqual(new Readable({ read() {} }).readableHighWaterMark, expectedByteMode);
    strictEqual(new Writable({ write(_c, _e, cb) { cb(); } }).writableHighWaterMark, expectedByteMode);
});

Deno.test('stream: setDefaultHighWaterMark affects newly constructed streams', () => {
    const previousByte = getDefaultHighWaterMark(false);
    const previousObject = getDefaultHighWaterMark(true);
    try {
        setDefaultHighWaterMark(false, 1024);
        setDefaultHighWaterMark(true, 2);
        strictEqual(getDefaultHighWaterMark(false), 1024);
        strictEqual(getDefaultHighWaterMark(true), 2);
        strictEqual(new Readable({ read() {} }).readableHighWaterMark, 1024);
        strictEqual(new Writable({ objectMode: true, write(_c, _e, cb) { cb(); } }).writableHighWaterMark, 2);
        throws(() => setDefaultHighWaterMark(false, -1), RangeError);
    } finally {
        setDefaultHighWaterMark(false, previousByte);
        setDefaultHighWaterMark(true, previousObject);
    }
});

Deno.test('stream: Readable.from propagates async iterable errors after yielded chunks', async () => {
    const r = Readable.from((async function* () {
        yield 'a';
        throw new Error('boom');
    })());

    const chunks: string[] = [];
    let err: Error | null = null;
    let errorEvents = 0;
    r.on('error', () => errorEvents++);
    try {
        for await (const chunk of r) chunks.push(String(chunk));
    } catch (e) {
        err = e as Error;
    }

    strictEqual(chunks.join(''), 'a');
    ok(err, 'iterator error must surface to the consumer');
    strictEqual(err!.message, 'boom');
    await nextTurn();
    strictEqual(errorEvents, 1, 'iterator error must be emitted exactly once');
});

Deno.test('stream: iteration reports an asynchronous cleanup failure after the last value', async () => {
    const failure = new Error('cleanup failed');
    const source = Object.assign([1][Symbol.iterator](), {
        async return(): Promise<never> { throw failure; },
    });
    const stream = Readable.from(source);
    const iterator = stream[Symbol.asyncIterator]();
    deepStrictEqual(await iterator.next(), { value: 1, done: false });
    await rejects(iterator.next(), (error: unknown) => error === failure);
    strictEqual(stream.closed, true);

    const original = new Error('original failure');
    for (const hookError of [null, failure]) {
        const readable = new Readable({
            read() { throw original; },
            destroy(_error, callback) { callback(hookError); },
        });
        await rejects(readable[Symbol.asyncIterator]().next(), (error: unknown) => error === (hookError ?? original));
        strictEqual(readable.errored, original);
    }
});

Deno.test('stream: async iterator does not retain an error listener after close', async () => {
    const readable = new Readable({ read() {} });
    const destroyError = new Error('destroyed');
    readable.on('error', () => {});
    const closed = new Promise<void>(resolve => readable.once('close', resolve));
    readable.destroy(destroyError);
    await closed;

    const listenerCount = readable.listenerCount('error');
    await readable[Symbol.asyncIterator]().next().then(
        () => { throw new Error('iterator next should reject'); },
        error => strictEqual(error, destroyError),
    );
    strictEqual(readable.listenerCount('error'), listenerCount);
});

for (const [name, outcome] of [
    ['throws into a pending iterator without waiting for next', 'pending'],
    ['throws into an iterator after next rejects', 'rejected'],
    ['does not rethrow a late next rejection after destroy', 'late-rejected'],
] as const) {
    Deno.test(`stream: Readable.from ${name}`, async () => {
        const calls: string[] = [];
        const nextStarted = Promise.withResolvers<void>();
        const next = Promise.withResolvers<IteratorResult<unknown>>();
        const iterator = {
            next(): Promise<IteratorResult<unknown>> {
                calls.push('next');
                nextStarted.resolve();
                return outcome === 'rejected' ? Promise.reject(new Error('next-failure')) : next.promise;
            },
            throw(error: Error): Promise<IteratorResult<unknown>> {
                calls.push(`throw:${error.message}`);
                return Promise.resolve({ done: true, value: undefined });
            },
            [Symbol.asyncIterator]() { return this; },
        } as AsyncIterable<unknown>;
        const readable = Readable.from(iterator);
        readable.on('error', () => {});
        const closed = new Promise<void>(resolve => readable.once('close', resolve));
        readable.resume();
        if (outcome !== 'rejected') {
            await nextStarted.promise;
            readable.destroy(new Error('stop'));
        }
        if (outcome === 'late-rejected') next.reject(new Error('late-next-failure'));
        await withTimeout(closed, 1000, 'destroy');
        deepStrictEqual(calls, ['next', outcome === 'rejected' ? 'throw:next-failure' : 'throw:stop']);
    });
}

Deno.test('stream: Readable.from waits for early-break iterator cleanup and emits its error', async () => {
    const events: string[] = [];
    const cleanupError = new Error('cleanup-failure');
    const readable = Readable.from((async function* () {
        try {
            yield 'value';
            await new Promise(resolve => setTimeout(resolve, 20));
            yield 'later';
        } finally {
            events.push('cleanup-start');
            await new Promise(resolve => setTimeout(resolve, 5));
            events.push('cleanup-end');
            throw cleanupError;
        }
    })());
    let emittedError: Error | null = null;
    readable.on('error', error => {
        emittedError = error as Error;
        events.push('error');
    });
    const closed = new Promise<void>(resolve => readable.once('close', () => {
        events.push('close');
        resolve();
    }));

    for await (const _chunk of readable) break;
    await closed;

    ok(emittedError, 'iterator cleanup rejection must be emitted');
    strictEqual(emittedError!.message, 'cleanup-failure');
    deepStrictEqual(events, ['cleanup-start', 'cleanup-end', 'error', 'close']);
});

Deno.test('stream: Readable.from preserves destroy hooks and combines cleanup errors', async () => {
    const events: string[] = [];
    const destroyError = new Error('destroy-reason');
    const hookError = new Error('hook-failure');
    const cleanupError = new Error('cleanup-failure');
    const readable = Readable.from((async function* () {
        try {
            yield 'value';
        } finally {
            events.push('cleanup-start');
            await new Promise(resolve => setTimeout(resolve, 5));
            events.push('cleanup-end');
            throw cleanupError;
        }
    })(), {
        destroy(error, callback) {
            events.push(`hook:${error?.message}`);
            callback(hookError);
        },
    });
    let emittedError: Error | null = null;
    readable.on('error', error => {
        emittedError = error as Error;
        events.push('error');
    });
    const closed = new Promise<void>(resolve => readable.once('close', () => {
        events.push('close');
        resolve();
    }));

    readable.once('data', () => readable.destroy(destroyError));
    await closed;

    ok(emittedError instanceof AggregateError, 'hook and cleanup errors must be combined');
    strictEqual(emittedError!.message, 'cleanup-failure');
    deepStrictEqual((emittedError as AggregateError).errors, [cleanupError, hookError]);
    deepStrictEqual(events, ['hook:destroy-reason', 'cleanup-start', 'cleanup-end', 'error', 'close']);
});

Deno.test('stream: unpipe releases one connection at a time on a shared destination', async () => {
    const first = new Readable({ read() {} });
    const second = new Readable({ read() {} });
    const output: string[] = [];
    const sink = new Writable({
        highWaterMark: 1,
        write(chunk, _encoding, callback) {
            output.push(String(chunk));
            callback();
        },
    });
    const events: string[] = [];
    const observe = (phase: string) => (source: Readable) => {
        const name = source === first ? 'first' : 'second';
        events.push(`${phase}:${name}:${source.listenerCount('data')}`);
    };
    sink.cork();
    sink.on('unpipe', observe('before'));
    first.pipe(sink);
    first.pipe(sink);
    second.pipe(sink);
    sink.on('unpipe', observe('after'));
    first.push('a');
    second.push('b');
    await nextTurn();
    first.unpipe(sink);
    strictEqual(sink.listenerCount('drain'), 2);
    first.unpipe();
    strictEqual(sink.listenerCount('drain'), 1);
    second.push('c');
    sink.uncork();
    await nextTurn();
    second.unpipe(sink);
    strictEqual(sink.listenerCount('drain'), 0);
    strictEqual(sink.listenerCount('error'), 0);
    deepStrictEqual(output, ['a', 'a', 'b', 'c']);
    deepStrictEqual(events, [
        'before:first:2', 'after:first:1',
        'before:first:1', 'after:first:0',
        'before:second:1', 'after:second:0',
    ]);
    first.destroy();
    second.destroy();
    sink.destroy();
});

Deno.test('stream: legacy pipe resumes on drain and releases both sides on premature close', async () => {
    const events: string[] = [];
    const source = Object.assign(new Stream(), {
        readable: true,
        pause() { events.push('pause'); },
        resume() { events.push('resume'); },
    });
    const sink = new Writable({
        highWaterMark: 1,
        writev(entries, callback) {
            for (const entry of entries) events.push(String(entry.chunk));
            callback();
        },
    });
    Object.defineProperty(sink, 'prependListener', { value: undefined });
    sink.on('finish', () => events.push('finish'));
    sink.on('close', () => events.push('close'));
    sink.cork();
    source.pipe(sink);
    source.emit('data', 'payload');
    sink.uncork();
    await nextTurn();
    source.emit('close');
    await nextTurn();
    deepStrictEqual(events, ['pause', 'payload', 'resume', 'close']);
    strictEqual(source.listenerCount('data'), 0);
    strictEqual(source.listenerCount('error'), 0);
    strictEqual(sink.listenerCount('drain'), 0);
    strictEqual(sink.listenerCount('error'), 0);
});

Deno.test('stream: each blocked pipe must drain or disconnect before reading resumes', async () => {
    for (const [release, expected] of [
        ['drain', []],
        ['unpipe', ['unpipe']],
        ['finish', ['finish', 'unpipe']],
        ['close', ['close', 'unpipe']],
        ['error', ['unpipe', 'error']],
    ] as const) {
        const source = new Readable({ objectMode: true, read() {} });
        const received: number[] = [];
        const events: string[] = [];
        const failure = new Error('write failed');
        const first = new Writable({
            objectMode: true,
            highWaterMark: 1,
            write(value, _encoding, callback) {
                received.push(value);
                callback();
            },
        });
        const second = new Writable({
            objectMode: true,
            highWaterMark: 1,
            autoDestroy: false,
            write(_value, _encoding, callback) {
                callback(release === 'error' ? failure : null);
            },
        });
        for (const name of ['finish', 'close', 'unpipe']) second.on(name, () => events.push(name));
        second.on('error', error => {
            strictEqual(error, failure);
            events.push('error');
        });
        first.cork();
        second.cork();
        source.pipe(first);
        source.pipe(second);
        source.push(1);
        source.push(2);
        await nextTurn();
        strictEqual(first.writableLength, 1);
        strictEqual(second.writableLength, 1);

        first.uncork();
        await nextTurn();
        deepStrictEqual(received, [1], release);
        strictEqual(second.writableLength, 1);
        strictEqual(source.readableLength, 1);

        if (release === 'unpipe') source.unpipe(second);
        else if (release === 'finish') second.end();
        else if (release === 'close') second.destroy();
        else second.uncork();
        await nextTurn();
        deepStrictEqual(received, [1, 2], release);
        deepStrictEqual(events, expected, release);
        source.destroy();
        first.destroy();
        second.destroy();
    }
});

Deno.test('stream: a new chunk replaces the previous set of blocked pipes', async () => {
    const source = new Readable({ read() {} });
    const pending: Array<() => void> = [];
    const first = new Writable({
        highWaterMark: 4,
        write(_chunk, _encoding, callback) { pending.push(callback); },
    });
    const second = new PassThrough({ highWaterMark: 1 });
    let output = '';
    second.on('data', chunk => { output += chunk; });
    first.write('pre');
    source.pipe(first);
    source.pipe(second);
    source.push('a');
    source.push('b');
    source.push('c');
    await nextTurn();
    strictEqual(output, 'a');
    strictEqual(first.writableLength, 4);

    pending.shift()!();
    second.cork();
    source.read(1);
    strictEqual(first.writableLength, 2);
    strictEqual(second.writableLength, 1);
    second.uncork();
    await nextTurn();
    strictEqual(output, 'abc');
    strictEqual(first.writableLength, 3);
    source.unpipe();
    while (pending.length) pending.shift()!();
    source.destroy();
    first.destroy();
    second.destroy();
});

Deno.test('stream: unpipe during write cannot block a surviving pipe or discard later data', async () => {
    const source = new PassThrough({ objectMode: true });
    const received: number[] = [];
    const removed = new Writable({
        objectMode: true,
        highWaterMark: 1,
        write(_value, _encoding, callback) {
            source.unpipe(this);
            setImmediate(callback);
        },
    });
    const remaining = new Writable({
        objectMode: true,
        write(value, _encoding, callback) {
            received.push(value);
            callback();
        },
    });
    source.pipe(removed);
    source.pipe(remaining);
    source.write(1);
    source.write(2);
    await nextTurn();
    deepStrictEqual(received, [1, 2]);
    remaining.end();
    await nextTurn();
    source.write(3);
    strictEqual(source.isPaused(), true);
    strictEqual(source.read(), 3);
    removed.destroy();
    source.destroy();
});

Deno.test('stream: synchronous destination write errors destroy only that pipe', async () => {
    const source = new Readable({ objectMode: true, read() {} });
    const bytes = new Writable();
    const events: string[] = [];
    bytes.on('unpipe', () => events.push('unpipe'));
    bytes.on('error', (error: NodeJS.ErrnoException) => {
        strictEqual(error.code, 'ERR_INVALID_ARG_TYPE');
        events.push('error');
    });
    bytes.on('close', () => events.push('close'));
    const failure = new Error('destination rejected object');
    const errors: Error[] = [];
    const rejected = new Writable({
        objectMode: true,
        autoDestroy: false,
        write() { throw failure; },
    });
    rejected.on('error', error => errors.push(error));
    const values: number[] = [];
    const surviving = new Writable({
        objectMode: true,
        highWaterMark: 1,
        write(value: number, _encoding, callback) {
            values.push(value);
            callback();
        },
    });

    surviving.cork();
    source.pipe(bytes);
    source.pipe(rejected);
    source.pipe(surviving);
    source.push(1);
    source.push(2);
    await nextTurn();

    deepStrictEqual(events, ['unpipe', 'error', 'close']);
    strictEqual(bytes.destroyed, true);
    strictEqual(errors.length, 1);
    strictEqual(errors[0], failure);
    strictEqual(rejected.destroyed, true);
    strictEqual(source.listenerCount('data'), 1);
    strictEqual(surviving.writableLength, 1);
    strictEqual(source.readableLength, 1);
    surviving.uncork();
    await nextTurn();
    deepStrictEqual(values, [1, 2]);

    source.destroy();
    surviving.destroy();
});

Deno.test('stream: destination errors unpipe across the process stream boundary', () => {
    const source = new Readable({ read() {} });
    const failure = new Error('destination failed');
    const errors: Error[] = [];
    const destination = process.stderr;
    const onError = (error: Error) => {
        strictEqual(source.listenerCount('data'), 0);
        errors.push(error);
    };
    destination.on('error', onError);
    try {
        source.pipe(destination, { end: false });
        destination.emit('error', failure);
        strictEqual(errors.length, 1);
        strictEqual(errors[0], failure);
    } finally {
        destination.removeListener('error', onError);
        source.destroy();
    }
});

Deno.test('stream: pipe does not swallow unhandled destination errors', async () => {
    for (const autoDestroy of [true, false]) {
        const source = new Readable({ read() {} });
        const destination = new Writable({ autoDestroy });
        const failure = new Error('unhandled destination error');
        source.pipe(destination);
        if (autoDestroy) {
            destination.emit('error', failure);
        } else {
            throws(() => destination.emit('error', failure), (error: unknown) => error === failure);
        }
        strictEqual(source.listenerCount('data'), 0);
        strictEqual(destination.listenerCount('error'), 0);
        strictEqual(destination.errored, failure);
        strictEqual(destination.destroyed, autoDestroy);
        strictEqual(destination.writable, false);
        const errors: Error[] = [];
        destination.on('error', error => errors.push(error));
        await nextTurn();
        deepStrictEqual(errors, autoDestroy ? [failure] : []);
        source.destroy();
        destination.destroy();
    }
});

Deno.test('stream: EOF can finish a corked pipe without waiting for drain', async () => {
    const source = new Readable({ objectMode: true, read() {} });
    const events: string[] = [];
    const sink = new Writable({
        objectMode: true,
        highWaterMark: 1,
        write(value, _encoding, callback) {
            events.push(value);
            callback();
        },
    });
    sink.cork();
    source.on('resume', () => events.push('resume'));
    sink.on('pipe', () => events.push('pipe'));
    sink.on('finish', () => events.push('finish'));
    sink.on('unpipe', () => events.push('unpipe'));
    sink.on('drain', () => events.push('drain'));
    source.pipe(sink);
    source.push('last');
    source.push(null);
    deepStrictEqual(events, ['pipe']);
    await nextTurn();
    deepStrictEqual(events, ['pipe', 'resume', 'last', 'finish', 'unpipe']);
    strictEqual(source.readableEnded, true);
    strictEqual(sink.listenerCount('drain'), 1);
});

Deno.test('stream: piping after EOF honors the end option even when close is pending', async () => {
    const source = new Readable({ read() { this.push(null); } });
    const sink = new Writable();
    const detached = new Writable();
    const open = new Writable();
    const events: string[] = [];
    for (const name of ['pipe', 'finish', 'unpipe']) sink.on(name, () => events.push(name));

    source.once('end', () => {
        process.nextTick(() => {
            source.pipe(sink);
            source.pipe(open, { end: false });
            source.pipe(detached);
            source.unpipe(detached);
        });
    });
    source.resume();
    await nextTurn();

    deepStrictEqual(events, ['pipe', 'finish', 'unpipe']);
    strictEqual(detached.writableFinished, true);
    strictEqual(open.writable, true);
    strictEqual(source.listenerCount('data'), 0);
    open.destroy();
});

Deno.test('stream: paused reads stop prefetching when the decoder needs more bytes', async () => {
    const chunks = [Buffer.from([0xe4]), Buffer.from([0xbd, 0xa0]), null];
    const source = new Readable({
        encoding: 'utf8',
        read() { this.push(chunks.shift()); },
    });
    source.pause();
    source.push('a');
    await nextTurn();
    strictEqual(chunks.length, 2);
    strictEqual(source.readableLength, 1);

    const sink = new PassThrough();
    let output = '';
    sink.on('data', chunk => { output += chunk; });
    source.pipe(sink);
    await nextTurn();
    strictEqual(sink.writableFinished, true);
    strictEqual(output, 'a你');
});

Deno.test('stream: paused flowing reads prefetch to the high water mark', async () => {
    let next = 1;
    const values: number[] = [];
    const source = new Readable({
        objectMode: true,
        highWaterMark: 4,
        read() {
            this.push(next <= 3 ? next++ : null);
        },
    });
    source.on('data', value => {
        values.push(value);
        if (value === 1) source.pause();
    });

    await nextTurn();
    strictEqual(source.readableLength, 2);
    strictEqual(source.readableFlowing, false);
    const ended = new Promise<void>(resolve => source.once('end', resolve));
    source.resume();
    await ended;
    deepStrictEqual(values, [1, 2, 3]);
});

Deno.test('stream: resume keeps readable-mode streams readable without data listeners', async () => {
    const pt = new PassThrough();
    const chunks: string[] = [];
    ok(pt.readable);
    ok(pt.writable);
    strictEqual(isReadable(pt), true);

    pt.on('readable', () => {
        let chunk;
        while ((chunk = pt.read()) !== null) {
            chunks.push(String(chunk));
        }
    });

    pt.resume();
    const ended = new Promise<void>((resolve) => pt.on('end', resolve));
    pt.end('abc');
    await ended;

    strictEqual(chunks.join(''), 'abc');
});

Deno.test('stream: sized reads cross chunks and unshift preserves unread bytes', () => {
    for (const Constructor of [Readable, Duplex]) {
        const source = new Constructor({ highWaterMark: 1, read() {} });
        const first = Buffer.from('ab');
        source.push(first);
        source.push(Buffer.from('cd'));
        source.push(Buffer.from('ef'));
        strictEqual(source.readableLength, 6);
        strictEqual(source.read(), first);
        strictEqual(source.readableLength, 4);
        source.unshift(first.subarray(1));
        strictEqual(String(source.read(2)), 'bc');
        strictEqual(source.readableLength, 3);
        strictEqual(String(source.read(3)), 'def');
        strictEqual(source.readableHighWaterMark, 4);
        strictEqual(source.readableLength, 0);
    }
});

Deno.test('stream upstream: encoding counts characters and flushes trailing input at EOF', () => {
    const readable = new Readable({ encoding: 'utf8', read() {} });
    readable.push(Buffer.from('你好'));
    strictEqual(readable.readableEncoding, 'utf8');
    strictEqual(readable.readableLength, 2);
    strictEqual(readable.read(1), '你');

    for (const late of [true, false]) {
        const source = new Readable({ read() {} });
        if (!late) source.setEncoding('utf8');
        source.push(Buffer.from('ab'));
        source.push(Buffer.from([0xe2]));
        strictEqual(String(source.read(2)), 'ab');
        source.push(null);
        if (late) source.setEncoding('utf8');
        strictEqual(source.readableLength, 1);
        strictEqual(source.read(), '�');
        strictEqual(source.read(), null);
    }
});

Deno.test('stream upstream: Writable validates chunks and counts queued bytes', () => {
    let finishWrite: (() => void) | undefined;
    const writable = new Writable({
        highWaterMark: 3,
        write(_chunk, _encoding, callback) {
            finishWrite = callback;
        },
    });

    strictEqual(writable.write('abc'), false);
    strictEqual(writable.writableLength, 3);
    finishWrite?.();
    strictEqual(writable.writableLength, 0);

    throws(
        () => writable.write({}),
        (error: unknown) => error instanceof TypeError && Reflect.get(error, 'code') === 'ERR_INVALID_ARG_TYPE',
    );
    const objectWritable = new Writable({ objectMode: true, write(_chunk, _encoding, callback) { callback(); } });
    throws(
        () => objectWritable.write(null),
        (error: unknown) => error instanceof TypeError && Reflect.get(error, 'code') === 'ERR_STREAM_NULL_VALUES',
    );

    const views = runInNewContext(`([
        new Uint8Array(new ArrayBuffer(6), 1, 3),
        new Uint16Array(new ArrayBuffer(8), 2, 2),
        new DataView(new ArrayBuffer(6), 1, 3),
    ])`) as ArrayBufferView[];
    if (typeof SharedArrayBuffer === 'function') {
        views.push(new Uint8Array(new SharedArrayBuffer(6), 1, 3));
    }
    const received: Buffer[] = [];
    const destination = new Writable({
        write(chunk, _encoding, callback) { received.push(chunk); callback(); },
    });
    try {
        for (const view of views) {
            const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
            bytes.fill(1);
            destination.write(view);
            const chunk = received.at(-1)!;
            strictEqual(chunk.buffer, view.buffer);
            strictEqual(chunk.byteOffset, view.byteOffset);
            strictEqual(chunk.byteLength, view.byteLength);
            bytes[0] = 2;
            strictEqual(chunk[0], 2);
        }
        strictEqual(received.length, views.length);
    } finally {
        destination.destroy();
    }
});

Deno.test("stream: 'readable' can prepend text without disturbing a split UTF-8 sequence", async () => {
    const source = new Readable({ encoding: 'utf8', read() {} });
    const chunks: string[] = [];
    const ended = once(source, 'end');
    source.on('readable', () => {
        let chunk: string | null;
        while ((chunk = source.read()) !== null) {
            if (chunk === 'abcd') {
                source.unshift(chunk.slice(2));
                chunk = chunk.slice(0, 2);
            }
            chunks.push(chunk);
        }
    });
    source.push('abcd');
    source.push(Buffer.from([0xe2]));
    await nextTurn();
    source.push(Buffer.from([0x82, 0xac]));
    await nextTurn();
    source.push(null);
    await withTimeout(ended, 3000, 'decoder EOF');
    deepStrictEqual(chunks, ['ab', 'cd', '€']);
    strictEqual(source.readableEnded, true);
    strictEqual(source.readableLength, 0);
});

Deno.test('stream: Duplex drains queued bytes after transport EOF', async () => {
    const source = new Duplex({ read() {} });
    source.push('buffered-payload');
    source.push(null);
    source.readable = false;
    await nextTurn();
    strictEqual(String(source.read()), 'buffered-payload');
    strictEqual(source.readableLength, 0);
});
