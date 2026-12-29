import { strictEqual, deepStrictEqual, ok, rejects, throws } from 'node:assert';
import http from 'node:http';
import { withTimeout } from '../_helpers/timeout';

const hex = (b: Uint8Array): string =>
    Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

Deno.test({
    name: 'node oracle: forging bodyUsed=false cannot re-read a consumed body',
}, async () => {
    const r = new Response('secret-payload');
    strictEqual(await r.text(), 'secret-payload');
    throws(() => { (r as unknown as { bodyUsed: boolean }).bodyUsed = false; }, TypeError,
        'bodyUsed must not be assignable');
    await rejects(() => r.text(), TypeError, 'the body must stay unusable');
});

Deno.test({
    name: 'node oracle: Response status/ok/url are not forgeable',
}, () => {
    const r = new Response('body', { status: 404, statusText: 'Not Found' });
    throws(() => { (r as unknown as { status: number }).status = 200; }, TypeError);
    throws(() => { (r as unknown as { ok: boolean }).ok = true; }, TypeError);
    throws(() => { (r as unknown as { url: string }).url = 'https://evil.example/'; }, TypeError);
    strictEqual(r.status, 404, 'status must be unchanged');
    strictEqual(r.ok, false, 'ok must be unchanged');
});

Deno.test({
    name: 'node oracle: a Response exposes no enumerable own keys and stringifies to {}',
}, () => {
    const r = new Response('x', { status: 201 });
    deepStrictEqual(Object.keys(r), []);
    strictEqual(JSON.stringify(r), '{}');
});

Deno.test('node oracle: Request body state and metadata are prototype accessors', async () => {
    const request = new Request('https://example.test/', { method: 'POST', body: 'secret' });
    strictEqual(typeof (Request.prototype as unknown as { markBodyUsed?: unknown }).markBodyUsed, 'undefined',
        'internal body-state mutation must not be exposed on Request.prototype');
    for (const key of ['bodyUsed', 'body', 'url', 'method', 'headers', 'signal', 'duplex']) {
        strictEqual(Object.getOwnPropertyDescriptor(request, key), undefined);
        ok(typeof Object.getOwnPropertyDescriptor(Request.prototype, key)?.get === 'function',
            `Request.prototype.${key} must be a getter`);
    }
    strictEqual(await request.text(), 'secret');
    throws(() => { (request as unknown as { bodyUsed: boolean }).bodyUsed = false; }, TypeError);
    await rejects(() => request.text(), TypeError);
    deepStrictEqual(Object.keys(request), []);
    strictEqual(Object.prototype.toString.call(request), '[object Request]');
});

Deno.test({
    name: 'node oracle: a tee\'d source error with both branches handled raises no unhandledRejection',
}, async () => {
    const seen: unknown[] = [];
    const onRej = (r: unknown) => seen.push(r);
    process.on('unhandledRejection', onRej);
    try {
        let i = 0;
        const rs = new ReadableStream<Uint8Array>({
            pull(ctl) {
                if (i++ < 1) ctl.enqueue(new Uint8Array([1]));
                else ctl.error(new Error('tee-oracle-boom'));
            },
        });
        const [a, b] = rs.tee();
        const drainCaught = async (s: ReadableStream<Uint8Array>) => {
            const rd = s.getReader();
            try { for (;;) { const x = await rd.read(); if (x.done) return 'done'; } }
            catch { return 'rejected'; }
        };
        const out = await Promise.all([drainCaught(a), drainCaught(b)]);
        deepStrictEqual(out, ['rejected', 'rejected'], 'both branches must reject');
        // Let any stray rejection surface before asserting.
        await new Promise((r) => setTimeout(r, 60));
        deepStrictEqual(seen, [], 'a fully handled tee error must not reach unhandledRejection');
    } finally {
        process.off('unhandledRejection', onRej);
    }
});

Deno.test({
    name: 'node oracle: a ReadableStream request body streams chunked instead of buffering',
    timeout: 10000,
}, async () => {
    const received = Promise.withResolvers<void>();
    const server = http.createServer((request, response) => {
        let bytes = 0;
        request.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            received.resolve();
        });
        request.on('end', () => response.end(`${request.headers['transfer-encoding']}:${bytes}`));
    });
    try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const body = new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new Uint8Array([1])); },
            async pull(controller) {
                await withTimeout(received.promise, 3000, 'initial upload bytes');
                controller.enqueue(new Uint8Array(128 * 1024));
                controller.close();
            },
        });
        const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body, duplex: 'half' } as RequestInit);
        strictEqual(await response.text(), 'chunked:131073');
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

