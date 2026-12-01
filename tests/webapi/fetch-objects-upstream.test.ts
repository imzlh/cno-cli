import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { decodeUtf8 } from '../_helpers/bytes.ts';

const intArrayCtors = [
    Int8Array,
    Int16Array,
    Int32Array,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Uint8ClampedArray,
    Float32Array,
    Float64Array,
];

Deno.test('webapi fetch upstream: Headers iteration callbacks and Set-Cookie edge cases', () => {
    const headers = new Headers({
        name1: 'value1',
        Name2: 'value2',
        'content-Type': 'value3',
    });
    const entries: Array<[string, string, Headers]> = [];
    headers.forEach((value, key, parent) => entries.push([key, value, parent]));
    deepStrictEqual(entries.map(([key, value]) => [key, value]), [
        ['content-type', 'value3'],
        ['name1', 'value1'],
        ['name2', 'value2'],
    ]);
    ok(entries.every(([, , parent]) => parent === headers));
    deepStrictEqual([...headers], [
        ['content-type', 'value3'],
        ['name1', 'value1'],
        ['name2', 'value2'],
    ]);

    const cookies = new Headers([
        ['Set-Cookie', 'foo=bar'],
        ['set-Cookie', 'bar=baz'],
    ]);
    cookies.append('Set-cookie', 'baz=qat');
    deepStrictEqual([...cookies], [
        ['set-cookie', 'foo=bar'],
        ['set-cookie', 'bar=baz'],
        ['set-cookie', 'baz=qat'],
    ]);
    strictEqual(cookies.get('SET-COOKIE'), 'foo=bar, bar=baz, baz=qat');
    deepStrictEqual(cookies.getSetCookie(), ['foo=bar', 'bar=baz', 'baz=qat']);
});

