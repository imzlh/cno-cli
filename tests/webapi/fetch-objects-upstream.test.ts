import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { concatBytes, decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';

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
    deepStrictEqual([...headers], entries.map(([key, value]) => [key, value]));
    deepStrictEqual([...headers.keys()], ['content-type', 'name1', 'name2']);

    const cookies = new Headers([
        ['Set-Cookie', 'foo=bar'],
        ['set-Cookie', 'bar=baz'],
        ['x-o', 'v'],
    ]);
    cookies.append('Set-cookie', 'baz=qat');
    deepStrictEqual([...cookies], [
        ['set-cookie', 'foo=bar'],
        ['set-cookie', 'bar=baz'],
        ['set-cookie', 'baz=qat'],
        ['x-o', 'v'],
    ]);
    strictEqual(cookies.get('SET-COOKIE'), 'foo=bar, bar=baz, baz=qat');
    deepStrictEqual(cookies.getSetCookie(), ['foo=bar', 'bar=baz', 'baz=qat']);

    const record = {
        get first() {
            Object.defineProperty(record, 'hidden', { enumerable: false });
            Reflect.deleteProperty(record, 'deleted');
            return 'one';
        },
        hidden: 'two', deleted: 'three', [Symbol('ignored')]: 'four',
    };
    const descriptors: PropertyKey[] = [];
    const proxy = new Proxy(record, { getOwnPropertyDescriptor(target, name) {
        descriptors.push(name);
        return Reflect.getOwnPropertyDescriptor(target, name);
    } });
    deepStrictEqual([...new Headers(proxy)], [['first', 'one']]);
    deepStrictEqual(descriptors, ['first', 'hidden', 'deleted']);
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

    for (const mutation of ['shrink', 'grow', 'insert'] as const) {
        const cookies = new Headers([['set-cookie', 'a=1'], ['z', '9']]);
        if (mutation === 'shrink') cookies.append('set-cookie', 'b=2');
        const entries = cookies.entries(), keys = cookies.keys(), values = cookies.values();
        deepStrictEqual(entries.next().value, ['set-cookie', 'a=1']);
        strictEqual(keys.next().value, 'set-cookie');
        strictEqual(values.next().value, 'a=1');
        if (mutation === 'shrink') cookies.set('set-cookie', 'only=1');
        if (mutation === 'grow') cookies.append('set-cookie', 'b=2');
        if (mutation === 'insert') cookies.append('a', '0');
        const expected = [['z', '9']];
        if (mutation !== 'shrink') expected.unshift(['set-cookie', mutation === 'grow' ? 'b=2' : 'a=1']);
        deepStrictEqual([...entries], expected);
        deepStrictEqual([...keys], expected.map(([name]) => name));
        deepStrictEqual([...values], expected.map(([, value]) => value));
    }
});

Deno.test('webapi fetch upstream: Headers reject malformed names values and init pairs', () => {
    throws(() => new Headers({ 'He y': 'ok' }), TypeError);
    throws(() => new Headers({ 'H\u00e9-y': 'ok' }), TypeError);
    throws(() => new Headers({ 'He-y': '\u0103k' }), TypeError);
    for (const invalid of [['1'], ['x', 'y', 'z'], 'xy', ['x', Symbol()]]) {
        throws(() => new Headers([invalid] as HeadersInit), TypeError);
    }
    throws(() => new Headers([['x', '\u0000x']]), TypeError);

    let reads = 0;
    const pair: [string, string] = ['x', 'ignored'];
    Object.defineProperty(pair, Symbol.iterator, { get() {
        reads++;
        return function* () { yield 'X'; yield '\r\n trimmed \t\n'; };
    } });
    const headers = new Headers([pair]);
    strictEqual(reads, 1);
    strictEqual(headers.get('x'), 'trimmed');
    for (const method of ['delete', 'get', 'has', 'forEach'] as const) {
        throws(() => Reflect.apply(headers[method], headers, []), TypeError);
    }
    for (const method of ['append', 'set'] as const) {
        throws(() => Reflect.apply(headers[method], headers, []), TypeError);
        throws(() => Reflect.apply(headers[method], headers, ['foo']), TypeError);
    }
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
    const buffer = encodeUtf8('ahoyhoy8').buffer;
    for (const View of [Int8Array, Int16Array, Int32Array, Uint8Array, Uint16Array, Uint32Array, Uint8ClampedArray, Float32Array, Float64Array]) {
        const request = new Request('http://foo/', { body: new View(buffer as ArrayBuffer), method: 'POST' });
        strictEqual(await request.text(), 'ahoyhoy8');
    }
    const params = new URLSearchParams({ hello: 'world' });
    const request = new Request('http://foo/', { body: params, method: 'POST' });
    params.set('hello', 'changed');
    strictEqual(await request.text(), 'hello=world');
});

