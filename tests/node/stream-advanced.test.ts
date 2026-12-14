import { deepStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';
import { once } from 'node:events';
import { Readable, Writable, Duplex, Transform, PassThrough, pipeline, compose, getDefaultHighWaterMark, setDefaultHighWaterMark, isDisturbed, isReadable } from 'node:stream';
import { collectOutput } from '../_helpers/node-stream';

// --- 1. isDisturbed reflects consumption state --------------------------------

Deno.test('stream: isDisturbed false before consumption, true after data', async () => {
    const r = new Readable({ read() { this.push('x'); this.push(null); } });
    ok(!isDisturbed(r), 'fresh readable is not disturbed');
    await new Promise<void>((resolve) => r.on('data', () => resolve()));
    ok(isDisturbed(r), 'readable is disturbed after data event');
});

// --- 2. isReadable true only while not ended --------------------------------

Deno.test('stream: isReadable true while open, false after null push', async () => {
    const r = new Readable({ read() { this.push('a'); this.push(null); } });
    ok(isReadable(r), 'readable before end');
    r.resume();
    await new Promise<void>((resolve) => r.on('end', () => resolve()));
    ok(!isReadable(r), 'readable after end is not readable');
});

// --- 3. compose chains two transforms --------------------------------------

Deno.test('stream: compose chains transforms and preserves their trailing flush output', async () => {
    const upper = new Transform({
        transform(chunk: Buffer, _e, cb) { cb(null, Buffer.from(chunk.toString().toUpperCase())); },
    });
    const bang = new Transform({
        transform(chunk: Buffer, _e, cb) { cb(null, Buffer.from(chunk.toString() + '!')); },
        flush(callback) { callback(null, '?'); },
    });
    const combined = compose(upper, bang);
    const output = collectOutput(combined, upper, bang);
    combined.write('hi');
    combined.end();
    strictEqual((await output).toString(), 'HI!?');
});

Deno.test('stream: compose requires at least two streams', () => {
    throws(() => compose(new PassThrough()));
});

// --- 4. pipeline with async callback rejects on dest error -----------------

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
            await new Promise(resolve => setImmediate(resolve));
            strictEqual(stream.errored, failure);
            deepStrictEqual(events, pending
                ? ['write', 'final', 'end', 'destroy:stream failed', 'error', 'close']
                : ['final', 'destroy:stream failed', ...(hookError ? ['error'] : []), 'close', 'end']);
        }
    }
});

// --- 5. Readable.from yields chunks ----------------------------------------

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
    const calls: string[] = [];
    const w = new Writable({ write(_c, _e, cb) { cb(); } });
    w.end('data', () => calls.push('first'));
    await new Promise((r) => setTimeout(r, 20));
    w.end(() => calls.push('second'));
    await new Promise((r) => setTimeout(r, 20));
    strictEqual(calls.join(','), 'first,second');
});

// --- 9. getDefaultHighWaterMark follows upstream defaults -----------------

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

// --- 11. Readable.from async iterable surfaces iterator errors -------------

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
    await new Promise(resolve => setTimeout(resolve, 0));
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
        await Promise.race([
            closed,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('destroy timed out')), 1000)),
        ]);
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

// --- 12. unpipe emits on the destination with the original source ---------

Deno.test('stream: unpipe emits on the destination with the original source', () => {
    const src = Readable.from(['x']);
    const dst = new PassThrough();
    const seen: unknown[] = [];

    dst.on('unpipe', stream => seen.push(stream));
    src.pipe(dst);
    src.unpipe(dst);

    strictEqual(seen.length, 1);
    strictEqual(seen[0], src);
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

Deno.test('stream: unshift prepends data for readable and duplex streams', () => {
    for (const source of [
        new Readable({ read() {} }),
        new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } }),
    ]) {
        source.push(Buffer.from('b'));
        source.unshift(Buffer.from('a'));
        strictEqual(String(source.read(1)), 'a');
        strictEqual(String(source.read(1)), 'b');
    }
});

