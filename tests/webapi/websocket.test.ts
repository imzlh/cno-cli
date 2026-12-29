import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { createServer, type Socket } from 'node:net';
import { close, listenPort } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout.ts';
import { closed, opened, withWebSocketServer } from '../_helpers/websocket.ts';

const ssl = import.meta.use('ssl');
const unavailable = 'ws://127.0.0.1:1/';

Deno.test('WebSocket: constructor rejects invalid URLs, protocol sequences and clients', () => {
    for (const url of ['foo://localhost:4242', unavailable + '#', unavailable + '#foo']) {
        throws(() => new WebSocket(url), DOMException);
    }
    throws(() => new WebSocket(unavailable, ['foo', 'foo']), DOMException);
    throws(() => new WebSocket(unavailable, { protocols: ['foo', 'foo'] }), DOMException);
    throws(() => new WebSocket(unavailable, { client: {} as Deno.HttpClient }), TypeError);
    throws(() => new WebSocket(unavailable, new Set(['has space']) as unknown as string[]), DOMException);
    throws(() => new WebSocket(unavailable, new Set([Symbol('x')]) as unknown as string[]), TypeError);
});

Deno.test({ name: 'WebSocket: authenticated WSS upgrade keeps GET bodyless', timeout: 15000 }, async () => {
    const target = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const identity = ssl.createSelfSignedCert({ commonName: 'ws-client', days: 1 });
    let head = '';
    await withWebSocketServer({
        tls: { ...target, ca: identity.cert, requestCert: true, rejectUnauthorized: true },
        onRequest(request) { head = request; },
    }, async url => {
        const client = Deno.createHttpClient({ ...identity, caCerts: [target.cert] });
        try {
            const socket = new WebSocket(url + 'chat?room=1', {
                client, headers: { 'Content-Length': '17', 'Transfer-Encoding': 'chunked', 'X-Route': 'chat' },
            });
            await opened(socket);
            ok(head.startsWith('GET /chat?room=1 HTTP/1.1\r\n'));
            ok(/^x-route: chat\r?$/im.test(head));
            ok(!/^(content-length|transfer-encoding):/im.test(head));
            const closing = closed(socket);
            socket.close();
            ok((await closing).wasClean);
        } finally {
            client.close();
        }
    });
});

Deno.test('WebSocket: connection failure emits error before abnormal close', async () => {
    const socket = new WebSocket(unavailable);
    const events: string[] = [];
    socket.onerror = () => events.push('error:' + socket.readyState);
    socket.onclose = event => events.push(['close', event.code, event.wasClean, socket.readyState].join(':'));
    await withTimeout(closed(socket));
    deepStrictEqual(events, ['error:3', 'close:1006:false:3']);
});

Deno.test('WebSocket: close coerces and validates arguments before leaving CONNECTING', async () => {
    for (const code of ['1000', 3000.9]) {
        const socket = new WebSocket(unavailable);
        throws(() => socket.close(1001), DOMException);
        throws(() => socket.close(0x1_0000_03e8), DOMException);
        throws(() => socket.close(1000, 'o'.repeat(124)), DOMException);
        strictEqual(socket.readyState, WebSocket.CONNECTING);
        const closing = closed(socket);
        socket.close(code as number, null as unknown as string);
        strictEqual(socket.readyState, WebSocket.CLOSING);
        const event = await withTimeout(closing);
        strictEqual(socket.readyState, WebSocket.CLOSED);
        strictEqual(event.code, 1006);
        strictEqual(event.wasClean, false);
    }
});

Deno.test({ name: 'WebSocket: close cancels a pending secure handshake', timeout: 5000 }, async () => {
    const hello = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    let accepted: Socket | undefined;
    const server = createServer(peer => {
        accepted = peer;
        peer.on('error', () => {});
        peer.once('data', () => hello.resolve());
        peer.once('close', () => disconnected.resolve());
    });
    const port = await listenPort(server);
    try {
        const socket = new WebSocket('wss://127.0.0.1:' + port + '/');
        const closing = closed(socket);
        await withTimeout(hello.promise, 2000, 'WSS client hello');
        socket.close();
        const [event] = await withTimeout(Promise.all([closing, disconnected.promise]), 1000, 'WSS cancellation');
        strictEqual(event.code, 1006);
        strictEqual(socket.readyState, WebSocket.CLOSED);
    } finally {
        accepted?.destroy();
        await close(server);
    }
});

Deno.test({ name: 'WebSocket: rejects invalid or unsolicited handshake headers', timeout: 15000 }, async () => {
    for (const options of [
        { connection: 'notupgrade' },
        { headers: ['Sec-WebSocket-Accept: duplicate'] },
        { headers: ['Sec-WebSocket-Protocol: alpha, beta'] },
        { headers: ['Sec-WebSocket-Extensions: permessage-deflate'] },
    ]) {
        await withWebSocketServer(options, async url => {
            const socket = new WebSocket(url, ['alpha', 'beta']);
            const events: string[] = [];
            socket.onopen = () => events.push('open');
            socket.onerror = () => events.push('error');
            const event = await closed(socket);
            deepStrictEqual(events, ['error']);
            strictEqual(event.code, 1006);
            strictEqual(event.wasClean, false);
        });
    }
});

