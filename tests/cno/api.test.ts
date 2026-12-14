import { ok, strictEqual, throws } from 'node:assert';

const engine = import.meta.use('engine');

Deno.test('CNO.llhttp: formats and parses requests with body and headers', async () => {
    const raw = CNO.llhttp.formatRequest('POST', '/submit?q=1', new Headers([['X-Test', 'yes']]), 'body');
    const text = engine.decodeString(raw);
    ok(text.startsWith('POST /submit?q=1 HTTP/1.1\r\n'));
    ok(text.includes('x-test: yes\r\n'));
    ok(text.includes('content-length: 4\r\n'));
    ok(text.endsWith('\r\n\r\nbody'));

    const parsed = CNO.llhttp.parseRequest(raw);
    strictEqual(parsed.method, 'POST');
    strictEqual(parsed.url, '/submit?q=1');
    strictEqual(parsed.httpVersion, '1.1');
    strictEqual(parsed.headers.get('x-test'), 'yes');
    strictEqual(parsed.headers.get('content-length'), '4');
    strictEqual(await new Response(parsed.body).text(), 'body');
});

Deno.test('CNO.llhttp: formats and parses responses and converts to Web Response', async () => {
    const raw = CNO.llhttp.formatResponse(201, 'Created', new Headers([['Content-Type', 'text/plain']]), 'ok');
    const parsed = CNO.llhttp.parseResponse(raw);
    strictEqual(parsed.statusCode, 201);
    strictEqual(parsed.statusText, 'Created');
    strictEqual(parsed.headers.get('content-type'), 'text/plain');
    strictEqual(await new Response(parsed.body).text(), 'ok');

    const response = CNO.llhttp.toWebResponse(CNO.llhttp.parseResponse(raw));
    strictEqual(response.status, 201);
    strictEqual(response.statusText, 'Created');
    strictEqual(await response.text(), 'ok');
});

Deno.test('CNO.llhttp: event parsers preserve handlers and mode across resets', () => {
    const messages: CNO.HttpParserState[] = [];
    const parser = CNO.llhttp.createRequestParser({ onHeadersComplete(state) { messages.push(state); } });
    strictEqual(parser.execute(engine.encodeString('GET / HTTP/1.1\r\nHost: example.test\r\n\r\n')).errno, 0);
    strictEqual(messages[0].type, 'request');
    parser.reset('response');
    strictEqual(parser.execute(engine.encodeString('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')).errno, 0);
    strictEqual(messages[1].type, 'response');
    parser.reset();
    strictEqual(parser.state.type, 'response');
    strictEqual(parser.execute(engine.encodeString('HTTP/1.1 204 No Content\r\n\r\n')).errno, 0);
    strictEqual(messages[2].statusCode, 204);
});

Deno.test('CNO.llhttp: streaming request parser reports expect-continue and parse errors', () => {
    const messages: CNO.HttpRequestMessage[] = [];
    const errors: Error[] = [];
    const parser = CNO.llhttp.createRequestStreamParser((msg) => messages.push(msg), (err) => errors.push(err));

    parser.feed(engine.encodeString('POST /upload HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\nExpect: 100-continue\r\nContent-Length: 0\r\n\r\n'));
    strictEqual(parser.expectContinue, true);
    strictEqual(messages.length, 1);
    strictEqual(messages[0].headers.get('expect'), '100-continue');

    parser.reset();
    parser.feed(engine.encodeString('not http\r\n\r\n'));
    strictEqual(messages.length, 1);
    strictEqual(errors.length, 1);
    ok(errors[0].message.includes('HTTP parse error'));

    parser.reset();
    parser.feed(engine.encodeString('GET /one HTTP/1.1\r\nX-First: yes\r\n\r\nGET /two HTTP/1.1\r\n\r\n'));
    strictEqual(messages[1].url, '/one');
    strictEqual(messages[2].url, '/two');
    strictEqual(messages[2].headers.has('x-first'), false);
});

Deno.test('CNO.llhttp: Web Request/Response conversion preserves method, URL and body', async () => {
    const request = new Request('http://example.test/path', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
    });
    const requestMessage = CNO.llhttp.fromWebRequest(request);
    strictEqual(requestMessage.method, 'POST');
    strictEqual(requestMessage.url, 'http://example.test/path');
    strictEqual(requestMessage.headers.get('content-type'), 'text/plain');
    strictEqual(await new Response(requestMessage.body).text(), 'hello');

    const responseMessage = await CNO.llhttp.fromWebResponse(new Response('world', {
        status: 202,
        statusText: 'Accepted',
        headers: { 'x-response': 'yes' },
    }));
    strictEqual(responseMessage.statusCode, 202);
    strictEqual(responseMessage.statusText, 'Accepted');
    strictEqual(responseMessage.headers.get('x-response'), 'yes');
    strictEqual(await new Response(responseMessage.body).text(), 'world');
});

Deno.test('reportError: dispatches ErrorEvent without throwing', () => {
    const error = new Error('reported');
    let seen: ErrorEvent | null = null;
    const onError = (event: ErrorEvent) => {
        seen = event;
        event.preventDefault();
    };

    globalThis.addEventListener('error', onError, { once: true });
    try {
        reportError(error);
    } finally {
        globalThis.removeEventListener('error', onError);
    }

    ok(seen instanceof ErrorEvent);
    strictEqual(seen.message, 'reported');
    strictEqual(seen.error, error);
});

Deno.test('global timers: queueMicrotask and setImmediate validate callbacks', async () => {
    throws(() => queueMicrotask('bad' as unknown as () => void), TypeError);
    throws(() => setImmediate('bad' as unknown as () => void), TypeError);

    let order = '';
    const done = new Promise<void>((resolve) => {
        setImmediate((value: string) => {
            order += value;
            resolve();
        }, 'immediate');
    });
    order += 'sync:';
    await done;
    strictEqual(order, 'sync:immediate');
});
