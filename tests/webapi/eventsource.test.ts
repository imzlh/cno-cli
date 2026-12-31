import { createServer } from 'node:net';
import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import type { Socket } from 'node:net';
import { EventSource as SourceEventSource } from '../../cno/src/webapi/sse.ts';
import { setRawConnectionHook } from '../../cno/src/utils/network-hooks.ts';
import type { TcpSocket } from '@cnojs/http/socket';
import { withTimeout } from '../_helpers/timeout.ts';
import { setTimeout, clearTimeout } from 'node:timers';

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
    const accepted: { socket?: Socket } = {};
    let receiveClientHello!: () => void;
    const clientHello = new Promise<void>(resolve => { receiveClientHello = resolve; });
    const server = createServer(socket => {
        accepted.socket = socket;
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
        const peerClosed = new Promise<void>(resolve => accepted.socket?.once('close', resolve));
        eventSource.close();
        await withTimeout(peerClosed, 1000, 'EventSource cancellation');
        strictEqual(eventSource.readyState, EventSource.CLOSED);
    } finally {
        eventSource.close();
        accepted.socket?.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

Deno.test({ name: 'EventSource upstream: custom and default events preserve data, origin and lastEventId', timeout: 10000 }, async () => {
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

Deno.test('EventSource: retired socket callbacks cannot affect its replacement or reenter close', async () => {
    const engine = import.meta.use('engine');
    const opened = Promise.withResolvers<void>();
    const reopened = Promise.withResolvers<void>();
    const sockets: ControlledSocket[] = [];
    class ControlledSocket {
        closed = 0;
        readable?: (bytes: Uint8Array | null) => void;
        failed?: (error: Error) => void;
        async write() {}
        stopReading() {}
        close() { this.closed++; this.failed?.(new Error('closed')); }
        onReadable(readable: (bytes: Uint8Array | null) => void, failed: (error: Error) => void) {
            const initial = !this.readable;
            this.readable = readable;
            this.failed = failed;
            if (initial) queueMicrotask(() => this.readable?.(engine.encodeString('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nretry: 0\n\n')));
        }
    }
    setRawConnectionHook(async () => {
        const socket = new ControlledSocket();
        sockets.push(socket);
        return { socket: socket as unknown as TcpSocket };
    });
    const source = new SourceEventSource('http://eventsource.test/');
    const messages: unknown[] = [];
    let errors = 0;
    source.onopen = () => { if (sockets.length === 1) opened.resolve(); else reopened.resolve(); };
    source.onerror = () => { errors++; };
    source.onmessage = event => messages.push(event.data);
    try {
        await withTimeout(opened.promise, 1000, 'initial SSE connection');
        const old = sockets[0]!;
        old.readable?.(null);
        await withTimeout(reopened.promise, 1000, 'replacement SSE connection');
        const current = sockets[1]!;
        source.onmessage = event => {
            messages.push(event.data);
            if (event.data === 'current') Reflect.apply(Reflect.get(source, 'processChunk'), source,
                [engine.encodeString('\ndata: nested\r\n\r\n')]);
        };
        current.readable?.(engine.encodeString('data: current\r\r'));
        old.readable?.(engine.encodeString('data: stale\n\n'));
        old.failed?.(new Error('late failure'));
        deepStrictEqual(messages, ['current', 'nested']);
        strictEqual(errors, 1);
        strictEqual(current.closed, 0);
        strictEqual(source.readyState, SourceEventSource.OPEN);
        source.close();
        source.close();
        strictEqual(current.closed, 1);
        strictEqual(errors, 1);
    } finally {
        source.close();
        setRawConnectionHook(null);
    }
});

Deno.test({ name: 'EventSource: streaming delimiters, block state and EOF share one parser', timeout: 15000 }, async () => {
    const engine = import.meta.use('engine');
    const maxData = 'x'.repeat(1024 * 1024);
    const scenarios: Array<{
        chunks: string[];
        messages: Array<[string, string, string]>;
        initialBody?: boolean;
        reconnect?: boolean;
        lastId?: string;
        closed?: boolean;
    }> = [
        { chunks: ['data: alpha\r\r'], messages: [['message', 'alpha', '']] },
        { chunks: ['id: kept\r', '\n\r', '\nevent: ignored\r\n\r\ndata: é😀\r', '\n\r', '\n'], messages: [['message', 'é😀', 'kept']] },
        { chunks: ['data:\ndata:\n\n'], messages: [['message', '\n', '']] },
        { chunks: ['data: unfinished'], messages: [], initialBody: true },
        { chunks: ['data: unfinished\n'], messages: [] },
        { chunks: ['retry: 0\nid: kept\n\n'], messages: [], reconnect: true, lastId: 'kept' },
        { chunks: ['retry: 0\n\nid: lost\ndata: unfinished\n'], messages: [], reconnect: true },
        { chunks: ['retry: 0\nid: kept\n\nid:\n\n'], messages: [], reconnect: true },
        { chunks: ['data: ' + maxData, '\n\n'], messages: [['message', maxData, '']] },
        { chunks: ['data: ' + maxData + '\ndata:\n'], messages: [], closed: true },
        { chunks: ['id: ' + maxData + 'xxxxxxx\n\n'], messages: [], closed: true },
    ];
    for (const scenario of scenarios) {
        const finished = Promise.withResolvers<void>();
        const messages: Array<[string, string, string]> = [];
        const requests: string[] = [];
        let attempts = 0;
        setRawConnectionHook(async () => {
            const attempt = ++attempts;
            let headerRead = false;
            let readable: (chunk: Uint8Array | null) => void;
            const chunks = scenario.chunks.map(chunk => engine.encodeString(chunk));
            const contentLength = chunks.reduce((total, chunk) => total + chunk.length, 0);
            return { socket: {
                async write(request: Uint8Array) { requests.push(engine.decodeString(request)); },
                close() {},
                stopReading() {},
                onReadable(callback: (chunk: Uint8Array | null) => void) {
                    readable = callback;
                    if (!headerRead) {
                        headerRead = true;
                        const head = engine.encodeString(attempt > 1 ? 'HTTP/1.1 204 No Content\r\n\r\n' :
                            'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ' + contentLength + '\r\n\r\n');
                        const first = scenario.initialBody ? chunks.shift()! : new Uint8Array(0);
                        const initial = new Uint8Array(head.length + first.length);
                        initial.set(head);
                        initial.set(first, head.length);
                        queueMicrotask(() => readable(initial));
                    } else queueMicrotask(() => {
                        for (const chunk of chunks) readable(chunk);
                        readable(null);
                    });
                },
            } as unknown as TcpSocket };
        });
        const source = new SourceEventSource('http://eventsource.test/');
        source.addEventListener('message', event => {
            const message = event as MessageEvent;
            messages.push([message.type, message.data, message.lastEventId]);
        });
        source.onerror = () => {
            if (!scenario.reconnect || source.readyState === SourceEventSource.CLOSED) finished.resolve();
        };
        try {
            await withTimeout(finished.promise, 1000, 'scripted SSE completion');
            deepStrictEqual(messages, scenario.messages);
            strictEqual(source.readyState, scenario.closed || scenario.reconnect ? SourceEventSource.CLOSED : SourceEventSource.CONNECTING);
            if (scenario.reconnect) strictEqual(requests[1]?.match(/^last-event-id: *(.*)$/im)?.[1]?.trim(), scenario.lastId);
        } finally {
            source.close();
            setRawConnectionHook(null);
        }
    }
});
