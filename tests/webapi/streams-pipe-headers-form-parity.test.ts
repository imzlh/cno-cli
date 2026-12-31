import { strictEqual, deepStrictEqual, ok, rejects, throws } from 'node:assert';
import { concatBytes } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function source(length: number, cancel?: (reason: unknown) => void) {
    let index = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index === length) controller.close();
            else controller.enqueue(Uint8Array.of(65 + index++));
        },
        cancel,
    });
}

for (const preventAbort of [false, true]) {
    Deno.test(`pipeTo: a pull error rejects (preventAbort=${preventAbort})`, async () => {
        const reason = new Error('srcerr');
        let index = 0;
        let aborted: unknown;
        const readable = new ReadableStream({
            pull(controller) {
                if (index < 2) controller.enqueue(index++);
                else controller.error(reason);
            },
        });
        const sink = new WritableStream({ abort(error) { aborted = error; } });
        await rejects(readable.pipeTo(sink, preventAbort ? { preventAbort } : undefined), error => error === reason);
        strictEqual(aborted, preventAbort ? undefined : reason);
    });
}

Deno.test('pipeTo: abort timing preserves reasons and releases both ends', async () => {
    for (const [phase, reason] of [
        ['before', undefined], ['write', undefined], ['closed', 'pre'], ['read', new Error('mid')],
    ] as const) {
        const controller = new AbortController();
        const { signal } = controller;
        const pulling = Promise.withResolvers<void>();
        const writes: number[] = [];
        let aborted: unknown;
        let cancelled: unknown;
        const cancel = (value: unknown) => { cancelled = value; };
        const readable = phase === 'read'
            ? new ReadableStream<Uint8Array>({ pull() { pulling.resolve(); }, cancel }, { highWaterMark: 0 })
            : phase === 'closed'
                ? new ReadableStream<Uint8Array>({ start(value) { value.enqueue(Uint8Array.of(97)); value.close(); }, cancel })
                : source(3, cancel);
        const sink = new WritableStream<Uint8Array>({
            write(chunk) { writes.push(chunk[0]); controller.abort(reason); },
            abort(reason) { aborted = reason; },
        });
        if (phase === 'before' || phase === 'closed') controller.abort(reason);
        const piped = rejects(readable.pipeTo(sink, { signal }), error => error === signal.reason);
        if (phase === 'read') {
            await withTimeout(pulling.promise, 1000, 'pending pipe read');
            controller.abort(reason);
        }
        await withTimeout(piped, 1000, `${phase} abort`);
        if (reason === undefined) strictEqual(signal.reason.name, 'AbortError');
        else strictEqual(signal.reason, reason);
        deepStrictEqual(writes, phase === 'write' ? [65] : []);
        strictEqual(aborted, signal.reason);
        strictEqual(cancelled, signal.reason);
        ok(!readable.locked && !sink.locked);
    }
});

Deno.test('pipeThrough: transform then flush, in that order', async () => {
    const order: string[] = [];
    const ts = new TransformStream<Uint8Array, Uint8Array>({
        transform(ch, ctl) { order.push('t'); ctl.enqueue(ch); },
        flush(ctl) { order.push('flush'); ctl.enqueue(new Uint8Array([90])); },
    });
    const out: string[] = [];
    for await (const chunk of source(3).pipeThrough(ts)) out.push(String.fromCharCode(chunk[0]));
    strictEqual(order.join(','), 't,t,t,flush');
    strictEqual(out.join(''), 'ABCZ', 'flush output must come last');
});

for (const preventCancel of [false, true]) {
    Deno.test(`for await: break releases the lock (preventCancel=${preventCancel})`, async () => {
        let cancelled = false;
        const readable = source(5, () => { cancelled = true; });
        const out: number[] = [];
        for await (const chunk of preventCancel ? readable.values({ preventCancel }) : readable) {
            out.push(chunk[0]);
            if (out.length === 3) break;
        }
        deepStrictEqual(out, [65, 66, 67]);
        strictEqual(readable.locked, false);
        strictEqual(cancelled, !preventCancel);
        const remaining = await Array.fromAsync(readable, chunk => chunk[0]);
        deepStrictEqual(remaining, preventCancel ? [68, 69] : []);
    });
}

Deno.test('for await: a second concurrent iteration throws TypeError', async () => {
    const readable = source(3);
    const first = Array.fromAsync(readable, chunk => chunk[0]);
    await rejects(Array.fromAsync(readable), TypeError);
    deepStrictEqual(await first, [65, 66, 67]);
});

