import { strictEqual, ok, rejects } from 'node:assert';
import { createReadStream } from 'node:fs';
import { createServer, RequestListener } from 'node:http';
import { AddressInfo } from 'node:net';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { isLoopbackPermissionError } from '../_helpers/network.ts';

async function startServer(listener: RequestListener): Promise<{ server: ReturnType<typeof createServer>; port: number } | null> {
    const server = createServer(listener);
    try {
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => {
                server.removeListener('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                resolve();
            };
            server.once('error', onError);
            try {
                server.listen(0, '127.0.0.1', onListening);
            } catch (error) {
                server.removeListener('error', onError);
                reject(error);
            }
        });
    } catch (error) {
        server.close();
        if (isLoopbackPermissionError(error)) return null;
        throw error;
    }
    return { server, port: (server.address() as AddressInfo).port };
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

// fetch: GET with body must error (RequestInit disallows body on GET/HEAD).
Deno.test({ name: 'fetch: GET with body rejects', timeout: 10000 }, async () => {
    await rejects(
        () => fetch('http://127.0.0.1/', { method: 'GET', body: 'x' }),
        'fetch GET with body must reject',
    );
});

// fetch: HEAD with body must error.
Deno.test({ name: 'fetch: HEAD with body rejects', timeout: 10000 }, async () => {
    await rejects(
        () => fetch('http://127.0.0.1/', { method: 'HEAD', body: 'x' }),
        'fetch HEAD with body must reject',
    );
});

// fetch: 204/241/304 responses must not expose a usable body (null).
Deno.test({ name: 'fetch: 204 response body is null and text() is empty', timeout: 10000 }, async () => {
    const listener: RequestListener = (_req, res) => {
        res.statusCode = 204;
        res.end();
    };
    const started = await startServer(listener);
    if (!started) return;
    const { server, port } = started;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        strictEqual(res.status, 204);
        strictEqual(res.body, null);
        strictEqual(await res.text(), '');
    } finally {
        await closeServer(server);
    }
});

// fetch: json() on 204 rejects (empty body cannot be parsed).
Deno.test({ name: 'fetch: json() on 204 rejects', timeout: 10000 }, async () => {
    const started = await startServer((_req, res) => { res.statusCode = 204; res.end(); });
    if (!started) return;
    const { server, port } = started;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        await rejects(() => res.json(), 'json() on empty 204 must reject');
    } finally {
        await closeServer(server);
    }
});

// fetch: response body can only be consumed once.
Deno.test({ name: 'fetch: response body is single-use', timeout: 10000 }, async () => {
    const started = await startServer((_req, res) => { res.end('payload'); });
    if (!started) return;
    const { server, port } = started;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        strictEqual(await res.text(), 'payload');
        let threw = false;
        try { await res.text(); } catch { threw = true; }
        ok(threw, 'second body consumption must throw');
    } finally {
        await closeServer(server);
    }
});

// fetch: arrayBuffer decodes utf8 bytes faithfully.
Deno.test({ name: 'fetch: arrayBuffer returns raw bytes', timeout: 10000 }, async () => {
    const started = await startServer((_req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end('café');
    });
    if (!started) return;
    const { server, port } = started;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        const buf = await res.arrayBuffer();
        strictEqual(decodeUtf8(buf), 'café');
    } finally {
        await closeServer(server);
    }
});

Deno.test({ name: 'fetch upstream node: accepts fs ReadStream request bodies', timeout: 10000 }, async () => {
    const file = Deno.makeTempFileSync({ prefix: 'cno-fetch-node-stream-', suffix: '.txt' });
    const payload = 'node stream body\nsecond line';
    Deno.writeTextFileSync(file, payload);

    const started = await startServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => res.end(body));
    });
    if (!started) {
        Deno.removeSync(file);
        return;
    }

    const { server, port } = started;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/echo`, {
            method: 'POST',
            body: createReadStream(file) as unknown as BodyInit,
            duplex: 'half',
        });
        strictEqual(await response.text(), payload);
    } finally {
        await closeServer(server);
        Deno.removeSync(file);
    }
});

// fetch: redirect by default follows (manual mode keeps opaque-redirect).
Deno.test({ name: 'fetch: follows 302 redirect by default', timeout: 10000 }, async () => {
    const started = await startServer((req, res) => {
        if (req.url === '/redir') { res.statusCode = 302; res.setHeader('location', '/final'); res.end(); return; }
        res.end('final-body');
    });
    if (!started) return;
    const { server, port } = started;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/redir`);
        strictEqual(res.status, 200);
        strictEqual(res.url, `http://127.0.0.1:${port}/final`);
        strictEqual(await res.text(), 'final-body');
    } finally {
        await closeServer(server);
    }
});