Deno.test('webapi fetch upstream: Headers iteration observes live mutations', () => {
    const headers = new Headers([
        ['a', '1'],
        ['b', '2'],
    ]);
    const seen: string[] = [];
    headers.forEach((_value, key) => {
        seen.push(key);
        if (key === 'a') {
            headers.delete('b');
            headers.append('c', '3');
        }
    });
    deepStrictEqual(seen, ['a', 'c']);
    deepStrictEqual([...headers], [
        ['a', '1'],
        ['c', '3'],
    ]);

    const single = new Headers([['b', '2']]);
    const iterator = single.entries();
    deepStrictEqual(iterator.next().value, ['b', '2']);
    single.append('a', '1');
    deepStrictEqual(iterator.next().value, ['b', '2']);
    deepStrictEqual(iterator.next(), { done: true, value: undefined });

    // A set-replace that shrinks the set-cookie list below a mid-run value
    // index ends the run instead of yielding a non-string entry.
    const shrink = new Headers([['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['z', '9']]);
    const shrinkIt = shrink.entries();
    deepStrictEqual(shrinkIt.next().value, ['set-cookie', 'a=1']);
    shrink.set('set-cookie', 'only=1');
    deepStrictEqual(shrinkIt.next().value, ['z', '9']);
    deepStrictEqual(shrinkIt.next(), { done: true, value: undefined });

    // Appending to the current cookie run between next() calls stays visible.
    const grow = new Headers([['set-cookie', 'a=1'], ['z', '9']]);
    const growIt = grow.entries();
    deepStrictEqual(growIt.next().value, ['set-cookie', 'a=1']);
    grow.append('set-cookie', 'b=2');
    deepStrictEqual(growIt.next().value, ['set-cookie', 'b=2']);
    deepStrictEqual(growIt.next().value, ['z', '9']);
    deepStrictEqual(growIt.next(), { done: true, value: undefined });

    // The cursor is a position in the flattened list. Inserting a key before
    // a partially consumed cookie run therefore makes the first cookie repeat.
    const insertBeforeCookie = new Headers([['set-cookie', 'a=1'], ['z', '9']]);
    const insertIt = insertBeforeCookie.entries();
    deepStrictEqual(insertIt.next().value, ['set-cookie', 'a=1']);
    insertBeforeCookie.append('a', '0');
    deepStrictEqual(insertIt.next().value, ['set-cookie', 'a=1']);
    deepStrictEqual(insertIt.next().value, ['z', '9']);
    deepStrictEqual(insertIt.next(), { done: true, value: undefined });
});

Deno.test('webapi fetch upstream: Headers reject malformed names values and init pairs', () => {
    throws(() => new Headers({ 'He y': 'ok' }), TypeError);
    throws(() => new Headers({ 'H\u00e9-y': 'ok' }), TypeError);
    throws(() => new Headers({ 'He-y': '\u0103k' }), TypeError);
    throws(() => new Headers([['1']] as unknown as Array<[string, string]>), TypeError);
    throws(() => new Headers([['x', '\u0000x']]), TypeError);

    const headers = new Headers();
    for (const method of ['delete', 'get', 'has', 'forEach'] as const) {
        throws(() => Reflect.apply(headers[method], headers, []), TypeError);
    }
    for (const method of ['append', 'set'] as const) {
        throws(() => Reflect.apply(headers[method], headers, []), TypeError);
        throws(() => Reflect.apply(headers[method], headers, ['foo']), TypeError);
    }
});

Deno.test('webapi fetch upstream: Headers string tag is web-compatible', () => {
    strictEqual(Headers.name, 'Headers');
    strictEqual(new Headers().toString(), '[object Headers]');
    strictEqual(Object.prototype.toString.call(new Headers()), '[object Headers]');
});

Deno.test('webapi fetch upstream: Headers init is robust against RegExp prototype pollution', () => {
    const originalExec = RegExp.prototype.exec;
    try {
        RegExp.prototype.exec = () => {
            throw new Error('polluted');
        };
        const headers = new Headers([
            ['X-Deno', 'foo'],
            ['X-Deno', 'bar'],
        ]);
        strictEqual(headers.get('x-deno'), 'foo, bar');
    } finally {
        RegExp.prototype.exec = originalExec;
    }
});

Deno.test('webapi fetch upstream: Body reads typed arrays and URLSearchParams', async () => {
    const buffer = new TextEncoder().encode('ahoyhoy8').buffer;
    for (const Ctor of intArrayCtors) {
        const body = new Request('http://foo/', {
            body: new Ctor(buffer as ArrayBuffer),
            method: 'POST',
        });
        strictEqual(decodeUtf8(await body.arrayBuffer()), 'ahoyhoy8');
    }

    const params = new URLSearchParams({ hello: 'world' });
    strictEqual(await new Request('http://foo/', {
        body: params,
        method: 'POST',
    }).text(), 'hello=world');
});

Deno.test('webapi fetch upstream: Body parses multipart non-ASCII names filenames and extra headers', async () => {
    const boundary = '----01230123';
    const payload = [
        `--${boundary}`,
        `Content-Disposition: form-data; name="文字"`,
        '',
        '文字',
        `--${boundary}`,
        `Content-Disposition: form-data; name="file"; filename="文字"`,
        'Content-Length: 1',
        'Content-Type: application/octet-stream',
        'last-modified: Wed, 04 Oct 2023 20:28:45 GMT',
        '',
        'y',
        `--${boundary}--`,
    ].join('\r\n');

    const body = new Request('http://foo/', {
        body: new TextEncoder().encode(payload),
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        method: 'POST',
    });
    const formData = await body.formData();
    strictEqual(formData.get('文字'), '文字');
    const file = formData.get('file');
    ok(file instanceof File);
    strictEqual(file.name, '文字');
    strictEqual(file.size, 1);
    strictEqual(file.type, 'application/octet-stream');
    strictEqual(await file.text(), 'y');
});

Deno.test('webapi fetch upstream: Body parses quoted multipart boundaries', async () => {
    const { Response: PolyfillResponse } = await import('../../cno/src/webapi/fetch/response.ts');
    const boundary = 'quoted-boundary';
    const payload = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="field"',
        '',
        'value',
        `--${boundary}--`,
        '',
    ].join('\r\n');

    for (const contentType of [
        `multipart/form-data; boundary="${boundary}"`,
        `multipart/form-data; charset=UTF-8; boundary="${boundary}"`,
        `multipart/form-data; boundary="${boundary}"; charset=UTF-8`,
    ]) {
        const formData = await new PolyfillResponse(payload, { headers: { 'content-type': contentType } }).formData();
        strictEqual(formData.get('field'), 'value');
    }

    for (const contentType of [
        'multipart/form-data; boundary=""',
        'multipart/form-data; boundary=',
        'multipart/form-data; boundary = quoted-boundary',
        'multipart/form-data; boundary="unterminated',
    ]) {
        await rejects(() => new PolyfillResponse(payload, { headers: { 'content-type': contentType } }).formData(), TypeError);
    }

    const input = new FormData();
    input.append('field', 'value');
    const contentType = `multipart/form-data; boundary="${boundary}"; charset=UTF-8`;
    const response = new PolyfillResponse(input, { headers: { 'content-type': contentType } });
    strictEqual(response.headers.get('content-type'), contentType);
});

Deno.test('webapi fetch upstream: Body round-trips multipart non-ASCII FormData', async () => {
    const input = new FormData();
    input.append('文字', '文字');
    input.append('file', new File([], '文字'));

    const body = new Request('http://foo/', {
        body: input,
        method: 'POST',
    });
    const formData = await body.formData();
    strictEqual(formData.get('文字'), '文字');
    const file = formData.get('file');
    ok(file instanceof File);
    strictEqual(file.name, '文字');
});

Deno.test('webapi fetch upstream: Body consumes large multi-chunk streams', async () => {
    const parts = Array.from({ length: 4096 }, () => new Uint8Array([1]));
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            const chunk = parts[index++];
            if (chunk) controller.enqueue(chunk);
            else controller.close();
        },
    });
    const request = new Request('http://foo/', { body: stream, method: 'POST', duplex: 'half' });
    strictEqual((await request.arrayBuffer()).byteLength, parts.length);
    await rejects(() => request.arrayBuffer(), TypeError);
});

