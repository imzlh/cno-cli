import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { serve } from 'bun';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

async function waitFor(condition: () => boolean, message: string): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!condition()) {
        if (Date.now() >= deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 1));
    }
}

Deno.test({ name: 'bun.serve lifecycle: tracks concurrent handlers and response bodies through graceful stop', timeout: 5000 }, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const releaseBody = Promise.withResolvers<void>();
    const requests = new Map<string, Request>();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const server = serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
            await Promise.resolve();
            const path = new URL(request.url).pathname;
            requests.set(path, request);
            if (path === '/held') {
                entered.resolve();
                await release.promise;
                return new Response('released');
            }
            return new Response(new ReadableStream({
                async pull(controller) {
                    if (!body) {
                        body = controller;
                        controller.enqueue(encodeUtf8('first-'));
                        controller.enqueue(encodeUtf8('second'));
                    } else {
                        await releaseBody.promise;
                        controller.close();
                    }
                },
            }));
        },
    });
    const observer = serve({ hostname: '127.0.0.1', port: 0, fetch() { return new Response('unused'); } });
    try {
        strictEqual(server.requestIP(new Request(server.url)), null);
        throws(() => server.requestIP({} as Request), TypeError);
        const held = fetch(new URL('/held', server.url));
        await entered.promise;
        strictEqual(server.pendingRequests, 1);
        const heldRequest = requests.get('/held')!;
        const peer = server.requestIP(heldRequest)!;
        strictEqual(peer.address, '127.0.0.1');
        strictEqual(peer.family, 'IPv4');
        ok(peer.port > 0 && peer.port !== server.port);
        deepStrictEqual(observer.requestIP(heldRequest), peer);
        strictEqual(observer.pendingRequests, 0);
        strictEqual(server.requestIP(heldRequest.clone()), null);
        const anotherPeer = server.requestIP(heldRequest);
        deepStrictEqual(anotherPeer, peer);
        notStrictEqual(anotherPeer, peer);
        peer.address = 'changed';
        strictEqual(server.requestIP(heldRequest)?.address, '127.0.0.1');

        const streaming = await fetch(new URL('/stream', server.url));
        strictEqual(streaming.status, 200);
        const text = streaming.text();
        let stopped = false;
        const stop = server.stop().then(() => { stopped = true; });
        await Promise.resolve();
        strictEqual(server.pendingRequests, 2);
        strictEqual(stopped, false);

        release.resolve();
        strictEqual(await (await held).text(), 'released');
        await waitFor(() => server.pendingRequests === 1, 'finished handler remained pending');
        strictEqual(server.requestIP(heldRequest), null);
        strictEqual(observer.requestIP(heldRequest), null);
        ok(server.requestIP(requests.get('/stream')!));
        strictEqual(stopped, false);
        releaseBody.resolve();
        strictEqual(await text, 'first-second');
        await stop;
        strictEqual(stopped, true);
        strictEqual(server.pendingRequests, 0);
        strictEqual(server.requestIP(requests.get('/stream')!), null);
        strictEqual(server.ref(), server);
        strictEqual(server.unref(), server);
    } finally {
        release.resolve();
        releaseBody.resolve();
        try { body?.close(); } catch {}
        await server.stop();
        await observer.stop();
    }
});

Deno.test({ name: 'bun.serve lifecycle: stop escalates while a handler and a WebSocket are active', timeout: 6000 }, async () => {
    const entered = Promise.withResolvers<Request>();
    const release = Promise.withResolvers<Response>();
    const echo = Promise.withResolvers<string>();
    const closed = Promise.withResolvers<CloseEvent>();
    const server = serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request, current) {
            if (current.upgrade(request)) return;
            entered.resolve(request);
            return release.promise;
        },
        websocket: { message(socket, message) { socket.send(message); } },
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    socket.onmessage = event => echo.resolve(event.data);
    socket.onclose = closed.resolve;
    try {
        await new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = reject;
        });
        const pending = rejects(fetch(server.url));
        const request = await entered.promise;
        let stopped = false;
        const graceful = server.stop().then(() => { stopped = true; });
        socket.send('still open');
        strictEqual(await withTimeout(echo.promise, 1500), 'still open');
        strictEqual(stopped, false);
        strictEqual(server.pendingRequests, 1);
        strictEqual(server.pendingWebSockets, 1);

        await withTimeout(Promise.all([server.stop(true), graceful, pending]), 2000, 'force stop waited for the handler');
        strictEqual(request.signal.aborted, true);
        strictEqual(server.pendingRequests, 0);
        strictEqual(server.pendingWebSockets, 0);
        const event = await withTimeout(closed.promise, 1000);
        strictEqual(event.code, 1001);
        strictEqual(event.reason, 'Server closed');
    } finally {
        release.resolve(new Response('late'));
        socket.close();
        await server.stop(true);
    }
});