Deno.test('webapi fetch upstream: Body parses multipart non-ASCII names filenames and extra headers', async () => {
    const boundary = '----01230123';
    const payload = [
        `--${boundary}`,
        'X-Other: ignored\u2028Content-Disposition: form-data; name="ignored"',
        'Content-Disposition: form-data; other="x; name="; name="文字"',
        '',
        '文字',
        `--${boundary}`,
        'Content-Disposition: form-data; filename="文字\u2029Content-Type: ignored"; name=file',
        'Content-Length: 1',
        'Content-Type: application/octet-stream',
        'last-modified: Wed, 04 Oct 2023 20:28:45 GMT',
        '',
        'y',
        `--${boundary}--`,
    ].join('\r\n');

    const body = new Request('http://foo/', {
        body: payload,
        headers: { 'content-type': `Multipart/Form-Data; boundary=${boundary}` },
        method: 'POST',
    });
    const formData = await body.formData();
    strictEqual(formData.get('文字'), '文字');
    const file = formData.get('file');
    ok(file instanceof File);
    strictEqual(file.name, '文字\u2029Content-Type: ignored');
    strictEqual(file.type, 'application/octet-stream');
    strictEqual(await file.text(), 'y');
});

Deno.test('webapi fetch upstream: Body parses quoted multipart boundaries', async () => {
    const boundary = 'quoted-boundary';
    const payload = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="field; filename="; type="text"',
        '',
        'value',
        `--${boundary}--not-a-delimiter`,
        `--${boundary}--`,
        '',
    ].join('\r\n');

    for (const contentType of [
        `multipart/form-data; boundary="${boundary}"`,
        `multipart/form-data; other="x; boundary=wrong"; boundary="${boundary}"`,
        `multipart/form-data; bad name=";boundary=wrong"; boundary=${boundary}`,
        `multipart/form-data; =";boundary=wrong"; boundary=${boundary}`,
        `multipart/form-data; boundary="${boundary}"; charset=UTF-8`,
    ]) {
        const formData = await new Response(payload, { headers: { 'content-type': contentType } }).formData();
        strictEqual(formData.get('field; filename='), `value\r\n--${boundary}--not-a-delimiter`);
    }

    for (const contentType of [
        'x-multipart/form-data; boundary=quoted-boundary',
        'multipart/form-data; boundary=""',
        'multipart/form-data; boundary=',
        'multipart/form-data; boundary = quoted-boundary',
        'multipart/form-data; boundary="unterminated',
        'multipart/form-data; charset="utf-8; boundary=quoted-boundary"',
    ]) {
        await rejects(() => new Response(payload, { headers: { 'content-type': contentType } }).formData(), TypeError);
    }

    const input = new FormData();
    input.append('field', 'value');
    const contentType = `multipart/form-data; boundary="${boundary}"; charset=UTF-8`;
    const response = new Response(input, { headers: { 'content-type': contentType } });
    strictEqual(response.headers.get('content-type'), contentType);
    strictEqual((await response.formData()).get('field'), 'value');
    const missing = new Response(input, { headers: { 'content-type': 'multipart/form-data' } });
    strictEqual(missing.headers.get('content-type'), 'multipart/form-data');
    await rejects(missing.formData(), TypeError);
});

Deno.test('webapi fetch upstream: Request snapshots FormData and normalizes only text fields', async () => {
    const input = new FormData();
    input.append('file', new File(['a\nb'], '文字'));
    input.append('文字', 'first\nsecond\rthird\r\n');
    input.append('empty', new File([], ''));
    const body = new Request('http://foo/', { body: input, method: 'POST' });
    input.set('文字', 'changed');
    const parsed = await body.formData();
    strictEqual(parsed.get('文字'), 'first\r\nsecond\r\nthird\r\n');
    const file = parsed.get('file');
    ok(file instanceof File);
    strictEqual(file.name, '文字');
    strictEqual(await file.text(), 'a\nb');
    const empty = parsed.get('empty');
    ok(empty instanceof File);
    strictEqual(empty.name, '');
    await rejects(body.formData(), TypeError);
});

