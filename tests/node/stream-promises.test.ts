import { rejects, strictEqual } from 'node:assert';
import { PassThrough, Readable, Transform, Writable, promises as streamPromises } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';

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

Deno.test('stream.promises: finished resolves for writable finish', async () => {
    const stream = new PassThrough();
    // finished() on a Duplex waits for BOTH sides by default, so an unread
    // readable half would keep the promise pending forever (verified against
    // Node v24). Scope the wait to the writable side.
    const done = finished(stream, { readable: false });
    stream.end('payload');
    await done;

    // Consuming the readable half settles the default (both-sides) form too.
    const both = new PassThrough();
    const doneBoth = finished(both);
    both.end('payload');
    both.resume();
    await doneBoth;
});

Deno.test('stream.promises: finished rejects on stream error', async () => {
    const stream = new PassThrough();
    const reason = new Error('finish-error');
    const rejected = rejects(finished(stream), (error: unknown) => error === reason);
    stream.destroy(reason);
    await rejected;
});

Deno.test('stream.promises: finished rejects when AbortSignal aborts', async () => {
    const controller = new AbortController();
    const rejected = rejects(finished(new PassThrough(), { signal: controller.signal }),
        (error: unknown) => error instanceof Error && error.message.includes('aborted'));
    controller.abort();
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
