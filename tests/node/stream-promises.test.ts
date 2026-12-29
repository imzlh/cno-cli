import { rejects, strictEqual } from 'node:assert';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { PassThrough, Readable, Transform, Writable, promises as streamPromises } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { withTimeout } from '../_helpers/timeout';

Deno.test('stream.promises: pipeline writes all chunks through transform instances and factories', async () => {
    const createTransform = () => new Transform({
        transform(chunk, _encoding, callback) {
            callback(null, `${String(chunk).toUpperCase()}!`);
        },
    });
    for (const useFactory of [false, true]) {
        let out = '';
        await pipeline(
            Readable.from(['a', 'b']),
            useFactory ? createTransform : createTransform(),
            new Writable({
                write(chunk, _encoding, callback) {
                    out += String(chunk);
                    callback();
                },
            }),
        );

        strictEqual(out, 'A!B!');
    }
});

Deno.test('stream.promises: pipeline rejects on transform errors', async () => {
    const reason = new Error('transform-error');
    await rejects(pipeline(
        Readable.from(['x']),
        new Transform({
            transform(_chunk, _encoding, callback) {
                callback(reason);
            },
        }),
        new Writable({
            write(_chunk, _encoding, callback) {
                callback();
            },
        }),
    ), (error: unknown) => error === reason);
});

Deno.test('stream.promises: pipeline rejects invalid signals before connecting streams', async () => {
    for (const signal of [{ aborted: false, removeEventListener() {} }, { aborted: false, addEventListener() {} }]) {
        const source = Readable.from(['unexpected']);
        let writes = 0;
        const destination = new Writable({
            write(_chunk, _encoding, callback) { writes++; callback(); },
        });
        await rejects(pipeline(source, destination, { signal: signal as AbortSignal }), { code: 'ERR_INVALID_ARG_TYPE' });
        strictEqual(writes, 0);
        strictEqual(source.listenerCount('data'), 0);
        strictEqual(destination.listenerCount('drain'), 0);
    }
});

Deno.test('stream.promises: downstream write errors do not await an unfinished source iterator', async () => {
    const gate = new EventEmitter();
    const { signal } = new AbortController();
    let cleanups = 0;
    const source = Readable.from((async function* () {
        try {
            yield 'first';
            await once(gate, 'message');
            yield 'second';
        } finally {
            cleanups++;
        }
    })());
    const failure = new Error('write failed');
    const destination = new Writable({
        write(_chunk, _encoding, callback) { callback(failure); },
    });

    try {
        await rejects(withTimeout(pipeline(source, destination, { signal }), 1000),
            (error: unknown) => error === failure);
        strictEqual(gate.listenerCount('message'), 1);
        strictEqual(source.destroyed, true);
        strictEqual(source.listenerCount('data'), 0);
        strictEqual(source.listenerCount('end'), 0);
        strictEqual(source.listenerCount('close'), 0);
        strictEqual(destination.listenerCount('drain'), 0);
        strictEqual(getEventListeners(signal, 'abort').length, 0);
    } finally {
        gate.emit('message');
    }
    await withTimeout(new Promise<void>(resolve => source.once('close', resolve)), 1000);
    strictEqual(cleanups, 1);
});

Deno.test('stream.promises: generator transforms distinguish early return from external cancellation', async () => {
    let output = '';
    const input = Readable.from([1, 2]);
    await pipeline(
        input,
        async function* (source: AsyncIterable<unknown>) {
            strictEqual(source, input);
            for await (const value of source) {
                yield value;
                break;
            }
        },
        new Writable({
            objectMode: true,
            write(chunk, _encoding, callback) {
                output += String(chunk);
                callback();
            },
        }),
    );
    strictEqual(output, '1');

    const failure = Object.assign(new Error('external abort'), { name: 'AbortError', code: 'ABORT_ERR' });
    const pending = new Readable({ read() {} });
    const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const result = pipeline(pending, async function* (source: AsyncIterable<unknown>) {
        yield* source;
    }, destination, { end: false });
    pending.destroy(failure);
    await rejects(withTimeout(result, 1000), (error: unknown) => error === failure);
    strictEqual(destination.writable, true);
    destination.end();
});

Deno.test('stream.promises: function stages release unconsumed inputs', async () => {
    let destroyError: NodeJS.ErrnoException | null | undefined;
    let finishDestroy!: () => void;
    const source = new Readable({
        read() {},
        destroy(error, callback) {
            destroyError = error;
            finishDestroy = callback;
        },
    });
    strictEqual(await withTimeout(pipeline(source, async () => 'result'), 1000), 'result');
    strictEqual(source.destroyed, true);
    strictEqual(destroyError?.code, 'ERR_STREAM_DESTROYED');
    finishDestroy();

    const upstream = new Readable({ read() {} });
    const middle = new PassThrough();
    const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    await withTimeout(pipeline(upstream, middle, async function* () { yield 'result'; }, destination), 1000);
    strictEqual(upstream.destroyed, true);
    strictEqual(middle.destroyed, true);
    strictEqual(destination.writableFinished, true);
});

Deno.test('stream.promises: end:false finishes intermediate streams and keeps the destination reusable', async () => {
    let output = '';
    const destination = new Writable({
        write(chunk, _encoding, callback) {
            output += String(chunk);
            callback();
        },
    });
    const middle = new PassThrough();
    await withTimeout(pipeline(Readable.from(['first']), middle, destination, { end: false }), 1000);
    strictEqual(middle.writableFinished, true);
    strictEqual(destination.writable, true);
    await withTimeout(pipeline(Readable.from(['second']), destination, { end: true }), 1000);
    strictEqual(output, 'firstsecond');
    strictEqual(destination.writableFinished, true);
});