Deno.test('ReadableStream: desiredSize goes negative past the highWaterMark', () => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    new ReadableStream<Uint8Array>({ start(c) { ctl = c; } }, { highWaterMark: 2 });
    const seen = [ctl.desiredSize];
    for (let k = 0; k < 4; k++) { ctl.enqueue(new Uint8Array([k])); seen.push(ctl.desiredSize); }
    deepStrictEqual(seen, [2, 1, 0, -1, -2]);
});

Deno.test({ name: 'WritableStream: backpressure drives desiredSize and ready', timeout: 3000 }, async () => {
    const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const writer = new WritableStream<number>({
        write(index) { return gates[index].promise; },
    }, { highWaterMark: 2 }).getWriter();
    const sizes = [writer.desiredSize];
    const writes = gates.map((_, index) => {
        const write = writer.write(index);
        sizes.push(writer.desiredSize);
        return write;
    });
    deepStrictEqual(sizes, [2, 1, 0, -1]);
    let ready = false;
    const drained = writer.ready.then(() => { ready = true; });
    gates[0].resolve();
    await writes[0];
    strictEqual(writer.desiredSize, 0);
    strictEqual(ready, false, 'ready must stay pending at the highWaterMark');
    gates[1].resolve();
    await drained;
    strictEqual(writer.desiredSize, 1);
    gates[2].resolve();
    await Promise.all(writes);
    await writer.close();
});

Deno.test('WritableStream: a rejecting sink rejects write and closed', async () => {
    const ws = new WritableStream<Uint8Array>({ write() { return Promise.reject(new Error('sinkrej')); } });
    const w = ws.getWriter();
    const closed = rejects(w.closed, { message: 'sinkrej' });
    await rejects(() => w.write(new Uint8Array([1])), /sinkrej/);
    await closed;
});

Deno.test('Headers: lookups and delete are case-insensitive', () => {
    const headers = new Headers({ 'Content-Type': 'text/plain', 'X-Custom': 'v1', Accept: '*/*' });
    for (const key of ['content-type', 'CONTENT-TYPE', 'Content-Type']) strictEqual(headers.get(key), 'text/plain');
    ok(headers.has('x-CUSTOM'));
    headers.delete('X-CUSTOM');
    ok(!headers.has('x-custom'));
    const entries: string[] = [];
    headers.forEach((value, key) => entries.push(`${key}=${value}`));
    deepStrictEqual(entries, ['accept=*/*', 'content-type=text/plain']);
});

Deno.test('Headers: invalid names and values throw TypeError', () => {
    const h = new Headers();
    throws(() => h.set('bad name', 'v'), TypeError, 'space in name');
    throws(() => h.set('', 'v'), TypeError, 'empty name');
    throws(() => h.set('tab\tname', 'v'), TypeError, 'tab in name');
    throws(() => h.set('ok', 'bad\nvalue'), TypeError, 'newline in value');
});

Deno.test('Headers: values are trimmed and coerced to string', () => {
    const h = new Headers();
    h.set('x-sp', '   padded   ');
    h.set('x-num', 42 as unknown as string);
    strictEqual(h.get('x-sp'), 'padded', 'surrounding whitespace stripped');
    strictEqual(h.get('x-num'), '42');
});

Deno.test('Blob: slice clamps negative and out-of-range indices', async () => {
    const b = new Blob(['ABCDEFGHIJ']);
    const cases: Array<[number[], string]> = [
        [[2, 5], 'CDE'], [[-3], 'HIJ'], [[-3, -1], 'HI'], [[0, -2], 'ABCDEFGH'],
        [[5, 2], ''], [[100, 200], ''], [[-100, 100], 'ABCDEFGHIJ'],
        [[3], 'DEFGHIJ'], [[0, 0], ''], [[7, 7], ''],
    ];
    for (const [args, expect] of cases) {
        strictEqual(await b.slice(...args).text(), expect, `slice(${args.join(',')})`);
    }
    strictEqual(await b.slice().text(), 'ABCDEFGHIJ', 'slice() with no args');
});