Deno.test('WebSocket: URL and iterable protocols negotiate before text echo and clean close', () =>
    withWebSocketServer({ headers: ['Sec-WebSocket-Protocol: 2'] }, async url => {
        const socket = new WebSocket(new URL(url + 'chat'), new Set(['alpha', 2]) as unknown as string[]);
        await opened(socket);
        strictEqual(socket.readyState, WebSocket.OPEN);
        strictEqual(socket.url, url + 'chat');
        strictEqual(socket.protocol, '2');
        const reply = Promise.withResolvers<unknown>();
        socket.addEventListener('message', event => reply.resolve(event.data), { once: true });
        socket.send('é');
        strictEqual(socket.bufferedAmount, 2);
        strictEqual(await reply.promise, 'é');
        strictEqual(socket.bufferedAmount, 0);
        const closing = closed(socket);
        socket.close(1000, 'normal');
        strictEqual(socket.bufferedAmount, 0, 'CLOSE does not count as queued application data');
        const event = await closing;
        strictEqual(socket.readyState, WebSocket.CLOSED);
        strictEqual(event.code, 1000);
        strictEqual(event.reason, 'normal');
        strictEqual(event.wasClean, true);
    }));

Deno.test('WebSocket: send converts non-BufferSource values to text', () => withWebSocketServer({}, async url => {
    const socket = new WebSocket(url);
    await opened(socket);
    const replies: unknown[] = [];
    socket.onmessage = event => replies.push(event.data);
    const closing = closed(socket);
    for (const input of [123, null, { value: true }]) socket.send(input as unknown as string);
    throws(() => socket.send(Symbol('x') as unknown as string), TypeError);
    socket.close();
    ok((await closing).wasClean);
    deepStrictEqual(replies, ['123', 'null', '[object Object]']);
}));

Deno.test('WebSocket: binaryType controls delivery and send snapshots the view', () => withWebSocketServer({}, async url => {
    const socket = new WebSocket(url);
    await opened(socket);
    const first = Promise.withResolvers<unknown>();
    socket.onmessage = event => first.resolve(event.data);
    const source = new Uint8Array([0, 102, 111, 111, 0]);
    socket.send(source.subarray(1, 4));
    source.fill(0);
    const blob = await first.promise;
    ok(blob instanceof Blob);
    strictEqual(await blob.text(), 'foo');

    socket.binaryType = 'arraybuffer';
    const replies: unknown[] = [];
    socket.onmessage = event => replies.push(event.data);
    const closing = closed(socket);
    const binary = new Uint8Array([98, 97, 114]);
    socket.send(blob);
    strictEqual(socket.bufferedAmount, blob.size);
    socket.send('second');
    socket.send(binary.buffer);
    binary.fill(0);
    socket.close(1000, 'done');
    const event = await closing;
    strictEqual(event.wasClean, true);
    strictEqual(socket.bufferedAmount, 0);
    deepStrictEqual(replies, [new Uint8Array([102, 111, 111]).buffer, 'second', new Uint8Array([98, 97, 114]).buffer]);
}));

Deno.test('WebSocket: missing CLOSE response becomes an abnormal empty-reason close', () =>
    withWebSocketServer({ onUpgrade: peer => peer.resume() }, async url => {
        const socket = new WebSocket(url);
        await opened(socket);
        const events: string[] = [];
        socket.onerror = () => events.push('error');
        socket.onclose = () => events.push('close');
        const closing = closed(socket);
        socket.close(1000, 'local reason');
        const event = await closing;
        deepStrictEqual(events, ['error', 'close']);
        strictEqual(event.code, 1006);
        strictEqual(event.reason, '');
        strictEqual(event.wasClean, false);
    }));

Deno.test('WebSocketStream: text and binary echoes drain before clean writer close', () =>
    withWebSocketServer({ headers: ['Sec-WebSocket-Protocol: chat'] }, async url => {
        const stream = new WebSocketStream(url, { protocols: ['chat'] });
        const { readable, writable, protocol } = await stream.opened;
        strictEqual(protocol, 'chat');
        const reader = readable.getReader();
        const writer = writable.getWriter();
        const binary = new Uint8Array([0, 0xff, 17]);
        try {
            await writer.write('hello');
            await writer.write(binary);
            await writer.close();
            strictEqual((await reader.read()).value, 'hello');
            deepStrictEqual((await reader.read()).value, binary);
            strictEqual((await reader.read()).done, true);
            strictEqual((await stream.closed).reason, '');
        } finally {
            reader.releaseLock();
            writer.releaseLock();
        }
    }));

Deno.test('WebSocketStream: abnormal connection rejects opened and closed', async () => {
    const stream = new WebSocketStream(unavailable);
    await withTimeout(Promise.all([rejects(stream.opened), rejects(stream.closed)]));
});
