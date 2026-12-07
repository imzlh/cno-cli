import { rejects, strictEqual } from 'node:assert';
import { Duplex, Readable, Writable, finished as finishedCb } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { withTimeout } from '../_helpers/timeout';

// `finished()` used to register 'close'/'end'/'finish'/'error' listeners and then
// wait, with no synchronous already-closed check. Attached to a stream that had
// already closed, every one of those events had fired before the listener
// existed, so it never settled — an unconditional hang for anything awaiting
// finished()/pipeline() on a stream that may already be done.
//
// Every await here is bounded so a re-introduced hang fails as a definite
// failure instead of stalling the suite. Expectations are node v24.18.0's
// measured answers.

const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

const mkW = () => new Writable({ write(_c, _e, cb) { cb(); } });
const mkR = () => new Readable({ read() {} });

// ── must REJECT ───────────────────────────────────────────────────────────────

Deno.test('finished: already-destroyed streams honor options and callback completion', async () => {
    const factories = {
        writable: mkW,
        readable: mkR,
        duplex: () => new Duplex({ read() {}, write(_c, _e, cb) { cb(); } }),
    };
    for (const [name, create] of Object.entries(factories)) {
        const stream = create();
        stream.destroy();
        await tick();
        await rejects(withTimeout(finished(stream), 3000, `destroyed ${name}`), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
        if (name === 'writable') {
            await rejects(withTimeout(finished(stream, { error: false }), 3000, '{error:false} destroyed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
            await rejects(withTimeout(new Promise<void>((resolve, reject) => {
                finishedCb(stream, (err) => (err ? reject(err) : resolve()));
            }), 3000, 'callback form'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
            await withTimeout(finished(stream, { writable: false }), 3000, '{writable:false}');
        }
    }
});

Deno.test('finished: destroyed with an error rejects that error, not premature-close', async () => {
    const w = mkW();
    w.on('error', () => {});
    w.destroy(new Error('boom'));
    await tick();
    await rejects(withTimeout(finished(w), 3000, 'destroyed with error'), { message: 'boom' });
});

Deno.test('finished: emitClose:false still settles once closed', async () => {
    // 'close' never fires in this shape, so a fix that only listened for 'close'
    // would still hang here. `closed` is set regardless, which is why it is the gate.
    const w = new Writable({ write(_c, _e, cb) { cb(); }, emitClose: false });
    w.destroy();
    await tick();
    await rejects(withTimeout(finished(w), 3000, 'emitClose:false'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
});

// ── must RESOLVE (getting these backwards turns a hang into a wrong answer) ────

Deno.test('finished: cleanly ended writable resolves', async () => {
    const w = mkW();
    w.end('x');
    await new Promise<void>((r) => w.on('close', () => r()));
    await tick();
    await withTimeout(finished(w), 3000, 'cleanly ended writable');
});

// ── must NOT settle: an open stream still has to wait ─────────────────────────

Deno.test('finished: open idle stream does not settle early', async () => {
    const w = mkW();
    const outcome = await Promise.race([
        finished(w).then(() => 'RESOLVED', () => 'REJECTED'),
        tick(300).then(() => 'TIMED_OUT'),
    ]);
    strictEqual(outcome, 'TIMED_OUT', 'an open stream must keep waiting, not settle');
    w.destroy();
});

// ── pipeline() shares the machinery ───────────────────────────────────────────

Deno.test('pipeline: already-destroyed destination rejects ERR_STREAM_UNABLE_TO_PIPE', async () => {
    const src = Readable.from(['a']);
    const dst = mkW();
    dst.on('error', () => {});
    dst.destroy();
    await tick();
    await rejects(withTimeout(pipeline(src, dst), 3000, 'destroyed dest'), { code: 'ERR_STREAM_UNABLE_TO_PIPE' });
});

Deno.test('pipeline: already-destroyed source rejects ERR_STREAM_PREMATURE_CLOSE', async () => {
    const src = mkR();
    src.on('error', () => {});
    src.destroy();
    await tick();
    await rejects(withTimeout(pipeline(src, mkW()), 3000, 'destroyed src'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
});

Deno.test('finished and pipeline: source already consumed to EOF resolves', async () => {
    // A cleanly EOF-consumed source is not an error: node ends the destination,
    // so the pipeline completes. pipe() has to end a destination whose source
    // already emitted 'end' before the pipe existed.
    const src = Readable.from(['a', 'b']);
    for await (const _chunk of src) { /* drain */ }
    await tick();
    await withTimeout(finished(src), 3000, 'EOF readable');
    await withTimeout(pipeline(src, mkW()), 3000, 'EOF-consumed source');
});