Deno.test('webapi fetch upstream: Request accepts URL-like input and clones stream bodies', async () => {
    const nonString = {
        toString() {
            return 'http://foo/';
        },
    };
    strictEqual(new Request(nonString as unknown as string).url, 'http://foo/');
    strictEqual(new Request('http://foo/', { method: undefined }).method, 'GET');
    strictEqual(new Request(new URL('http://foo/')).url, 'http://foo/');

    const stream = new Request('http://foo/', {
        body: 'a test body',
        method: 'POST',
    }).body;
    const request = new Request('http://foo/', {
        body: stream,
        method: 'POST',
        duplex: 'half',
    });
    const clone = request.clone();

    strictEqual(await request.text(), 'a test body');
    strictEqual(await clone.text(), 'a test body');
});

Deno.test('webapi fetch upstream: Request validates and normalizes HTTP methods', () => {
    strictEqual(new Request('http://foo/', { method: 'post' }).method, 'POST');
    strictEqual(new Request('http://foo/', { method: 'MkCoL' }).method, 'MkCoL');
    strictEqual(new Request('http://foo/', { method: null as unknown as string }).method, 'null');
    strictEqual(new Request('http://foo/', { method: 123 as unknown as string }).method, '123');

    for (const method of ['CONNECT', 'trace', 'TRACK', '', 'BAD METHOD']) {
        throws(() => new Request('http://foo/', { method }), TypeError);
    }

    const base = new Request('http://foo/', { method: 'POST' });
    strictEqual(new Request(base, { method: undefined }).method, 'POST');
    strictEqual(new Request(base, { method: 'put' }).method, 'PUT');
});

