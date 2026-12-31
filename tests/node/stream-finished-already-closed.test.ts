import { rejects, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { Duplex, Readable, Writable, finished as finishedCb } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { withTimeout } from '../_helpers/timeout';

const prematureClose = { code: 'ERR_STREAM_PREMATURE_CLOSE' };
const sink = () => new Writable({ write(_chunk, _encoding, done) { done(); } });

Deno.test('finished: already-destroyed streams honor options and callback completion', async () => {
    const writer = sink();
    for (const stream of [writer, new Readable(), new Duplex()]) {
        const closed = once(stream, 'close');
        stream.destroy();
        await withTimeout(closed);
        await rejects(withTimeout(finished(stream)), prematureClose, stream.constructor.name);
    }
    await rejects(withTimeout(finished(writer, { error: false })), prematureClose);
    await rejects(withTimeout(new Promise<void>((resolve, reject) => {
        finishedCb(writer, error => error ? reject(error) : resolve());
    })), prematureClose);
    await withTimeout(finished(writer, { writable: false }));
});

Deno.test('finished: destruction preserves the same error for current and late waiters', async () => {
    const writer = sink();
    const failure = new Error('boom');
    const closed = new Promise<void>(resolve => writer.once('close', resolve));
    const pending = rejects(finished(writer), error => error === failure);
    writer.destroy(failure);
    await withTimeout(Promise.all([pending, closed]));
    await rejects(withTimeout(finished(writer)), error => error === failure);
});

Deno.test('finished: emitClose:false still settles once closed', async () => {
    const writer = new Writable({ emitClose: false });
    let emitted = false;
    writer.on('close', () => { emitted = true; });
    writer.destroy();
    await nextTurn();
    strictEqual(writer.closed, true);
    strictEqual(emitted, false);
    await rejects(withTimeout(finished(writer)), prematureClose);
});

Deno.test('finished: an idle writable waits for end and resolves even after close', async () => {
    const writer = sink();
    const pending = finished(writer);
    strictEqual(await Promise.race([pending, nextTurn('pending')]), 'pending');
    const closed = once(writer, 'close');
    writer.end('x');
    await withTimeout(Promise.all([pending, closed]));
    await withTimeout(finished(writer));
});

Deno.test('pipeline: already-destroyed sources and destinations reject with distinct errors', async () => {
    const source = new Readable({ read() {} });
    const destination = sink();
    const closed = Promise.all([once(source, 'close'), once(destination, 'close')]);
    source.destroy();
    destination.destroy();
    await withTimeout(closed);
    await rejects(withTimeout(pipeline(Readable.from(['a']), destination)), { code: 'ERR_STREAM_UNABLE_TO_PIPE' });
    await rejects(withTimeout(pipeline(source, sink())), prematureClose);
});

Deno.test('finished and pipeline: source already consumed to EOF resolves', async () => {
    const source = Readable.from(['a', 'b']);
    const closed = once(source, 'close');
    await withTimeout(Promise.all([Array.fromAsync(source), closed]));
    await withTimeout(finished(source));
    const destination = sink();
    await withTimeout(pipeline(source, destination));
    strictEqual(destination.writableFinished, true);
});