Deno.test('Blob: slice crosses string parts and validates an explicit contentType', async () => {
    const b = new Blob(['Deno', 'Foo'], { type: 'text/plain' });
    const s = b.slice(-5, -2, 'Text/HTML');
    strictEqual(s.size, 3);
    strictEqual(s.type, 'text/html');
    strictEqual(b.type, 'text/plain', 'parent type unchanged');
    strictEqual(await s.text(), 'noF');
    strictEqual(b.slice(0, 1, 'text/plain\nbad').type, '');
});

Deno.test('Blob: type normalisation and stream/arrayBuffer/bytes/text agree', async () => {
    const b = new Blob(['xy', 'z', new Uint8Array([0x21])], { type: 'Text/Plain; Charset=UTF-8' });
    strictEqual(b.size, 4);
    strictEqual(b.type, 'text/plain; charset=utf-8', 'type must be lowercased');
    const ab = new Uint8Array(await b.arrayBuffer());
    const by = await b.bytes();
    ok(by instanceof Uint8Array, 'bytes() must return a Uint8Array');
    const parts: Uint8Array[] = [];
    for await (const ch of b.stream()) parts.push(ch);
    const st = concatBytes(parts);
    deepStrictEqual(ab, st, 'arrayBuffer and stream must agree');
    deepStrictEqual(ab, by, 'arrayBuffer and bytes must agree');
    strictEqual(new TextDecoder().decode(ab), 'xyz!');
    strictEqual(await b.text(), 'xyz!');
});

Deno.test('Blob: nested blobs and mixed part types concatenate', async () => {
    const inner = new Blob(['inner']);
    const b = new Blob(['a', inner, new Uint8Array([66]), new ArrayBuffer(2)]);
    strictEqual(b.size, 1 + 5 + 1 + 2);
    const got = new Uint8Array(await b.arrayBuffer());
    deepStrictEqual(got, new Uint8Array([0x61, 0x69, 0x6e, 0x6e, 0x65, 0x72, 0x42, 0, 0]));
});

Deno.test('FormData: a File entry round-trips through Response as a File', async () => {
    const fd = new FormData();
    fd.append('name', 'Ada');
    fd.append('num', '42');
    fd.append('file', new File(['FILEBYTES'], 'f.bin', { type: 'application/octet-stream' }));
    const back = await new Response(fd).formData();
    strictEqual(back.get('name'), 'Ada');
    strictEqual(back.get('num'), '42');
    const f = back.get('file');
    ok(f instanceof File, 'file entry must come back as a File');
    strictEqual(f.name, 'f.bin');
    strictEqual(f.type, 'application/octet-stream');
    strictEqual(await f.text(), 'FILEBYTES');
});

Deno.test('FormData: multipart names and filenames cannot inject part headers', async () => {
    const fd = new FormData();
    fd.append('field"\r\nX-Name: injected', new Blob(['payload']), 'file"\r\nX-File: injected.txt');
    fd.append('cr\rlf\n', 'v');
    const raw = await new Response(fd).text();
    ok(raw.includes('name="cr%0D%0Alf%0D%0A"'));
    ok(raw.includes('name="field%22%0D%0AX-Name: injected"'));
    ok(raw.includes('filename="file%22%0D%0AX-File: injected.txt"'));
    strictEqual(raw.includes('\r\nX-Name:'), false, 'field name must not create a header line');
    strictEqual(raw.includes('\r\nX-File:'), false, 'filename must not create a header line');
    const headers = raw.split('\r\n\r\n', 1)[0].split('\r\n').slice(1);
    deepStrictEqual(headers.map(line => line.split(':', 1)[0]), ['Content-Disposition', 'Content-Type']);
});

Deno.test('FormData: duplicate keys survive a multipart round-trip', async () => {
    const fd = new FormData();
    fd.append('dup', 'one'); fd.append('dup', 'two'); fd.append('dup', 'three');
    const back = await new Response(fd).formData();
    deepStrictEqual(back.getAll('dup'), ['one', 'two', 'three']);
});

Deno.test('FormData: urlencoded bodies decode through formData()', async () => {
    const r = new Response('a=1&b=two+words&c=%C3%A9', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const back = await r.formData();
    strictEqual(back.get('a'), '1');
    strictEqual(back.get('b'), 'two words', '+ must decode to a space');
    strictEqual(back.get('c'), 'é', 'percent-encoded UTF-8 must decode');
});

Deno.test('FormData: formData() on a non-form body rejects with TypeError', async () => {
    const r = new Response('not-a-form', { headers: { 'content-type': 'text/plain' } });
    await rejects(() => r.formData(), TypeError);
});