// ReadableStream bodies do not yet require duplex: 'half'.
Deno.test({
    name: 'node oracle: a stream body without duplex:half is rejected',
    ignore: true,
    timeout: 30000,
}, async () => {
    const server = http.createServer((req: { url?: string; headers: Record<string, string | string[] | undefined>; on: (e: string, f: (...a: never[]) => void) => void }, res: { writeHead: (s: number, h?: Record<string, string>) => void; end: (b?: string) => void }) => {
        req.on('data', () => { });
        req.on('end', () => { res.writeHead(200); res.end('ok'); });
    });
    const keepalive = setInterval(() => { }, 50);
    try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const body = new ReadableStream<Uint8Array>({
            start(ctl) { ctl.enqueue(new TextEncoder().encode('nodup')); ctl.close(); },
        });
        await rejects(
            () => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body }),
            TypeError,
            'omitting duplex:half with a stream body must throw TypeError',
        );
    } finally {
        clearInterval(keepalive);
        server.close();
    }
});

Deno.test({
    name: 'node oracle: redirect manual, follow and error modes preserve their behavior',
    timeout: 30000,
}, async () => {
    const server = http.createServer((req: { url?: string; headers: Record<string, string | string[] | undefined>; on: (e: string, f: (...a: never[]) => void) => void }, res: { writeHead: (s: number, h?: Record<string, string>) => void; end: (b?: string) => void }) => {
        if (req.url === '/redirect') { res.writeHead(302, { location: '/text' }); res.end(); }
        else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('plain-text-body'); }
    });
    const keepalive = setInterval(() => { }, 50);
    try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as { port: number }).port;
        const r = await fetch(`http://127.0.0.1:${port}/redirect`, { redirect: 'manual' });
        strictEqual(r.status, 302);
        strictEqual(r.headers.get('location'), '/text');
        strictEqual(r.redirected, false, 'no redirect was followed, so redirected must be false');
        strictEqual(r.type, 'basic');
        const followed = await fetch(`http://127.0.0.1:${port}/redirect`);
        strictEqual(followed.status, 200);
        strictEqual(followed.redirected, true, 'a followed redirect must set redirected');
        strictEqual(await followed.text(), 'plain-text-body');
        ok(followed.url.endsWith('/text'), 'url must be the final URL');
        await rejects(() => fetch(`http://127.0.0.1:${port}/redirect`, { redirect: 'error' }),
            TypeError, 'redirect:error must reject');
    } finally {
        clearInterval(keepalive);
        server.close();
    }
});

// Byte sources still use the default controller.
Deno.test({
    name: 'node oracle: type:bytes yields a real ReadableByteStreamController',
    ignore: true,
}, () => {
    let ctl: ReadableStreamController<Uint8Array> | undefined;
    new ReadableStream<Uint8Array>({
        type: 'bytes',
        start(c) { ctl = c; c.enqueue(new Uint8Array([1])); c.close(); },
    } as UnderlyingSource<Uint8Array>);
    strictEqual(ctl?.constructor?.name, 'ReadableByteStreamController');
    ok('byobRequest' in (ctl as object), 'a byte controller must expose byobRequest');
});

// Byte sources do not yet validate chunk types.
Deno.test({
    name: 'node oracle: a bytes stream rejects a non-ArrayBufferView chunk',
    ignore: true,
}, async () => {
    const rs = new ReadableStream({
        type: 'bytes',
        start(c) { (c as ReadableStreamDefaultController).enqueue('a-string' as never); c.close(); },
    } as UnderlyingSource);
    await rejects(() => rs.getReader().read(), TypeError,
        'enqueueing a string on a byte stream must throw');
});

// BYOB readers are not implemented.
Deno.test({
    name: 'node oracle: BYOB read(view) fills a view at a non-zero byteOffset',
    ignore: true,
}, async () => {
    const rs = new ReadableStream<Uint8Array>({
        type: 'bytes',
        start(c) { c.enqueue(new Uint8Array([0xaa, 0xbb, 0xcc])); c.close(); },
    } as UnderlyingSource<Uint8Array>);
    const reader = (rs as ReadableStream<Uint8Array>).getReader({ mode: 'byob' } as never) as
        ReadableStreamBYOBReader;
    strictEqual(reader.constructor.name, 'ReadableStreamBYOBReader');
    const view = new Uint8Array(new ArrayBuffer(16), 5, 8);
    const { value } = await reader.read(view);
    ok(value, 'BYOB read must yield a view');
    strictEqual(value!.byteOffset, 5, 'the returned view must keep the requested byteOffset');
    strictEqual(value!.byteLength, 3);
    strictEqual(hex(new Uint8Array(value!.buffer, value!.byteOffset, value!.byteLength)), 'aabbcc');
});