Deno.test('stream.promises: end:false preserves the destination on cleanup and abort errors', async () => {
    const failure = new Error('cleanup failed');
    const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const source = new Readable({
        read() { this.push(null); },
        destroy(_error, callback) { setImmediate(() => callback(failure)); },
    });
    await rejects(withTimeout(pipeline(source, new PassThrough(), destination, { end: false }), 1000),
        (error: unknown) => error === failure);
    strictEqual(destination.writable, true);

    const controller = new AbortController();
    const options = { end: false, signal: controller.signal };
    const pending = new Readable({
        emitClose: false,
        read() {},
        destroy(_error, callback) { setImmediate(() => callback()); },
    });
    const aborted = pipeline(pending, destination, options);
    controller.abort(failure);
    await rejects(withTimeout(aborted, 1000), { name: 'AbortError', code: 'ABORT_ERR', cause: failure });
    strictEqual(pending.destroyed, true);
    strictEqual(destination.writable, true);
    strictEqual(destination.listenerCount('drain'), 0);
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
    destination.end();
});

Deno.test('stream.promises: end:false distinguishes iterable write errors from a failed pipe', async () => {
    const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const controller = new AbortController();
    const options = { end: false, signal: controller.signal };
    await rejects(withTimeout(pipeline([1, 2, 3], destination, options), 1000), { code: 'ERR_INVALID_ARG_TYPE' });
    strictEqual(destination.writable, true);
    strictEqual(destination.listenerCount('drain'), 0);
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);

    const input = Readable.from([1, 2, 3]);
    await rejects(withTimeout(pipeline(input, destination, options), 1000), { code: 'ERR_INVALID_ARG_TYPE' });
    strictEqual(destination.destroyed, true);
    strictEqual(destination.writable, false);
    strictEqual(input.listenerCount('data'), 0);
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
});

Deno.test('stream.promises: pipeline and finished wait for writable cleanup after finish', async () => {
    const failure = new Error('destination cleanup failed');
    const destination = new Writable({
        write(_chunk, _encoding, callback) { callback(); },
        destroy(_error, callback) { setImmediate(() => callback(failure)); },
    });
    const results = [finished(destination), pipeline(Readable.from(['data']), destination)];
    await Promise.all(results.map(result => rejects(withTimeout(result, 1000),
        (error: unknown) => error === failure)));
    strictEqual(destination.writableFinished, true);
});

Deno.test('stream.promises: pipeline preserves failures when destroy only emits close', async () => {
    const failure = new Error('input failed');
    const cleanup = new Error('cleanup failed');
    for (const sourceFails of [true, false]) {
        for (const hookError of [null, cleanup, Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })]) {
            const source = new Readable({
                read() {
                    if (sourceFails) throw failure;
                    this.push('input');
                    this.push(null);
                },
                destroy(error, callback) { callback(error && hookError); },
            });
            const destination = new Writable({
                write(_chunk, _encoding, callback) { callback(failure); },
                destroy(_error, callback) { callback(hookError); },
            });
            await rejects(withTimeout(pipeline(source, destination), 1000, 'pipeline close'),
                (error: unknown) => error === (hookError ?? failure));
            strictEqual(destination.destroyed, true);
            strictEqual((sourceFails ? source : destination).errored, failure);
        }
    }
});

Deno.test('stream.promises: finished resolves for writable finish', async () => {
    const stream = new PassThrough();
    // finished() on a Duplex waits for BOTH sides by default, so an unread
    // readable half would keep the promise pending forever (verified against
    // Node v24). Scope the wait to the writable side.
    const done = finished(stream, { readable: false });
    stream.end('payload');
    await done;
});

Deno.test('stream.promises: finished rejects on stream error', async () => {
    const stream = new PassThrough();
    const reason = new Error('finish-error');
    const rejected = rejects(finished(stream), (error: unknown) => error === reason);
    stream.destroy(reason);
    await rejected;
});

Deno.test('stream.promises: finished supports Web ReadableStream through both imports', async () => {
    for (const finish of [finished, streamPromises.finished]) {
        const stream = new ReadableStream<string>({
            start(controller) {
                controller.enqueue('asd');
                controller.close();
            },
        });
        const done = finish(stream as unknown as NodeJS.ReadableStream);
        let out = '';
        for await (const chunk of stream) out += chunk;
        strictEqual(out, 'asd');
        await done;
    }
});

Deno.test('stream.promises: Web finished cancels only its own wait and preserves stream errors', async () => {
    const failure = new Error('stream failed');
    const controller = new AbortController();
    const stream = new WritableStream();
    const cancelled = finished(stream, { signal: controller.signal });
    const remaining = finished(stream, { error: false });
    controller.abort(failure);
    await rejects(withTimeout(cancelled, 1000), { code: 'ABORT_ERR', cause: failure });
    strictEqual(stream.locked, false);
    const observed = rejects(withTimeout(remaining, 1000), (error: unknown) => error === failure);
    await stream.abort(failure);
    await observed;

    const closed = new ReadableStream({ start(control) { control.close(); } });
    await rejects(finished(closed, { signal: controller.signal }), { code: 'ABORT_ERR', cause: failure });
});