Deno.test('webapi fetch upstream: Body consumes large multi-chunk streams', async () => {
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index === 4096) controller.close();
            else controller.enqueue(Uint8Array.of(index++));
        },
    });
    const init = { body, method: 'POST', duplex: 'half' };
    const request = new Request('http://foo/', init);
    deepStrictEqual(await request.bytes(), Uint8Array.from({ length: 4096 }, (_, offset) => offset));
    await rejects(request.arrayBuffer(), TypeError);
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
    const url = 'data:;charset=utf-8,hello%20fetch?%23';
    const text = await fetch(url + '#ignored');
    strictEqual(text.url, url);
    strictEqual(text.headers.get('content-type'), 'text/plain;charset=utf-8');
    strictEqual(await text.text(), 'hello fetch?#');
    throws(() => text.headers.set('x-extra', '1'), TypeError);
    const binary = await fetch('data:; BASE64,AQID%2Fw%3D%3D');
    strictEqual(binary.headers.get('content-type'), 'text/plain;charset=US-ASCII');
    deepStrictEqual(await binary.bytes(), Uint8Array.of(1, 2, 3, 255));
    await rejects(fetch('data:;base64,AA==!'), TypeError);
    strictEqual(await (await fetch('data:text/plain;base64;charset=utf-8,SGk=')).text(), 'SGk=');
    const parameters = await fetch('data:TEXT/PLAIN;bad"name=";charset=wrong";other="x;y";CHARSET=UTF-8,hi');
    strictEqual(parameters.headers.get('content-type'), 'text/plain;other="x;y";charset=UTF-8');
    const quoted = await fetch('data:text/plain;value="first"junk;value=second;empty="";tail="open\\,hi');
    strictEqual(quoted.headers.get('content-type'), 'text/plain;value=first;empty="";tail="open\\\\"');
    strictEqual((await fetch(url, { method: 'HEAD' })).body, null);
    deepStrictEqual(await (await fetch('data:,%00%ff+')).bytes(), Uint8Array.of(0, 255, 43));

    const blobUrl = URL.createObjectURL(new Blob(['blob-body'], { type: 'text/plain' }));
    try {
        const blob = await fetch(blobUrl + '#ignored');
        strictEqual(blob.url, blobUrl);
        strictEqual(blob.headers.get('content-length'), '9');
        strictEqual(blob.headers.get('content-type'), 'text/plain');
        strictEqual(await blob.text(), 'blob-body');
        await rejects(fetch(blobUrl, { method: 'POST' }), TypeError);
    } finally {
        URL.revokeObjectURL(blobUrl);
    }
    await rejects(fetch(blobUrl), TypeError);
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
        throws(() => new Request(input, { get headers(): never { throw failure; } }), error => error === failure);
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

Deno.test('webapi fetch upstream: Request and Response snapshot the supplied byte range', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const request = new Request('https://example.com', { method: 'POST', body: bytes.subarray(1, 4) });
    const response = new Response(bytes.subarray(2));
    const view = new Request('https://example.com', { method: 'POST', body: new DataView(bytes.buffer, 1, 3) });
    const full = new Response(bytes.buffer);
    bytes.fill(0);
    const copy = await request.clone().bytes();
    deepStrictEqual(copy, new Uint8Array([2, 3, 4]));
    copy.fill(9);
    deepStrictEqual(await request.bytes(), new Uint8Array([2, 3, 4]));
    deepStrictEqual(await response.bytes(), new Uint8Array([3, 4, 5]));
    deepStrictEqual(await view.bytes(), new Uint8Array([2, 3, 4]));
    deepStrictEqual(await full.bytes(), new Uint8Array([1, 2, 3, 4, 5]));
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
    const parts = [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5)];
    const asyncParts = (async function* () { yield* parts; })();
    for (const body of [parts.values(), asyncParts]) {
        const response = Reflect.construct(Response, [body]);
        deepStrictEqual(await response.bytes(), Uint8Array.of(1, 2, 3, 4, 5));
    }
    strictEqual(await new Response(Object('hello')).text(), 'hello');
    strictEqual(await new Request('http://foo/', { method: 'POST', body: Object('hello') }).text(), 'hello');
});