// Byte-source auto-allocation is not implemented.
Deno.test({
    name: 'node oracle: autoAllocateChunkSize delivers bytes through byobRequest',
    ignore: true,
}, async () => {
    const rs = new ReadableStream<Uint8Array>({
        type: 'bytes',
        autoAllocateChunkSize: 16,
        pull(c) {
            const req = (c as ReadableByteStreamController).byobRequest;
            ok(req, 'byobRequest must be present with autoAllocateChunkSize');
            (req!.view as Uint8Array)[0] = 0x5a;
            req!.respond(1);
            c.close();
        },
    } as UnderlyingSource<Uint8Array>);
    const { value } = await rs.getReader().read();
    strictEqual(hex(value!), '5a');
});

Deno.test('guard: a type:bytes stream still reads through a default reader', async () => {
    const rs = new ReadableStream<Uint8Array>({
        type: 'bytes',
        start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); },
    } as UnderlyingSource<Uint8Array>);
    const { value } = await rs.getReader().read();
    strictEqual(hex(value!), '010203');
});

// The multipart parser leaves percent-encoded disposition parameters unchanged.
Deno.test({
    name: 'node oracle: quotes in FormData field names and filenames survive a round-trip',
    ignore: true,
}, async () => {
    const fd = new FormData();
    fd.append('has"quote', 'v1');
    fd.append('f', new Blob(['x']), 'na"me.txt');
    const r = new Response(fd);
    const ct = r.headers.get('content-type')!;
    const raw = new TextDecoder().decode(await r.arrayBuffer());
    ok(raw.includes('name="has%22quote"'),
        `the quote must be percent-encoded on the wire, got: ${JSON.stringify(raw.slice(0, 120))}`);
    ok(raw.includes('filename="na%22me.txt"'),
        `the filename quote must be percent-encoded, got: ${JSON.stringify(raw.slice(0, 160))}`);
    const back = await new Response(raw, { headers: { 'content-type': ct } }).formData();
    strictEqual(back.get('has"quote'), 'v1', 'the field name must round-trip intact');
    strictEqual((back.get('f') as File).name, 'na"me.txt');
});

// Multipart escaping has changed; this skipped contract still needs revalidation.
Deno.test({
    name: 'node oracle: CRLF in a FormData name or filename cannot reach the header block',
    ignore: true,
}, async () => {
    const fd = new FormData();
    fd.append('f', new Blob(['imagebytes']), 'a"\r\nX-Injected: yes\r\nContent-Type: text/html');
    fd.append('cr\rlf\n', 'v');
    const raw = new TextDecoder().decode(await new Response(fd).arrayBuffer());
    ok(!/\r\nX-Injected: yes/.test(raw),
        'a filename must not be able to inject a header line');
    ok(raw.includes('%0D%0A'), 'CR and LF must be percent-encoded');
    const firstPart = raw.split('\r\n\r\n')[0]!;
    const headerLines = firstPart.split('\r\n').filter((l) => /^[A-Za-z-]+:/.test(l));
    deepStrictEqual(headerLines.map((l) => l.split(':')[0]),
        ['Content-Disposition', 'Content-Type'],
        'the part must carry exactly two headers');
});

// Normalize the random boundary before comparing wire bytes.
Deno.test('guard: multipart wire format stays byte-identical to node', async () => {
    const fd = new FormData();
    fd.append('field1', 'value1');
    fd.append('field2', 'value2');
    const r = new Response(fd);
    const ct = r.headers.get('content-type')!;
    strictEqual(ct.split(';')[0], 'multipart/form-data');
    const boundary = /boundary=(.*)$/.exec(ct)?.[1];
    ok(boundary && boundary.length > 8, 'a non-trivial boundary must be present');
    const raw = new TextDecoder().decode(await r.arrayBuffer());
    strictEqual(raw.split(boundary!).join('<B>'),
        '--<B>\r\nContent-Disposition: form-data; name="field1"\r\n\r\nvalue1\r\n'
        + '--<B>\r\nContent-Disposition: form-data; name="field2"\r\n\r\nvalue2\r\n'
        + '--<B>--\r\n');
});

Deno.test('guard: FormData preserves CRLF, unicode and binary payloads in a round-trip', async () => {
    const bin = new Uint8Array(1024);
    for (let i = 0; i < bin.length; i++) bin[i] = (i * 7 + 13) & 0xff;
    const expected = bin.slice();
    const fd = new FormData();
    fd.append('nl', 'line1\r\nline2');
    fd.append('uni', 'café-日本');
    fd.append('semi;colon', 'a;b');
    fd.append('blob', new Blob([bin], { type: 'application/octet-stream' }), 'b.bin');
    const back = await new Response(fd).formData();
    strictEqual(back.get('nl'), 'line1\r\nline2');
    strictEqual(back.get('uni'), 'café-日本');
    strictEqual(back.get('semi;colon'), 'a;b');
    const file = back.get('blob') as File;
    const got = new Uint8Array(await file.arrayBuffer());
    strictEqual(got.byteLength, 1024);
    deepStrictEqual(got, expected, 'the binary payload must survive multipart byte for byte');
    strictEqual(file.name, 'b.bin');
});