Deno.test({ name: 'bun.serve lifecycle: force stop flushes a queued close without a peer reply', timeout: 5000 }, async () => {
    const opened = Promise.withResolvers<void>();
    const closes: [number, string][] = [];
    const server = serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request, current) { current.upgrade(request); },
        websocket: {
            open(socket) {
                socket.send('ok');
                socket.close(3003, 'bye');
                opened.resolve();
            },
            close(_socket, code, reason) { closes.push([code, reason]); },
        },
    });
    const peer = await Deno.connect({ hostname: '127.0.0.1', port: server.port });
    try {
        await peer.write(encodeUtf8('GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
        await withTimeout(opened.promise, 1500);
        const stop = server.stop(true);
        strictEqual(server.stop(true), stop);
        await withTimeout(stop, 1500);
        deepStrictEqual(closes, [[3003, 'bye']]);
        const received = await withTimeout(new Response(peer.readable).bytes(), 1000);
        const headerEnd = decodeUtf8(received).indexOf('\r\n\r\n') + 4;
        deepStrictEqual([...received.subarray(headerEnd)], [0x81, 2, ...encodeUtf8('ok'), 0x88, 5, 0x0b, 0xbb, ...encodeUtf8('bye')]);
    } finally {
        peer.close();
        await server.stop(true);
    }
});

Deno.test({ name: 'bun.serve lifecycle: releases HEAD and recovered errors after transport completion', timeout: 5000 }, async () => {
    const cancelled = Promise.withResolvers<void>();
    let request!: Request;
    let errorPending = 0;
    let errorAddress: unknown;
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const server = serve({
        hostname: '127.0.0.1', port: 0,
        fetch(current) {
            request = current;
            if (current.method === 'HEAD') {
                return new Response(new ReadableStream({
                    cancel() { cancelled.resolve(); return new Promise(() => {}); },
                }));
            }
            throw new Error('recoverable');
        },
        error() {
            errorPending = server.pendingRequests;
            errorAddress = server.requestIP(request);
            return new Response(new ReadableStream({
                start(controller) { body = controller; controller.enqueue(encodeUtf8('recovered')); },
            }), { status: 503 });
        },
    });
    try {
        const head = await fetch(server.url, { method: 'HEAD' });
        strictEqual(await head.text(), '');
        await cancelled.promise;
        await waitFor(() => server.pendingRequests === 0, 'HEAD waited for producer cancellation');
        strictEqual(server.requestIP(request), null);

        const response = await fetch(server.url);
        strictEqual(response.status, 503);
        strictEqual(errorPending, 1);
        ok(errorAddress);
        strictEqual(server.pendingRequests, 1);
        const text = response.text();
        body.close();
        strictEqual(await text, 'recovered');
        await waitFor(() => server.pendingRequests === 0, 'recovered response remained pending');
        strictEqual(server.requestIP(request), null);
    } finally {
        try { body?.close(); } catch {}
        await server.stop();
    }
});

