import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { serve } from 'bun';

function waitForClose(socket: WebSocket): Promise<void> {
    const deferred = Promise.withResolvers<void>();
    socket.addEventListener('close', () => deferred.resolve(), { once: true });
    socket.addEventListener('error', event => deferred.reject(event), { once: true });
    return deferred.promise;
}

Deno.test({ name: 'bun.serve websocket: upgrade survives handler failure and echoes', timeout: 10000 }, async () => {
    const failure = new Error('after-upgrade');
    const cleanup = Promise.withResolvers<void>();
    let cancelled: unknown;
    let errors = 0;
    const server = serve({
        hostname: '127.0.0.1',
        port: 0,
        websocket: {
            open(socket) { socket.sendText('ready'); },
            message(socket, message) { socket.sendText(`echo:${message}`); },
        },
        async error() {
            errors++;
            return new Response(new ReadableStream({
                cancel(reason) { cancelled = reason; return cleanup.promise; },
            }), { status: 500 });
        },
        fetch(request, current) {
            ok(current.upgrade(request, { data: { role: 'test' } }));
            throw failure;
        },
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    const messages: string[] = [];
    const opened = Promise.withResolvers<void>();
    const firstMessage = Promise.withResolvers<void>();
    socket.addEventListener('open', () => { opened.resolve(); socket.send('ping'); });
    socket.addEventListener('message', event => {
        messages.push(String(event.data));
        if (messages.length === 2) firstMessage.resolve();
    });
    try {
        await opened.promise;
        await firstMessage.promise;
        deepStrictEqual(messages, ['ready', 'echo:ping']);
        strictEqual(errors, 1);
        strictEqual(cancelled, failure);
    } finally {
        cleanup.resolve();
        socket.close();
        await waitForClose(socket).catch(() => {});
        await server.stop();
    }
    strictEqual(server.pendingWebSockets, 0);
});

Deno.test({ name: 'bun.serve websocket: async handler rejection reaches error handler', timeout: 10000 }, async () => {
    const failure = new Error('async websocket failure');
    const reported = Promise.withResolvers<Error>();
    let cancelled = false;
    const server = serve({
        hostname: '127.0.0.1',
        port: 0,
        websocket: {
            async message() { await Promise.resolve(); throw failure; },
            error(error) { reported.resolve(error); },
        },
        fetch(request, current) {
            current.upgrade(request);
            return new Response(new ReadableStream({
                cancel() { cancelled = true; throw new Error('cancel failed'); },
            }));
        },
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    try {
        await new Promise<void>((resolve, reject) => {
            socket.addEventListener('open', () => { socket.send('fail'); resolve(); }, { once: true });
            socket.addEventListener('error', reject, { once: true });
        });
        strictEqual(await reported.promise, failure);
        strictEqual(cancelled, true);
    } finally {
        socket.close();
        await waitForClose(socket).catch(() => {});
        await server.stop();
    }
});

Deno.test({ name: 'bun.serve websocket: topic publish excludes source and stop drains clients', timeout: 10000 }, async () => {
    const server = serve({
        hostname: '127.0.0.1',
        port: 0,
        websocket: {
            open(socket) { socket.subscribe('room'); },
            message(_socket, message) { if (message === 'broadcast') server.publish('room', 'published'); },
        },
        fetch(request, current) {
            if (current.upgrade(request)) return;
            return new Response('not upgraded', { status: 400 });
        },
    });
    const first = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    const second = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    const opened = Promise.withResolvers<void>();
    let count = 0;
    first.onopen = () => { if (++count === 2) opened.resolve(); };
    second.onopen = () => { if (++count === 2) opened.resolve(); };
    const secondMessage = Promise.withResolvers<string>();
    const firstMessages: string[] = [];
    first.onmessage = event => firstMessages.push(String(event.data));
    second.onmessage = event => secondMessage.resolve(String(event.data));
    try {
        await opened.promise;
        first.send('broadcast');
        strictEqual(await secondMessage.promise, 'published');
        await new Promise(resolve => setTimeout(resolve, 20));
        deepStrictEqual(firstMessages, ['published']);
        strictEqual(server.subscriberCount('room'), 2);
    } finally {
        first.close();
        second.close();
        await Promise.all([waitForClose(first), waitForClose(second)]).catch(() => {});
        await server.stop();
    }
    strictEqual(server.pendingWebSockets, 0);
});

Deno.test({ name: 'bun.serve websocket: pressure drains once and keeps connection limits across reload', timeout: 10000 }, async () => {
    const drain = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const results: number[] = [];
    const messages: string[] = [];
    let drainCount = 0;
    let server: ReturnType<typeof serve> | undefined;
    server = serve({
        hostname: '127.0.0.1',
        port: 0,
        websocket: {
            backpressureLimit: 1024,
            open(socket) {
                results.push(socket.sendText('a'.repeat(512)));
                results.push(socket.sendText('b'.repeat(4096)));
                results.push(socket.sendText('c'.repeat(4096)));
                results.push(socket.sendText('d'.repeat(4096)));
                ok(server);
                server.reload({
                    websocket: {
                        backpressureLimit: 8192,
                        message() {},
                        drain() {
                            drainCount++;
                            drain.resolve();
                        },
                    },
                });
                results.push(socket.sendText('e'.repeat(4096)));
            },
        },
        fetch(request, current) {
            current.upgrade(request);
            return new Response(null, { status: 400 });
        },
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    socket.addEventListener('message', event => {
        messages.push(String(event.data));
        if (messages.length === 2) received.resolve();
    });
    try {
        await Promise.all([drain.promise, received.promise]);
        deepStrictEqual(results, [512, -1, 0, 0, 0]);
        deepStrictEqual(messages, ['a'.repeat(512), 'b'.repeat(4096)]);
        strictEqual(drainCount, 1);
    } finally {
        socket.close();
        await waitForClose(socket).catch(() => {});
        await server.stop();
    }
});
