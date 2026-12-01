// Response.clone() / Request.clone() must not consume the ORIGINAL's body.
//
// Every expectation below was measured against node v24.18.0.

import { rejects, strictEqual, throws } from 'node:assert';

/** A stream body, so the clone path cannot short-circuit through a buffer. */
function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream({
        start(c) {
            for (const p of parts) c.enqueue(enc.encode(p));
            c.close();
        },
    });
}

Deno.test({ name: 'Response.clone: reading the clone leaves the original readable', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    const c = r.clone();
    strictEqual(await c.text(), 'PAYLOAD');
    // The regression: this was TRUE, and the next line threw "Already read".
    strictEqual(r.bodyUsed, false);
    strictEqual(await r.text(), 'PAYLOAD');
});

Deno.test({ name: 'Response.clone: reading the original leaves the clone readable', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    const c = r.clone();
    strictEqual(await r.text(), 'PAYLOAD');
    strictEqual(await c.text(), 'PAYLOAD');
});

Deno.test({ name: 'Response.clone: service-worker cache pattern serves the original', timeout: 10000 }, async () => {
    const res = new Response('CACHED-VALUE', { headers: { 'x-h': '1' } });
    const forCache = res.clone();
    const stored = await forCache.arrayBuffer();
    strictEqual(stored.byteLength, 12);
    // `return res` after caching the clone.
    strictEqual(await res.text(), 'CACHED-VALUE');
});

Deno.test({ name: 'Response.clone: two clones and the original are all independently readable', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    const c1 = r.clone();
    const c2 = r.clone();
    strictEqual(await c1.text(), 'PAYLOAD');
    strictEqual(await c2.text(), 'PAYLOAD');
    strictEqual(await r.text(), 'PAYLOAD');
});

Deno.test({ name: 'Response.clone: a clone can itself be cloned', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    const c = r.clone();
    const cc = c.clone();
    strictEqual(await cc.text(), 'PAYLOAD');
    strictEqual(await c.text(), 'PAYLOAD');
    strictEqual(await r.text(), 'PAYLOAD');
});

Deno.test({ name: 'Response.clone: headers and status survive the clone', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD', { status: 201, statusText: 'Made', headers: { 'x-h': 'v' } });
    const c = r.clone();
    strictEqual(c.status, 201);
    strictEqual(c.statusText, 'Made');
    strictEqual(c.headers.get('x-h'), 'v');
    strictEqual(await c.text(), 'PAYLOAD');
    strictEqual(await r.text(), 'PAYLOAD');
});

Deno.test({ name: 'Response.clone: a stream body clone does not disturb the original', timeout: 10000 }, async () => {
    const r = new Response(streamOf('PAY', 'LOAD'));
    const c = r.clone();
    strictEqual(await c.text(), 'PAYLOAD');
    strictEqual(r.bodyUsed, false);
    strictEqual(await r.text(), 'PAYLOAD');
});

// ---------------------------------------------------------------- unchanged rows
// These already matched node before the fix.

Deno.test({ name: 'Response.clone: cloning a consumed body still rejects', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    const reader = r.body!.getReader();
    while (true) {
        const { done } = await reader.read();
        if (done) break;
    }
    reader.releaseLock();
    strictEqual(r.bodyUsed, true);
    let threw = '';
    try { r.clone(); } catch (e) { threw = (e as Error).constructor.name; }
    strictEqual(threw, 'TypeError');
});

Deno.test({ name: 'Response.clone: cloning after text() rejects', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    strictEqual(await r.text(), 'PAYLOAD');
    let threw = '';
    try { r.clone(); } catch (e) { threw = (e as Error).constructor.name; }
    strictEqual(threw, 'TypeError');
});

Deno.test('Response: consumed bodies release the combined byte result', async () => {
    const engine = import.meta.use('engine');
    const timers = import.meta.use('timers');
    const tick = () => new Promise<void>(resolve => timers.setTimeout(resolve, 5));
    async function consume(): Promise<{ response: Response; ref: WeakRef<Uint8Array> }> {
        const response = new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(64 * 1024));
                controller.enqueue(new Uint8Array(64 * 1024));
                controller.close();
            },
        }));
        const bytes = await response.bytes();
        strictEqual(bytes.byteLength, 128 * 1024);
        return { response, ref: new WeakRef(bytes) };
    }
    const { response, ref } = await consume();
    for (let index = 0; index < 6; index++) {
        await tick();
        engine.gc.run();
    }
    await tick();
    strictEqual(ref.deref(), undefined);
    strictEqual(response.bodyUsed, true);
});

Deno.test({ name: 'Response.clone: a null body clones to a null body', timeout: 10000 }, async () => {
    const r = new Response(null);
    const c = r.clone();
    strictEqual(c.body, null);
    strictEqual(r.body, null);
    strictEqual(await c.text(), '');
    strictEqual(await r.text(), '');
});

Deno.test({ name: 'Response.body: a direct tee still marks the body used', timeout: 10000 }, async () => {
    const r = new Response('PAYLOAD');
    const [a, b] = r.body!.tee();
    strictEqual(r.bodyUsed, false);
    const rd = b.getReader();
    while (true) {
        const { done } = await rd.read();
        if (done) break;
    }
    strictEqual(r.bodyUsed, true);
    void a;
});

