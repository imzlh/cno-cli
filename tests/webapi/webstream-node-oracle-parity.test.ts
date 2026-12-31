import { strictEqual, deepStrictEqual, ok, rejects, throws } from 'node:assert';
import http from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { withServer } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test('node oracle: Response metadata and body state are not forgeable', async () => {
    const response = new Response('payload', { status: 404, statusText: 'Not Found' });
    deepStrictEqual(Object.keys(response), []);
    strictEqual(JSON.stringify(response), '{}');
    strictEqual(await response.text(), 'payload');
    for (const [key, value] of Object.entries({ status: 200, ok: true, url: 'https://example.test/', bodyUsed: false })) {
        throws(() => Object.assign(response, { [key]: value }), TypeError, key);
    }
    deepStrictEqual([response.status, response.ok, response.url, response.bodyUsed], [404, false, '', true]);
    await rejects(response.text(), TypeError);
});

Deno.test('node oracle: Request body state and metadata are prototype accessors', async () => {
    const request = new Request('https://example.test/', { method: 'POST', body: 'payload' });
    strictEqual('markBodyUsed' in Request.prototype, false);
    for (const key of ['bodyUsed', 'body', 'url', 'method', 'headers', 'signal', 'duplex']) {
        strictEqual(Object.hasOwn(request, key), false);
        strictEqual(typeof Object.getOwnPropertyDescriptor(Request.prototype, key)?.get, 'function', key);
    }
    strictEqual(await request.text(), 'payload');
    throws(() => Object.assign(request, { bodyUsed: false }), TypeError);
    await rejects(request.text(), TypeError);
    deepStrictEqual(Object.keys(request), []);
    strictEqual(Object.prototype.toString.call(request), '[object Request]');
});

Deno.test('node oracle: a handled tee error raises no unhandledRejection', async () => {
    const reason = new Error('tee-oracle-boom');
    const seen: unknown[] = [];
    const record = (error: unknown) => seen.push(error);
    process.on('unhandledRejection', record);
    try {
        const source = new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(Uint8Array.of(1)); },
            pull(controller) { controller.error(reason); },
        });
        await Promise.all(source.tee().map(branch => rejects(Array.fromAsync(branch), error => error === reason)));
        await setImmediate();
        deepStrictEqual(seen, []);
    } finally {
        process.off('unhandledRejection', record);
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
    await withServer(server, async port => {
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
    });
});

Deno.test({ name: 'node oracle: a stream body without duplex:half is rejected', ignore: true }, async () => {
    const server = http.createServer((request, response) => {
        request.resume();
        response.end('ok');
    });
    await withServer(server, async port => {
        const body = new ReadableStream({
            start(controller) { controller.enqueue(Uint8Array.of(1)); controller.close(); },
        });
        await rejects(fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body }), TypeError);
    });
});

Deno.test({ name: 'node oracle: redirect manual, follow and error modes', timeout: 10000 }, async () => {
    const server = http.createServer((request, response) => {
        if (request.url === '/redirect') response.writeHead(302, { location: '/text' }).end();
        else response.end('plain-text-body');
    });
    await withServer(server, async port => {
        const url = `http://127.0.0.1:${port}/redirect`;
        const manual = await fetch(url, { redirect: 'manual' });
        strictEqual(manual.status, 302);
        strictEqual(manual.headers.get('location'), '/text');
        strictEqual(manual.redirected, false);
        strictEqual(manual.type, 'basic');
        strictEqual(await manual.text(), '');
        const followed = await fetch(url, { redirect: 'follow' });
        strictEqual(followed.status, 200);
        strictEqual(followed.redirected, true);
        strictEqual(await followed.text(), 'plain-text-body');
        strictEqual(followed.url, `http://127.0.0.1:${port}/text`);
        await rejects(fetch(url, { redirect: 'error' }), TypeError);
    });
});

Deno.test({ name: 'node oracle: type:bytes yields a real ReadableByteStreamController', ignore: true }, () => {
    let controller!: ReadableByteStreamController;
    new ReadableStream({
        type: 'bytes',
        start(value) { controller = value; value.close(); },
    });
    strictEqual(controller.constructor.name, 'ReadableByteStreamController');
    ok('byobRequest' in controller);
});

Deno.test({ name: 'node oracle: a bytes stream rejects a non-view chunk', ignore: true }, () => {
    throws(() => new ReadableStream({
        type: 'bytes',
        start(controller) { controller.enqueue('a-string' as never); },
    }), TypeError);
});

Deno.test({ name: 'node oracle: BYOB read(view) keeps a nonzero byteOffset', ignore: true }, async () => {
    const stream = new ReadableStream({
        type: 'bytes',
        start(controller) { controller.enqueue(Uint8Array.of(0xaa, 0xbb, 0xcc)); controller.close(); },
    });
    const reader = stream.getReader({ mode: 'byob' });
    strictEqual(reader.constructor.name, 'ReadableStreamBYOBReader');
    const { value } = await reader.read(new Uint8Array(new ArrayBuffer(16), 5, 8));
    ok(value);
    strictEqual(value.byteOffset, 5);
    deepStrictEqual(value, Uint8Array.of(0xaa, 0xbb, 0xcc));
});

Deno.test({ name: 'node oracle: autoAllocateChunkSize supplies a byobRequest', ignore: true }, async () => {
    const stream = new ReadableStream({
        type: 'bytes',
        autoAllocateChunkSize: 16,
        pull(controller) {
            const request = controller.byobRequest;
            ok(request?.view instanceof Uint8Array);
            strictEqual(request.view.byteLength, 16);
            request.view[0] = 0x5a;
            request.respond(1);
            controller.close();
        },
    });
    deepStrictEqual((await stream.getReader().read()).value, Uint8Array.of(0x5a));
});

Deno.test('guard: type:bytes works with a default reader', async () => {
    const stream = new ReadableStream({
        type: 'bytes',
        start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3)); controller.close(); },
    });
    deepStrictEqual((await stream.getReader().read()).value, Uint8Array.of(1, 2, 3));
});

// The multipart parser leaves percent-encoded disposition parameters unchanged.
Deno.test({
    name: 'node oracle: quotes in FormData field names and filenames survive a round-trip',
    ignore: true,
}, async () => {
    const fd = new FormData();
    fd.append('has"quote', 'v1');
    fd.append('f', new Blob(['x']), 'na"me.txt');
    const response = new Response(fd);
    const raw = await response.text();
    ok(raw.includes('name="has%22quote"'));
    ok(raw.includes('filename="na%22me.txt"'));
    const back = await new Response(raw, { headers: response.headers }).formData();
    strictEqual(back.get('has"quote'), 'v1');
    strictEqual((back.get('f') as File).name, 'na"me.txt');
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
    const raw = await r.text();
    strictEqual(raw.split(boundary).join('<B>'),
        '--<B>\r\nContent-Disposition: form-data; name="field1"\r\n\r\nvalue1\r\n'
        + '--<B>\r\nContent-Disposition: form-data; name="field2"\r\n\r\nvalue2\r\n'
        + '--<B>--\r\n');
});

Deno.test('guard: FormData preserves CRLF, unicode and binary payloads in a round-trip', async () => {
    const bin = Uint8Array.from({ length: 1024 }, (_, index) => index * 7 + 13);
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