Deno.test({ name: 'fetch: non-redirect 3xx responses resolve normally', timeout: 10000 }, async () => {
    const started = await startServer((req, res) => {
        if (req.url === '/no-location') { res.statusCode = 302; res.end('not a redirect'); return; }
        res.statusCode = 304;
        res.setHeader('x-cache', 'hit');
        res.end();
    });
    if (!started) return;
    const { server, port } = started;
    try {
        const noLocation = await fetch(`http://127.0.0.1:${port}/no-location`);
        strictEqual(noLocation.status, 302);
        strictEqual(await noLocation.text(), 'not a redirect');
        const notModified = await fetch(`http://127.0.0.1:${port}/not-modified`);
        strictEqual(notModified.status, 304);
        strictEqual(notModified.headers.get('x-cache'), 'hit');
        strictEqual(notModified.body, null);
    } finally {
        await closeServer(server);
    }
});

Deno.test({ name: 'fetch: redirect error ignores 3xx without Location', timeout: 10000 }, async () => {
    const started = await startServer((_req, res) => {
        res.statusCode = 302;
        res.end('not a redirect');
    });
    if (!started) return;
    const { server, port } = started;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'error' });
        strictEqual(response.status, 302);
        strictEqual(await response.text(), 'not a redirect');
    } finally {
        await closeServer(server);
    }
});

// --- Response/Headers web API ---------------------------------------------

Deno.test({ name: 'Response: redirect() produces 302 with Location', timeout: 10000 }, () => {
    const r = Response.redirect('http://x/y', 302);
    strictEqual(r.status, 302);
    strictEqual(r.headers.get('location'), 'http://x/y');
});

Deno.test({ name: 'Response: json() serializes and sets content-type', timeout: 10000 }, async () => {
    const r = Response.json({ a: 1 });
    strictEqual(r.headers.get('content-type'), 'application/json');
    const body = await r.json();
    strictEqual(body.a, 1);
});

Deno.test({ name: 'Headers: iteration yields all entries', timeout: 10000 }, () => {
    const h = new Headers({ a: '1', b: '2' });
    const keys = [...h.keys()].sort();
    strictEqual(keys.length, 2);
    ok(keys.includes('a') && keys.includes('b'));
});

// --- AbortController/AbortSignal ------------------------------------------

Deno.test({ name: 'AbortSignal: abort() fires event and sets aborted', timeout: 10000 }, () => {
    const ac = new AbortController();
    ok(!ac.signal.aborted);
    let fired = false;
    ac.signal.addEventListener('abort', () => { fired = true; });
    ac.abort('reason');
    ok(ac.signal.aborted);
    ok(fired);
    strictEqual((ac.signal as AbortSignal & { reason?: unknown }).reason, 'reason');
});

Deno.test({ name: 'AbortSignal.timeout fires after ms', timeout: 10000 }, async () => {
    const s = AbortSignal.timeout(10);
    await new Promise<void>((resolve, reject) => {
        s.addEventListener('abort', () => resolve());
        setTimeout(() => reject(new Error('AbortSignal.timeout did not fire')), 250);
    });
    ok(s.aborted);
});

// --- URL (global) ---------------------------------------------------------

Deno.test({ name: 'URL: parses and normalizes', timeout: 10000 }, () => {
    const u = new URL('HTTP://Example.com:80/a/../b?x=1#f');
    strictEqual(u.origin, 'http://example.com');
    strictEqual(u.pathname, '/b');
    strictEqual(u.searchParams.get('x'), '1');
});