Deno.test('webapi fetch upstream: fetch supports data and blob local protocols', async () => {
    const text = await fetch('data:text/plain;charset=utf-8,hello%20fetch');
    strictEqual(text.status, 200);
    strictEqual(text.url, 'data:text/plain;charset=utf-8,hello%20fetch');
    strictEqual(text.headers.get('content-type'), 'text/plain;charset=utf-8');
    strictEqual(await text.text(), 'hello fetch');

    const binary = await fetch('data:application/octet-stream;base64,AQID/w==');
    strictEqual(binary.headers.get('content-type'), 'application/octet-stream');
    deepStrictEqual(await binary.bytes(), new Uint8Array([1, 2, 3, 255]));

    const defaultType = await fetch('data:,plain');
    strictEqual(defaultType.headers.get('content-type'), 'text/plain;charset=US-ASCII');
    strictEqual(await defaultType.text(), 'plain');

    const blobUrl = URL.createObjectURL(new Blob(['blob-body'], { type: 'text/plain' }));
    try {
        const blob = await fetch(blobUrl);
        strictEqual(blob.status, 200);
        strictEqual(blob.headers.get('content-type'), 'text/plain');
        strictEqual(await blob.text(), 'blob-body');
    } finally {
        URL.revokeObjectURL(blobUrl);
    }
});

Deno.test('webapi fetch upstream: Request applies header overrides and keeps replacement body independent', async () => {
    const original = new Request('https://example.com', {
        method: 'POST',
        body: 'foo',
        headers: { 'x-original': 'yes' },
    });
    for (const input of [original.url, new URL(original.url), original]) {
        let headerReads = 0;
        const withHeaders = new Request(input, {
            method: 'POST',
            body: new Uint8Array([1]),
            get headers() {
                headerReads++;
                return headerReads === 1 ? { 'x-replacement': 'yes' } : undefined;
            },
        });
        strictEqual(headerReads, 1);
        deepStrictEqual([...withHeaders.headers], [['x-replacement', 'yes']]);

        const failure = new Error('headers getter failed');
        throws(() => new Request(input, {
            get headers() {
                throw failure;
            },
        }), error => error === failure);
    }
    strictEqual(original.headers.get('x-replacement'), null);
    strictEqual(await original.text(), 'foo');
    await rejects(() => original.text(), TypeError);

    const replacement = new Request(original, {
        method: 'PUT',
        body: 'bar',
    });
    strictEqual(original.method, 'POST');
    strictEqual(replacement.method, 'PUT');
    strictEqual(await replacement.text(), 'bar');

    strictEqual(original.headers.get('x-new'), null);
    replacement.headers.set('x-new', 'value');
    strictEqual(original.headers.get('x-new'), null);
    strictEqual(replacement.headers.get('x-new'), 'value');
    strictEqual(replacement.headers.get('x-original'), 'yes');
});

Deno.test('webapi fetch upstream: Request and Response preserve typed-array view ranges', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    deepStrictEqual(
        await new Request('https://example.com', {
            method: 'POST',
            body: bytes.subarray(1, 4),
        }).bytes(),
        new Uint8Array([2, 3, 4]),
    );
    deepStrictEqual(await new Response(bytes.subarray(2)).bytes(), new Uint8Array([3, 4, 5]));

    const dataView = new DataView(bytes.buffer, 1, 3);
    deepStrictEqual(
        await new Request('https://example.com', {
            method: 'POST',
            body: dataView as BodyInit,
        }).bytes(),
        new Uint8Array([2, 3, 4]),
    );
});

Deno.test('webapi fetch upstream: Body tracks direct reader use', async () => {
    const response = new Response('reader-body');
    const responseReader = response.body!.getReader();
    strictEqual(response.bodyUsed, false);
    strictEqual(response.body!.locked, true);
    strictEqual(decodeUtf8((await responseReader.read()).value!), 'reader-body');
    strictEqual(response.bodyUsed, true);
    responseReader.releaseLock();
    await rejects(() => response.text(), TypeError);

    const request = new Request('http://foo/', { method: 'POST', body: 'cancel-body' });
    const requestReader = request.body!.getReader();
    strictEqual(request.bodyUsed, false);
    await requestReader.cancel('done');
    strictEqual(request.bodyUsed, true);
    requestReader.releaseLock();
    await rejects(() => request.text(), TypeError);
});

