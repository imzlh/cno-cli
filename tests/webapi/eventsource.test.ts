import { createServer } from 'node:net';
import { strictEqual, ok } from 'node:assert';
import type { Socket } from 'node:net';
import { withTimeout } from '../_helpers/timeout.ts';

// ============================================================================
// Web API — EventSource (SSE)
// ============================================================================

let canListenTcpPromise: Promise<boolean> | undefined;

function canListenTcp(): Promise<boolean> {
    canListenTcpPromise ??= new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', (error) => {
            if (String(error).includes('EPERM')) {
                resolve(false);
                return;
            }
            reject(error);
        });
        try {
            server.listen(0, '127.0.0.1', () => {
                server.close(() => resolve(true));
            });
        } catch (error) {
            if (String(error).includes('EPERM')) {
                resolve(false);
                return;
            }
            reject(error);
        }
    });
    return canListenTcpPromise;
}

async function waitForMessage(eventSource: EventSource): Promise<MessageEvent> {
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for EventSource message')), 3000);
        eventSource.onmessage = (event) => {
            clearTimeout(timer);
            resolve(event);
        };
        eventSource.onerror = () => {
            clearTimeout(timer);
            reject(new Error('EventSource emitted error before message'));
        };
    });
}

Deno.test('webapi: EventSource constructor attributes and close state', () => {
    const url = 'http://127.0.0.1:1/path';
    for (const withCredentials of [false, true]) {
        const es = withCredentials ? new EventSource(url, { withCredentials }) : new EventSource(url);
        try {
            ok(es instanceof EventTarget);
            strictEqual(es.url, url);
            strictEqual(es.withCredentials, withCredentials);
            strictEqual(es.readyState, EventSource.CONNECTING);
            for (const property of ['onopen', 'onmessage', 'onerror'] as const) {
                const handler = () => {};
                es[property] = handler;
                strictEqual(es[property], handler);
            }
        } finally {
            es.close();
        }
        strictEqual(es.readyState, EventSource.CLOSED);
    }
});

Deno.test({ name: 'EventSource: close cancels a pending secure handshake', timeout: 5000 }, async () => {
    if (!await canListenTcp()) return;

    let accepted: Socket | null = null;
    let receiveClientHello!: () => void;
    const clientHello = new Promise<void>(resolve => { receiveClientHello = resolve; });
    const server = createServer(socket => {
        accepted = socket;
        socket.on('error', () => {});
        socket.once('data', receiveClientHello);
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    const eventSource = new EventSource(`https://127.0.0.1:${port}/`);
    try {
        await withTimeout(clientHello, 2000, 'EventSource client hello');
        const peerClosed = new Promise<void>(resolve => accepted?.once('close', resolve));
        eventSource.close();
        await withTimeout(peerClosed, 1000, 'EventSource cancellation');
        strictEqual(eventSource.readyState, EventSource.CLOSED);
    } finally {
        eventSource.close();
        accepted?.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

Deno.test({ name: 'EventSource upstream: custom and default events preserve data, origin and lastEventId', timeout: 10000 }, async () => {
    if (!await canListenTcp()) return;

    for (const contentType of ['text/event-stream', 'text/event-stream; charset=utf-8']) {
        const controller = new AbortController();
        const server = Deno.serve({
            hostname: '127.0.0.1',
            port: 0,
            signal: controller.signal,
            onListen() {},
        }, () => new Response([
            ': comment is ignored',
            'id: event-7',
            'event: custom',
            'data: first line',
            'data: second:line',
            '',
            'data: {"key":"value"}',
            '',
        ].join('\n'), {
            headers: { 'content-type': contentType },
        }));

        const eventSource = new EventSource(`http://127.0.0.1:${server.addr.port}/`);
        try {
            const custom = new Promise<MessageEvent>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('timed out waiting for custom SSE event')), 3000);
                eventSource.addEventListener('custom', (event) => {
                    clearTimeout(timer);
                    resolve(event as MessageEvent);
                }, { once: true });
            });
            const message = waitForMessage(eventSource);

            const customEvent = await custom;
            strictEqual(customEvent.data, 'first line\nsecond:line');
            strictEqual(customEvent.lastEventId, 'event-7');
            strictEqual(customEvent.origin, `http://127.0.0.1:${server.addr.port}`);

            const messageEvent = await message;
            strictEqual(messageEvent.data, '{"key":"value"}');
            strictEqual(messageEvent.origin, `http://127.0.0.1:${server.addr.port}`);
            strictEqual(messageEvent.lastEventId, 'event-7');
        } finally {
            eventSource.close();
            controller.abort();
            try { await server.finished; } catch {}
        }
    }
});