Deno.test({ name: 'bun.serve lifecycle: disconnect clears requests without waiting for producer cancellation', timeout: 5000 }, async () => {
    const cancelled = Promise.withResolvers<void>();
    let request!: Request;
    let abortedAddress: unknown = 'not aborted';
    const server = serve({
        hostname: '127.0.0.1', port: 0,
        fetch(current) {
            request = current;
            current.signal.addEventListener('abort', () => { abortedAddress = server.requestIP(current); }, { once: true });
            return new Response(new ReadableStream({
                start(controller) { controller.enqueue(encodeUtf8('started')); },
                cancel() { cancelled.resolve(); return new Promise(() => {}); },
            }));
        },
    });
    const controller = new AbortController();
    try {
        const response = await fetch(server.url, { signal: controller.signal });
        const reader = response.body!.getReader();
        strictEqual(decodeUtf8((await reader.read()).value!), 'started');
        strictEqual(server.pendingRequests, 1);
        ok(server.requestIP(request));
        controller.abort();
        await reader.read().catch(() => {});
        await cancelled.promise;
        await waitFor(() => server.pendingRequests === 0, 'disconnected request remained pending');
        strictEqual(abortedAddress, null);
        strictEqual(server.requestIP(request), null);
    } finally {
        controller.abort();
        await server.stop();
    }
});

Deno.test({ name: 'bun.serve lifecycle: upgrade retires the HTTP address and request count before socket close', timeout: 5000 }, async () => {
    let request!: Request;
    let beforeUpgrade: unknown;
    let afterUpgrade: unknown;
    let errors = 0;
    const server = serve({
        hostname: '127.0.0.1', port: 0,
        fetch(current, server) {
            request = current;
            beforeUpgrade = server.requestIP(current);
            if (!server.upgrade(current)) return new Response('upgrade failed', { status: 400 });
            afterUpgrade = server.requestIP(current);
            throw new Error('after upgrade');
        },
        error() { errors++; return new Response('ignored'); },
        websocket: { message() {} },
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    try {
        await new Promise<void>((resolve, reject) => {
            socket.addEventListener('open', () => resolve(), { once: true });
            socket.addEventListener('error', reject, { once: true });
        });
        ok(beforeUpgrade);
        strictEqual(afterUpgrade, null);
        strictEqual(server.requestIP(request), null);
        await waitFor(() => server.pendingRequests === 0, 'upgrade remained an HTTP request');
        strictEqual(server.pendingWebSockets, 1);
        strictEqual(errors, 1);
    } finally {
        const closed = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));
        socket.close();
        await closed;
        await server.stop();
    }
    strictEqual(server.pendingRequests, 0);
    strictEqual(server.pendingWebSockets, 0);
});

Deno.test({ name: 'bun.serve lifecycle: ref and unref control listener ownership', timeout: 40000 }, async () => {
    for (const refAgain of [false, true]) {
        const source = `
            import { serve } from 'bun';
            const server = serve({ hostname: '127.0.0.1', port: 0, fetch() { return new Response('unused'); } });
            server.unref();
            ${refAgain ? 'server.ref();' : ''}
            const timer = setTimeout(() => { console.log('timer'); void server.stop(); }, 100);
            timer.unref();
            console.log('ready');
        `;
        const child = new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
            args: ['eval', '--no-lock', source], stdout: 'piped', stderr: 'piped',
        }).spawn();
        const label = refAgain ? 'server.ref()' : 'server.unref()';
        const ready = Promise.withResolvers<void>();
        async function readStdout(): Promise<string> {
            let stdout = '';
            for await (const chunk of child.stdout) {
                stdout += decodeUtf8(chunk);
                if (stdout.startsWith('ready\n')) ready.resolve();
            }
            return stdout;
        }
        const completed = Promise.all([child.status, readStdout(), child.stderr.text()]);
        try {
            await withTimeout(Promise.race([ready.promise, completed]), 15000, `${label} child startup`);
            const [status, stdout, stderr] = await withTimeout(completed, 2500, `${label} child exit after ready`);
            strictEqual(status.code, 0, stderr || `${label} exited with ${status.signal ?? status.code}`);
            strictEqual(stdout, refAgain ? 'ready\ntimer\n' : 'ready\n');
        } catch (error) {
            try { child.kill('SIGKILL'); } catch {}
            await withTimeout(child.status, 2000, `${label} child cleanup`);
            throw error;
        }
    }
});
