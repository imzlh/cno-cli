import { rejects, strictEqual } from 'node:assert';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { getFetchHook, setFetchHook } from '../../cno/src/utils/network-hooks.ts';
import { fetch as observedFetch } from '../../cno/src/webapi/fetch/perform.ts';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withServer } from '../_helpers/network.ts';
import { withTempPath } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test('fetch: GET and HEAD reject request bodies', async () => {
    for (const method of ['GET', 'HEAD']) await rejects(fetch('http://127.0.0.1/', { method, body: 'x' }), TypeError);
});

Deno.test('fetch: empty statuses have no body and ordinary responses are single-use', () => withServer(createServer((request, response) => {
    if (request.url === '/empty') response.writeHead(204).end();
    else response.end('café');
}), async port => {
    const origin = 'http://127.0.0.1:' + port;
    const empty = await fetch(origin + '/empty');
    strictEqual(empty.status, 204);
    strictEqual(empty.body, null);
    await rejects(empty.json(), SyntaxError);
    strictEqual(await empty.text(), '');
    const response = await fetch(origin);
    strictEqual(decodeUtf8(await response.arrayBuffer()), 'café');
    await rejects(response.text(), TypeError);
}));

Deno.test({ name: 'fetch: a 205 with unexpected bytes drains without waiting for a body reader', timeout: 10000 }, async () => {
    const previous = getFetchHook();
    const finished = Promise.withResolvers<boolean>();
    const server = createTcpServer(socket => {
        socket.on('error', () => socket.destroy());
        socket.once('data', () => {
            socket.write('HTTP/1.1 205 Reset Content\r\nContent-Length: 1048576\r\nConnection: close\r\n\r\n');
            socket.end(new Uint8Array(1024 * 1024));
        });
    });
    setFetchHook({ onFinished: event => finished.resolve(event.success) });
    try {
        await withServer(server, async port => {
            const controller = new AbortController();
            try {
                const response = await observedFetch('http://127.0.0.1:' + port, { signal: controller.signal });
                strictEqual(response.status, 205);
                strictEqual(response.body, null);
                strictEqual(await withTimeout(finished.promise, 3000, '205 drain'), true);
            } finally {
                controller.abort();
            }
        });
    } finally {
        setFetchHook(previous);
    }
});

Deno.test({ name: 'fetch: abort from another response callback closes the stalled connection', timeout: 10000 }, async () => {
    const controller = new AbortController();
    const reason = new Error('stop stalled response');
    const previous = getFetchHook();
    const closed = Promise.withResolvers<void>();
    let stalled: Socket | undefined;
    const server = createServer((request, response) => {
        if (request.url !== '/stall') return response.end('trigger');
        stalled = request.socket;
        stalled.once('close', closed.resolve);
        response.write('first');
    });
    await withServer(server, async port => {
        try {
            const origin = 'http://127.0.0.1:' + port;
            const response = await observedFetch(origin + '/stall', { signal: controller.signal });
            const reader = response.body!.getReader();
            strictEqual(decodeUtf8((await reader.read()).value!), 'first');
            const pending = rejects(reader.read(), error => error === reason);
            setFetchHook({ onData: () => controller.abort(reason) });
            strictEqual(await (await observedFetch(origin)).text(), 'trigger');
            await withTimeout(Promise.all([pending, closed.promise]), 3000, 'aborted response cleanup');
        } finally {
            setFetchHook(previous);
            controller.abort(reason);
            stalled?.destroy();
        }
    });
});

Deno.test('fetch upstream node: accepts fs ReadStream request bodies', () => withTempPath('fetch-readstream', async file => {
    const payload = 'node stream body\nsecond line';
    Deno.writeTextFileSync(file, payload);
    await withServer(createServer((request, response) => request.pipe(response)), async port => {
        const init = { method: 'POST', body: createReadStream(file) as unknown as BodyInit, duplex: 'half' as const };
        const response = await fetch('http://127.0.0.1:' + port, init);
        strictEqual(await response.text(), payload);
    });
}));

Deno.test('fetch: follows only redirects with Location and discards intermediate bodies', () => withServer(createServer((request, response) => {
    switch (request.url) {
        case '/redirect': return response.writeHead(302, { location: '/final' }).end('intermediate');
        case '/no-location': return response.writeHead(302).end('not a redirect');
        case '/not-modified': return response.writeHead(304, { 'x-cache': 'hit' }).end();
        default: response.end('final-body');
    }
}), async port => {
    const origin = 'http://127.0.0.1:' + port;
    const response = await fetch(origin + '/redirect');
    strictEqual(response.status, 200);
    strictEqual(response.url, origin + '/final');
    strictEqual(await response.text(), 'final-body');
    for (const redirect of ['follow', 'error'] as const) {
        const noLocation = await fetch(origin + '/no-location', { redirect });
        strictEqual(noLocation.status, 302);
        strictEqual(await noLocation.text(), 'not a redirect');
    }
    const notModified = await fetch(origin + '/not-modified');
    strictEqual(notModified.status, 304);
    strictEqual(notModified.headers.get('x-cache'), 'hit');
    strictEqual(notModified.body, null);
}));
