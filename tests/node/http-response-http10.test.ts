// Regression: an HTTP/1.0 client must not be sent HTTP/1.1-only framing.
//
// The defect: `Transfer-Encoding: chunked` was sent to an HTTP/1.0 client and the
// status line echoed `HTTP/1.0`. Chunked encoding does not exist in HTTP/1.0, so
// such a client reads the chunk-size lines as body content -- silent corruption
// of every streamed response. RFC 7230 s3.3.1: a server MUST NOT send
// Transfer-Encoding to an HTTP/1.0 client. Node always replies `HTTP/1.1` and
// close-delimits the body instead (measured against node v24.18.0).
//
// Root cause: `cno/src/node/_internal/server-response-adapter.ts`
// (ensureImplicitHeaders) sets `Transfer-Encoding: chunked` whenever there is no
// Content-Length, without consulting the request's HTTP version. That makes the
// version check in `http/src/h1.ts` ("chunked on 1.1, close-delimited otherwise")
// unreachable, because by then the header looks handler-supplied.
import { strictEqual } from 'node:assert';
import * as http from 'node:http';
import { close, headEnd, listen, rawExchange, text } from '../_helpers/http-response.ts';

Deno.test({ name: 'http: an HTTP/1.0 client must never receive chunked encoding', timeout: 20000 }, async () => {
    const server = http.createServer((_req, res) => {
        // Streamed body with no Content-Length: on 1.1 this is chunked, but a
        // 1.0 peer cannot parse chunked, so the body must be close-delimited.
        res.write('a');
        res.end('b');
    });
    const port = await listen(server);
    try {
        const raw = await rawExchange(port, 'GET / HTTP/1.0\r\nHost: x\r\n\r\n');
        const he = headEnd(raw);
        strictEqual(he > 0, true, 'response must have a header block');
        const head = text(raw.subarray(0, he));

        strictEqual(
            /transfer-encoding/i.test(head),
            false,
            `no Transfer-Encoding may be sent to an HTTP/1.0 client; head was ${JSON.stringify(head)}`,
        );
        // Node normalises the response version to 1.1 regardless of the request.
        strictEqual(head.startsWith('HTTP/1.1 200'), true, `status line must be HTTP/1.1; got ${JSON.stringify(head.split('\r\n')[0])}`);
        // Close-delimited: the body is exactly the handler's bytes, no framing.
        strictEqual(text(raw.subarray(he)), 'ab', 'body must be the raw bytes with no chunk framing');
    } finally {
        await close(server);
    }
});

Deno.test({ name: 'http: HTTP/1.0 keep-alive must not be granted for an unframed body', timeout: 20000 }, async () => {
    // A 1.0 client asking for keep-alive can only get it if the response is
    // length-delimited. With a streamed body the server must fall back to close,
    // or the client waits forever for an EOF that never comes.
    const server = http.createServer((_req, res) => {
        res.write('a');
        res.end('b');
    });
    const port = await listen(server);
    try {
        const raw = await rawExchange(
            port,
            'GET / HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n',
            4000,
        );
        const he = headEnd(raw);
        strictEqual(he > 0, true, 'response must have a header block');
        const head = text(raw.subarray(0, he));
        strictEqual(/transfer-encoding/i.test(head), false, 'still no chunked for a 1.0 peer');
        strictEqual(
            /connection:\s*keep-alive/i.test(head),
            false,
            `keep-alive must not be granted for an unframed 1.0 response; head was ${JSON.stringify(head)}`,
        );
        strictEqual(text(raw.subarray(he)), 'ab', 'body must be the raw bytes');
    } finally {
        await close(server);
    }
});