Deno.test('stream upstream: read size and readableLength use bytes, not chunk count', () => {
    const readable = new Readable({ read() {} });
    readable.push(Buffer.from('abc'));
    readable.push(Buffer.from('def'));
    readable.push(null);

    strictEqual(readable.readableLength, 6);
    strictEqual(String(readable.read(2)), 'ab');
    strictEqual(readable.readableLength, 4);
    strictEqual(String(readable.read(3)), 'cde');
    strictEqual(readable.readableLength, 1);
    strictEqual(String(readable.read()), 'f');
});

Deno.test('stream upstream: encoding counts characters and flushes trailing input at EOF', () => {
    const readable = new Readable({ encoding: 'utf8', read() {} });
    readable.push(Buffer.from('你好'));
    strictEqual(readable.readableEncoding, 'utf8');
    strictEqual(readable.readableLength, 2);
    strictEqual(readable.read(1), '你');

    const trailing = new Readable({ read() {} });
    trailing.setEncoding('utf8');
    trailing.push(Buffer.from([0xe2]));
    trailing.push(null);
    strictEqual(trailing.readableLength, 1);
    strictEqual(trailing.read(), '�');
    strictEqual(trailing.read(), null);

    const lateEncoding = new Readable({ read() {} });
    lateEncoding.push(Buffer.from([0xe2]));
    lateEncoding.push(null);
    lateEncoding.setEncoding('utf8');
    strictEqual(lateEncoding.read(), '�');
    strictEqual(lateEncoding.read(), null);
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
});

// --- 'readable' + read() scheduling ----------------------------------------

Deno.test("stream: setEncoding + 'readable' listener still reaches 'end'", async () => {
    // push(null) on a decoder-backed stream skipped the EOF 'readable' emit, so
    // nothing re-entered read() to drain the buffer and 'end' never fired.
    const r = new Readable({ read() {} });
    r.setEncoding('utf8');
    let body = '';
    r.on('readable', () => {
        let chunk: unknown;
        while ((chunk = r.read()) !== null) body += chunk as string;
    });

    const euro = Buffer.from('€');
    const ended = new Promise<void>((resolve, reject) => {
        r.on('end', () => resolve());
        setTimeout(() => reject(new Error(`'end' never fired; body=${JSON.stringify(body)}`)), 3000);
    });
    // Split a multi-byte character across two pushes so the decoder holds a
    // partial sequence and decoder.end() yields no trailing chunk.
    setTimeout(() => r.push(euro.subarray(0, 1)), 5);
    setTimeout(() => r.push(euro.subarray(1)), 10);
    setTimeout(() => r.push(null), 15);

    await ended;
    strictEqual(body, '€');
    strictEqual(r.readableEnded, true);
    strictEqual(r.readableLength, 0);
});

Deno.test("stream: unshift() from a 'readable' handler preserves chunk order", async () => {
    // A synchronous 'readable' emit from unshift() re-entered the handler, which
    // appended the unshifted bytes before the ones the outer loop already held.
    const r = new Readable({ read() {} });
    let body = '';
    let pushedBack = false;
    r.on('readable', () => {
        let chunk: unknown;
        while ((chunk = r.read()) !== null) {
            const buf = chunk as Buffer;
            if (!pushedBack && buf.toString() === 'abcd') {
                pushedBack = true;
                r.unshift(buf.subarray(2));
                body += 'ab';
                continue;
            }
            body += buf.toString();
        }
    });

    const ended = new Promise<void>((resolve) => r.on('end', () => resolve()));
    setTimeout(() => r.push('abcd'), 5);
    setTimeout(() => r.push('ef'), 10);
    setTimeout(() => r.push(null), 15);

    await ended;
    strictEqual(body, 'abcdef');
});

Deno.test("stream: Duplex read() still drains buffered data after 'readable' returns", async () => {
    // Duplex.read() must not gate on the public `readable` flag: net's EOF
    // handler clears it right after push(null) while chunks are still buffered,
    // so a consumer reading on a later macrotask got null and lost the body.
    const d = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
    d.push('buffered-payload');
    d.push(null);
    // Reproduce what net.Socket does at EOF.
    d.readable = false;

    let seen = '';
    await new Promise<void>((resolve) => {
        setTimeout(() => {
            let chunk: unknown;
            while ((chunk = d.read()) !== null) seen += (chunk as Buffer).toString();
            resolve();
        }, 20);
    });
    strictEqual(seen, 'buffered-payload');
    strictEqual(d.readableLength, 0);
});