// ------------------------------------------------------------------------ Request
// Request.clone() was reported as already correct. It is -- but only for a
// serialisable body, which request.ts buffers at construction so clone() never
// tees. With a ReadableStream body it had the identical defect.

Deno.test({ name: 'Request.clone: a stream body clone does not consume the original', timeout: 10000 }, async () => {
    const q = new Request('http://x/', { method: 'POST', body: streamOf('REQ', 'BODY'), duplex: 'half' } as RequestInit);
    const c = q.clone();
    strictEqual(await c.text(), 'REQBODY');
    strictEqual(q.bodyUsed, false);
    strictEqual(await q.text(), 'REQBODY');
});

Deno.test('Body: stream consumption is shared while clone branches remain independent', async () => {
    const constructors = [
        (body: ReadableStream<Uint8Array> | null) => new Response(body),
        (body: ReadableStream<Uint8Array> | null) => new Request('http://x/', {
            method: 'POST', body, duplex: 'half',
        } as RequestInit),
    ];
    for (const construct of constructors) {
        for (const action of ['locked', 'read', 'cancel', 'closed', 'errored'] as const) {
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    if (action === 'errored') controller.error(new Error('source failed'));
                    else controller.close();
                },
            });
            let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
            if (action === 'locked' || action === 'read') reader = stream.getReader();
            if (action === 'read') {
                await reader!.read();
                reader!.releaseLock();
            }
            if (action === 'cancel') await stream.cancel();
            if (action === 'locked' || action === 'read' || action === 'cancel') {
                throws(() => construct(stream), TypeError, action);
            } else {
                const body = construct(stream);
                strictEqual(body.bodyUsed, false, action);
                if (action === 'errored') await rejects(() => body.text(), /source failed/);
                else strictEqual(await body.text(), '');
                strictEqual(body.bodyUsed, true, action);
            }
            if (action === 'locked') reader!.releaseLock();
        }

        for (const source of [null, streamOf('PAYLOAD')]) {
            const body = construct(source);
            if (!source) {
                strictEqual(await body.text(), '');
                strictEqual(await body.text(), '');
                strictEqual(body.bodyUsed, false);
                strictEqual(body.clone().body, null);
                continue;
            }
            const reader = body.body!.getReader();
            await rejects(() => body.text(), TypeError);
            await rejects(() => body.body!.cancel(), TypeError);
            throws(() => body.clone(), TypeError);
            strictEqual(body.bodyUsed, false);
            reader.releaseLock();
            const clone = body.clone();
            strictEqual(await clone.text(), 'PAYLOAD');
            strictEqual(body.bodyUsed, false);
            strictEqual(await body.text(), 'PAYLOAD');
        }
    }

    const stream = streamOf('SHARED');
    const response = new Response(stream);
    const request = new Request('http://x/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    const reader = ReadableStream.prototype.getReader.call(stream);
    const read = Object.getPrototypeOf(reader).read;
    await read.call(reader);
    reader.releaseLock();
    strictEqual(response.bodyUsed, true);
    strictEqual(request.bodyUsed, true);
    await rejects(() => response.text(), TypeError);
    await rejects(() => request.text(), TypeError);

    for (const bufferedBody of ['BUFFERED', new FormData()]) {
        const buffered = new Request('http://x/', { method: 'POST', body: bufferedBody });
        const shared = new Response(buffered.body);
        const reader = buffered.body!.getReader();
        await rejects(() => buffered.text(), TypeError);
        throws(() => buffered.clone(), TypeError);
        strictEqual(buffered.bodyUsed, false);
        reader.releaseLock();
        if (typeof bufferedBody === 'string') strictEqual(await buffered.text(), bufferedBody);
        else await buffered.formData();
        strictEqual(buffered.bodyUsed, true);
        strictEqual(shared.bodyUsed, true);
        throws(() => new Response(buffered.body), TypeError);
        await rejects(() => shared.text(), TypeError);
    }
});

Deno.test({ name: 'Request.clone: a string body clone works in either order', timeout: 10000 }, async () => {
    const a = new Request('http://x/', { method: 'POST', body: 'REQBODY' });
    const ac = a.clone();
    strictEqual(await ac.text(), 'REQBODY');
    strictEqual(await a.text(), 'REQBODY');

    const b = new Request('http://x/', { method: 'POST', body: 'REQBODY' });
    const bc = b.clone();
    strictEqual(await b.text(), 'REQBODY');
    strictEqual(await bc.text(), 'REQBODY');
});

Deno.test({ name: 'Request.clone: cloning a consumed body rejects', timeout: 10000 }, async () => {
    const q = new Request('http://x/', { method: 'POST', body: 'REQBODY' });
    strictEqual(await q.text(), 'REQBODY');
    let threw = '';
    try { q.clone(); } catch (e) { threw = (e as Error).constructor.name; }
    strictEqual(threw, 'TypeError');
});

Deno.test({ name: 'Request.clone: method, url and headers survive', timeout: 10000 }, async () => {
    const q = new Request('http://x/p', { method: 'POST', body: 'REQBODY', headers: { 'x-h': 'v' } });
    const c = q.clone();
    strictEqual(c.method, 'POST');
    strictEqual(c.url, 'http://x/p');
    strictEqual(c.headers.get('x-h'), 'v');
    strictEqual(await c.text(), 'REQBODY');
    strictEqual(await q.text(), 'REQBODY');
});
