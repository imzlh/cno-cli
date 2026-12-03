import { strictEqual, ok, rejects } from 'node:assert';
import { createReadStream } from 'node:fs';
import { createServer, RequestListener } from 'node:http';
import { AddressInfo } from 'node:net';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { isLoopbackPermissionError } from '../_helpers/network.ts';

async function withFetchServer(listener: RequestListener, run: (port: number) => Promise<void>): Promise<void> {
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
        if (isLoopbackPermissionError(error)) return;
        throw error;
    }
    try {
        await run((server.address() as AddressInfo).port);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

for (const method of ['GET', 'HEAD']) {
    Deno.test({ name: `fetch: ${method} with body rejects`, timeout: 10000 }, async () => {
        await rejects(
            () => fetch('http://127.0.0.1/', { method, body: 'x' }),
            `fetch ${method} with body must reject`,
        );
    });
}

// fetch: 204/241/304 responses must not expose a usable body (null).
Deno.test({ name: 'fetch: 204 response body is null and text() is empty', timeout: 10000 }, async () => {
    await withFetchServer((_req, res) => {
        res.statusCode = 204;
        res.end();
    }, async (port) => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        strictEqual(res.status, 204);
        strictEqual(res.body, null);
        strictEqual(await res.text(), '');
    });
});

// fetch: json() on 204 rejects (empty body cannot be parsed).
Deno.test({ name: 'fetch: json() on 204 rejects', timeout: 10000 }, async () => {
    await withFetchServer((_req, res) => { res.statusCode = 204; res.end(); }, async (port) => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        await rejects(() => res.json(), 'json() on empty 204 must reject');
    });
});

// fetch: response body can only be consumed once.
Deno.test({ name: 'fetch: response body is single-use', timeout: 10000 }, async () => {
    await withFetchServer((_req, res) => { res.end('payload'); }, async (port) => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        strictEqual(await res.text(), 'payload');
        await rejects(() => res.text(), 'second body consumption must throw');
    });
});

// fetch: arrayBuffer decodes utf8 bytes faithfully.
Deno.test({ name: 'fetch: arrayBuffer returns raw bytes', timeout: 10000 }, async () => {
    await withFetchServer((_req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end('café');
    }, async (port) => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        const buf = await res.arrayBuffer();
        strictEqual(decodeUtf8(buf), 'café');
    });
});

Deno.test({ name: 'fetch upstream node: accepts fs ReadStream request bodies', timeout: 10000 }, async () => {
    const file = Deno.makeTempFileSync({ prefix: 'cno-fetch-node-stream-', suffix: '.txt' });
    const payload = 'node stream body\nsecond line';
    try {
        Deno.writeTextFileSync(file, payload);
        await withFetchServer((req, res) => {
            let body = '';
            req.setEncoding('utf8');
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => res.end(body));
        }, async (port) => {
            const response = await fetch(`http://127.0.0.1:${port}/echo`, {
                method: 'POST',
                body: createReadStream(file) as unknown as BodyInit,
                duplex: 'half',
            });
            strictEqual(await response.text(), payload);
        });
    } finally {
        Deno.removeSync(file);
    }
});

// fetch: redirect by default follows (manual mode keeps opaque-redirect).
Deno.test({ name: 'fetch: follows 302 redirect by default', timeout: 10000 }, async () => {
    await withFetchServer((req, res) => {
        if (req.url === '/redir') { res.statusCode = 302; res.setHeader('location', '/final'); res.end(); return; }
        res.end('final-body');
    }, async (port) => {
        const res = await fetch(`http://127.0.0.1:${port}/redir`);
        strictEqual(res.status, 200);
        strictEqual(res.url, `http://127.0.0.1:${port}/final`);
        strictEqual(await res.text(), 'final-body');
    });
});

Deno.test({ name: 'fetch: non-redirect 3xx responses resolve normally', timeout: 10000 }, async () => {
    await withFetchServer((req, res) => {
        if (req.url === '/no-location') { res.statusCode = 302; res.end('not a redirect'); return; }
        res.statusCode = 304;
        res.setHeader('x-cache', 'hit');
        res.end();
    }, async (port) => {
        const noLocation = await fetch(`http://127.0.0.1:${port}/no-location`);
        strictEqual(noLocation.status, 302);
        strictEqual(await noLocation.text(), 'not a redirect');
        const notModified = await fetch(`http://127.0.0.1:${port}/not-modified`);
        strictEqual(notModified.status, 304);
        strictEqual(notModified.headers.get('x-cache'), 'hit');
        strictEqual(notModified.body, null);
    });
});

Deno.test({ name: 'fetch: redirect error ignores 3xx without Location', timeout: 10000 }, async () => {
    await withFetchServer((_req, res) => {
        res.statusCode = 302;
        res.end('not a redirect');
    }, async (port) => {
        const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'error' });
        strictEqual(response.status, 302);
        strictEqual(await response.text(), 'not a redirect');
    });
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