Deno.test('webapi fetch upstream: Response accepts iterable bodies and boxed strings', async () => {
    const iterable = (function* () {
        yield new Uint8Array([1, 2, 3]);
        yield new Uint8Array([4, 5]);
    })();
    deepStrictEqual(await new Response(iterable).bytes(), new Uint8Array([1, 2, 3, 4, 5]));

    const asyncIterable = (async function* () {
        yield new Uint8Array([6, 7]);
        yield new Uint8Array([8, 9, 10]);
    })();
    deepStrictEqual(await new Response(asyncIterable).bytes(), new Uint8Array([6, 7, 8, 9, 10]));

    strictEqual(await new Response(Object('hello')).text(), 'hello');
    strictEqual(await new Request('http://foo/', { method: 'POST', body: Object('hello') as BodyInit }).text(), 'hello');
});

Deno.test('webapi fetch upstream: Response readers blob formData and bodyUsed', async () => {
    const response = new Response(new Uint8Array([1, 2, 3]));
    const blob = await response.blob();
    ok(blob instanceof Blob);
    strictEqual(blob.size, 3);
    deepStrictEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array([1, 2, 3]));
    strictEqual(response.bodyUsed, true);
    await rejects(() => response.arrayBuffer(), TypeError);

    const params = new URLSearchParams('hello=world&multi=one&multi=two');
    const urlEncoded = new Response(params, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const parsed = await urlEncoded.formData();
    strictEqual(parsed.get('hello'), 'world');
    deepStrictEqual(parsed.getAll('multi'), ['one', 'two']);

    const input = new FormData();
    input.append('name', 'value');
    const multipart = new Response(input);
    ok(multipart.headers.get('content-type')?.startsWith('multipart/form-data'));
    strictEqual((await multipart.formData()).get('name'), 'value');
});