Deno.test('webapi fetch upstream: Response blob reader preserves bytes and consumes body', async () => {
    const response = new Response(new Uint8Array([1, 2, 3]));
    const blob = await response.blob();
    ok(blob instanceof Blob);
    strictEqual(blob.size, 3);
    deepStrictEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array([1, 2, 3]));
    strictEqual(response.bodyUsed, true);
    await rejects(() => response.arrayBuffer(), TypeError);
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
    const redirect = Response.redirect('https://example.com/', 301);
    const clonedRedirect = redirect.clone();
    strictEqual(clonedRedirect.status, 301);
    strictEqual(clonedRedirect.ok, false);
    for (const response of [error, clonedError, redirect, clonedRedirect]) {
        throws(() => response.headers.set('a', 'b'), TypeError);
        throws(() => response.headers.append('a', 'b'), TypeError);
        throws(() => response.headers.delete('a'), TypeError);
    }
    const plain = new Response(null);
    plain.headers.set('a', 'b');
    strictEqual(plain.headers.get('a'), 'b');
});

Deno.test('webapi fetch upstream: Response status is ToUint16 before the range check', () => {
    // ResponseInit.status is WebIDL `unsigned short`, so it truncates and wraps.
    strictEqual(new Response(null, { status: 200.7 }).status, 200);
    strictEqual(new Response(null, { status: 65736 }).status, 200);
});

Deno.test('webapi fetch upstream: Response.text always decodes UTF-8', async () => {
    // Only XMLHttpRequest honours the content-type charset.
    const body = new Uint8Array([0xe9]);
    const response = new Response(body, { headers: { 'content-type': 'text/plain;charset=iso-8859-1' } });
    strictEqual(await response.text(), '�');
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

Deno.test('webapi fetch upstream: formData joins raw and escaped bytes before UTF-8 decoding', async () => {
    const multipart = concatBytes([
        encodeUtf8('--part\r\nContent-Disposition: form-data; name="k"\r\n\r\n'),
        Uint8Array.of(0xed, 0xa0, 0x80),
        encodeUtf8('\r\n--part--\r\n'),
    ]);
    const response = new Response(multipart, { headers: { 'content-type': 'multipart/form-data; boundary=part' } });
    strictEqual((await response.formData()).get('k'), '���');

    const headers = { 'content-type': 'Application/X-Www-Form-Urlencoded; charset=utf-8' };
    const mixed = concatBytes([encodeUtf8('?k=%ED%A0%80&%C3'), Uint8Array.of(0xa9, 61, 0xc3), encodeUtf8('%A9&?k=+%2B')]);
    deepStrictEqual([...await new Response(mixed, { headers }).formData()], [['?k', '���'], ['é', 'é'], ['?k', ' +']]);
    const valid = new Response('\uFEFFkey=%F0%9F%98%80&flag&&k=a=b', { headers });
    deepStrictEqual([...await valid.formData()], [['\uFEFFkey', '😀'], ['flag', ''], ['k', 'a=b']]);
});

Deno.test('webapi fetch upstream: string bodies encode lone surrogates as U+FFFD', async () => {
    const text = 'a\ud800b';
    const request = new Request('http://a.com/', { method: 'POST', body: text });
    const blob = new Blob([text]);
    for (const source of [request, new Response(text), blob]) {
        deepStrictEqual(await source.bytes(), Uint8Array.of(0x61, 0xef, 0xbf, 0xbd, 0x62));
    }
    strictEqual(blob.size, 5);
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
        const url = new URL(`file:///${file.replace(/\\/g, '/')}`);
        const response = await fetch(url.href + '#ignored');
        strictEqual(response.url, url.href);
        strictEqual(response.status, 200);
        strictEqual(response.statusText, 'OK');
        strictEqual(await response.text(), 'fetch-file-oracle-ok\n');
        await rejects(fetch(url, { method: 'HEAD' }), TypeError);
    } finally {
        Deno.removeSync(file);
    }
});