Deno.test('webapi fetch upstream: Response init validation and clone semantics', async () => {
    throws(() => new Response('', 0 as unknown as ResponseInit), TypeError);
    throws(() => new Response(null, { status: 101 }), RangeError);
    for (const status of [0, 100, 199, 600, NaN, '', null] as unknown as number[]) {
        throws(() => new Response('', { status }), RangeError);
    }
    for (const status of [204, 205, 304]) {
        throws(() => new Response('body', { status }), TypeError);
        strictEqual(new Response(null, { status }).body, null);
    }
    for (const [status, expectedOk] of [[200, true], [299, true], [300, false], [599, false]] as const) {
        const response = new Response(null, { status });
        strictEqual(response.ok, expectedOk);
        strictEqual(response.clone().ok, expectedOk);
    }
    strictEqual(new Response('', null as unknown as ResponseInit).status, 200);
    strictEqual(new Response('', { status: undefined }).status, 200);

    const original = new Response('clone-body', { headers: { 'x-test': 'yes' } });
    const clone = original.clone();
    strictEqual(await original.text(), 'clone-body');
    strictEqual(await clone.text(), 'clone-body');
    strictEqual(clone.headers.get('x-test'), 'yes');

    const switchingProtocols = Deno.upgradeWebSocket(new Request('http://localhost/ws', {
        headers: {
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
    })).response;
    strictEqual(switchingProtocols.status, 101);
    const clonedSwitchingProtocols = switchingProtocols.clone();
    strictEqual(clonedSwitchingProtocols.status, 101);
    strictEqual(clonedSwitchingProtocols.statusText, 'Switching Protocols');
    strictEqual(clonedSwitchingProtocols.headers.get('upgrade'), 'websocket');

    const used = new Response('body');
    strictEqual(used.bodyUsed, false);
    strictEqual(await used.text(), 'body');
    strictEqual(used.bodyUsed, true);
    used.body;
    strictEqual(used.bodyUsed, true);
});

Deno.test('webapi fetch upstream: Response can use another Response as init', async () => {
    const original = new Response('original-body', {
        status: 404,
        statusText: 'Missing',
        headers: { 'x-deno': 'foo' },
    });
    const replacement = new Response('replacement-body', original);
    strictEqual(replacement.status, 404);
    strictEqual(replacement.statusText, 'Missing');
    strictEqual(replacement.headers.get('x-deno'), 'foo');
    strictEqual(await replacement.text(), 'replacement-body');
    strictEqual(await original.text(), 'original-body');
});

Deno.test('webapi fetch upstream: Response redirect accepts URL objects and empty bodies read as empty', async () => {
    const redirect = Response.redirect(new URL('https://example.com/'));
    strictEqual(redirect.status, 302);
    strictEqual(redirect.statusText, '');
    strictEqual(redirect.url, '');
    strictEqual(redirect.type, 'default');
    strictEqual(redirect.headers.get('location'), 'https://example.com/');

    deepStrictEqual(await new Response().bytes(), new Uint8Array(0));
    strictEqual((await new Response().blob()).size, 0);
    strictEqual(await new Response().text(), '');
    await rejects(() => new Response().json(), SyntaxError);
});

Deno.test('webapi fetch upstream: Response static constructors preserve status headers and error shape', async () => {
    const data = { hello: 'world' };
    const json = Response.json(data, { status: 201, headers: { 'x-test': 'yes' } });
    strictEqual(json.status, 201);
    strictEqual(json.headers.get('content-type'), 'application/json');
    strictEqual(json.headers.get('x-test'), 'yes');
    deepStrictEqual(await json.json(), data);

    const explicitType = Response.json(data, {
        headers: { 'content-type': 'application/problem+json' },
    });
    strictEqual(explicitType.headers.get('content-type'), 'application/problem+json');
    deepStrictEqual(await explicitType.json(), data);

    const error = Response.error();
    strictEqual(error.type, 'error');
    strictEqual(error.status, 0);
    strictEqual(error.statusText, '');
    strictEqual(error.ok, false);
    strictEqual(error.url, '');
    strictEqual(error.redirected, false);
    strictEqual(error.body, null);
    strictEqual(error.bodyUsed, false);
    deepStrictEqual([...error.headers], []);
    const clonedError = error.clone();
    strictEqual(clonedError.status, 0);
    strictEqual(clonedError.ok, false);
    throws(() => clonedError.headers.set('a', 'b'), TypeError);
    const clonedRedirect = Response.redirect('https://example.com/').clone();
    strictEqual(clonedRedirect.status, 302);
    strictEqual(clonedRedirect.ok, false);
    throws(() => clonedRedirect.headers.set('a', 'b'), TypeError);
});

Deno.test('webapi fetch upstream: error and redirect responses have immutable headers', () => {
    const error = Response.error();
    throws(() => error.headers.set('a', 'b'), TypeError);
    throws(() => error.headers.append('a', 'b'), TypeError);
    throws(() => error.headers.delete('a'), TypeError);

    const redirect = Response.redirect('http://a.com/', 301);
    throws(() => redirect.headers.set('a', 'b'), TypeError);
    // A plain Response stays mutable.
    const plain = new Response(null);
    plain.headers.set('a', 'b');
    strictEqual(plain.headers.get('a'), 'b');
});

Deno.test('webapi fetch upstream: Response status is ToUint16 before the range check', () => {
    // ResponseInit.status is WebIDL `unsigned short`, so it truncates and wraps.
    strictEqual(new Response(null, { status: 200.7 }).status, 200);
    strictEqual(new Response(null, { status: 65736 }).status, 200);
    throws(() => new Response(null, { status: 600 }), RangeError);
    throws(() => new Response(null, { status: 199 }), RangeError);
});

Deno.test('webapi fetch upstream: Response.text always decodes UTF-8', () => {
    // Only XMLHttpRequest honours the content-type charset.
    const body = new Uint8Array([0xe9]);
    const response = new Response(body, { headers: { 'content-type': 'text/plain;charset=iso-8859-1' } });
    return response.text().then((text) => {
        strictEqual(text, '�');
    });
});

Deno.test('webapi fetch upstream: Request parses and normalizes its URL', () => {
    strictEqual(new Request('http://a.com').url, 'http://a.com/');
    strictEqual(new Request('http://a.com/a/../b?x=1#h').url, 'http://a.com/b?x=1#h');
    // A relative reference has no base to resolve against.
    throws(() => new Request('/foo'), TypeError);
    throws(() => new Request('not a url'), TypeError);

    const original = new Request('https://example.com/path?query=1');
    const href = Object.getOwnPropertyDescriptor(URL.prototype, 'href')!;
    let copied: Request;
    let hrefReads = 0;
    try {
        Object.defineProperty(URL.prototype, 'href', {
            ...href,
            get() {
                hrefReads++;
                throw new Error('unexpected URL reparsing');
            },
        });
        copied = new Request(original);
    } finally {
        Object.defineProperty(URL.prototype, 'href', href);
    }
    strictEqual(hrefReads, 0);
    strictEqual(copied.url, original.url);
});

Deno.test('webapi fetch upstream: formData decodes malformed bytes as U+FFFD', async () => {
    const boundary = 'boundary1';
    const encoder = new TextEncoder();
    const head = encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="k"\r\n\r\n`);
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
    const wtf8 = new Uint8Array([0xed, 0xa0, 0x80]);
    const body = new Uint8Array(head.length + wtf8.length + tail.length);
    body.set(head, 0);
    body.set(wtf8, head.length);
    body.set(tail, head.length + wtf8.length);

    const multipart = await new Response(body, {
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    }).formData();
    strictEqual(multipart.get('k'), '���');

    // Percent-escapes decode to bytes first, so a malformed sequence is not Latin-1.
    const urlencoded = await new Response('k=%ED%A0%80', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }).formData();
    strictEqual(urlencoded.get('k'), '���');
    // Well-formed multi-byte escapes still round-trip.
    strictEqual(new URLSearchParams('k=%F0%9F%98%80').get('k'), '😀');
});

Deno.test('webapi fetch upstream: string bodies encode lone surrogates as U+FFFD', async () => {
    const bytes = new Uint8Array(await new Response('a\ud800b').arrayBuffer());
    deepStrictEqual([...bytes], [0x61, 0xef, 0xbf, 0xbd, 0x62]);

    const request = new Request('http://a.com/', { method: 'POST', body: 'a\ud800b' });
    deepStrictEqual([...new Uint8Array(await request.arrayBuffer())], [0x61, 0xef, 0xbf, 0xbd, 0x62]);

    // Blob parts take the same path.
    deepStrictEqual([...new Uint8Array(await new Blob(['a\ud800b']).arrayBuffer())], [0x61, 0xef, 0xbf, 0xbd, 0x62]);
    strictEqual(new Blob(['a\ud800b']).size, 5);
});

Deno.test('webapi fetch compatibility: Request and Response survive transparent proxies', async () => {
    const response = new Proxy(new Response('proxied', { status: 201 }), {});
    strictEqual(response.ok, true);
    strictEqual(response.bodyUsed, false);
    const clonedResponse = response.clone();
    strictEqual(clonedResponse.ok, true);
    strictEqual(await clonedResponse.text(), 'proxied');
    strictEqual(response.bodyUsed, false);
    strictEqual(await response.text(), 'proxied');
    strictEqual(response.bodyUsed, true);

    const request = new Proxy(new Request('https://example.com/', {
        method: 'POST',
        body: 'payload',
    }), {});
    strictEqual(request.method, 'POST');
    strictEqual(request.bodyUsed, false);
    strictEqual(await request.text(), 'payload');
    strictEqual(request.bodyUsed, true);

    const source = new Proxy(new Request('https://example.com/source'), {});
    strictEqual(new Request(source).url, 'https://example.com/source');
});

Deno.test('webapi fetch upstream: file URL returns the local file body', async () => {
    const file = Deno.makeTempFileSync({ prefix: 'cno-fetch-file-', suffix: '.txt' });
    try {
        await Deno.writeTextFile(file, 'fetch-file-oracle-ok\n');
        const response = await fetch(new URL(`file:///${file.replace(/\\/g, '/')}`));
        strictEqual(response.ok, true);
        strictEqual(response.status, 200);
        strictEqual(response.statusText, 'OK');
        strictEqual(await response.text(), 'fetch-file-oracle-ok\n');
    } finally {
        Deno.removeSync(file);
    }
});
