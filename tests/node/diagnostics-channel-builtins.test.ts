import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import * as dc from 'node:diagnostics_channel';
import http from 'node:http';
import * as https from 'node:https';
import net from 'node:net';
import { withServer } from '../_helpers/network.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const ssl = import.meta.use('ssl');
const streams = import.meta.use('streams');

type Captured = { name: string; keys: string[]; message: unknown };

async function capture(
    names: string[],
    run: (seen: Captured[]) => Promise<void>,
    onPublish?: (name: string, message: unknown) => void,
): Promise<Captured[]> {
    const seen: Captured[] = [];
    const handler = (message: unknown, channelName: string | symbol) => {
        const name = String(channelName);
        const keys = message && typeof message === 'object' ? Object.keys(message).sort() : [];
        seen.push({ name, keys, message });
        onPublish?.(name, message);
    };
    for (const name of names) dc.subscribe(name, handler);
    try {
        await run(seen);
    } finally {
        for (const name of names) dc.unsubscribe(name, handler);
    }
    return seen;
}

function publication(seen: Captured[], name: string, keys: string[]) {
    const matches = seen.filter(entry => entry.name === name);
    strictEqual(matches.length, 1, name);
    deepStrictEqual(matches[0].keys, keys, name);
    return matches[0].message as Record<string, unknown>;
}

async function get(port: number, path = '/', secure = false) {
    const { promise, resolve, reject } = Promise.withResolvers<{ request: http.ClientRequest; response: http.IncomingMessage; body: string }>();
    const read = (response: http.IncomingMessage) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.once('error', reject);
        response.once('end', () => resolve({ request, response, body }));
    };
    const request = secure
        ? https.request('https://127.0.0.1:' + port + path, { rejectUnauthorized: false }, read)
        : http.get({ host: '127.0.0.1', port, path }, read);
    request.once('error', reject);
    try {
        if (secure) request.end();
        return await withTimeout(promise, 5000, 'HTTP response');
    } catch (error) {
        request.destroy();
        throw error;
    }
}

const clientChannels = ['http.client.request.created', 'http.client.request.start', 'http.client.response.finish'];
const serverChannels = ['http.server.response.created', 'http.server.request.start', 'http.server.response.finish'];
const socketChannels = ['net.client.socket', 'net.server.socket'];

for (const secure of [false, true]) {
    Deno.test({ name: 'dc builtins: ' + (secure ? 'https' : 'http') + ' channels carry the actual requests and responses in order', timeout: 20000 }, async () => {
        const path = secure ? '/tls' : '/srv';
        const status = secure ? 202 : 201;
        const payload = secure ? 'tls-ok' : 'payload';
        const channels = [...clientChannels, ...serverChannels];
        if (!secure) channels.push('net.client.socket');
        await capture(channels, async seen => {
            const finished = Promise.withResolvers<{ incoming: http.IncomingMessage; outgoing: http.ServerResponse }>();
            let publishedAtHandler = 0;
            const serve = (incoming: http.IncomingMessage, outgoing: http.ServerResponse) => {
                publishedAtHandler = seen.filter(entry => entry.name === 'http.server.request.start').length;
                outgoing.once('finish', () => finished.resolve({ incoming, outgoing }));
                outgoing.statusCode = status;
                outgoing.setHeader('x-probe', 'yes');
                outgoing.end(payload);
            };
            const server = secure
                ? https.createServer(ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 }), serve)
                : http.createServer(serve);
            await withServer(server, async port => {
                const { request, response, body } = await get(port, path, secure);
                const { incoming, outgoing } = await withTimeout(finished.promise);
                const published = seen.map(entry => entry.name);
                deepStrictEqual(published.filter(name => name.startsWith('http.client.')), clientChannels);
                deepStrictEqual(published.filter(name => name.startsWith('http.server.')), serverChannels);
                strictEqual(body, payload);
                strictEqual(request.method, 'GET');
                strictEqual(request.path, path);
                strictEqual(request.protocol, secure ? 'https:' : 'http:');
                strictEqual(response.statusCode, status);
                strictEqual(response.headers['x-probe'], 'yes');
                strictEqual(publication(seen, 'http.client.request.created', ['request']).request, request);
                strictEqual(publication(seen, 'http.client.request.start', ['request']).request, request);
                const finish = publication(seen, 'http.client.response.finish', ['request', 'response']);
                strictEqual(finish.request, request);
                strictEqual(finish.response, response);
                if (!secure) publication(seen, 'net.client.socket', ['socket']);

                strictEqual(publishedAtHandler, 1, 'request.start must precede the request listener');
                const created = publication(seen, 'http.server.response.created', ['request', 'response']);
                strictEqual(created.request, incoming);
                strictEqual(created.response, outgoing);
                strictEqual(outgoing.req, incoming);
                strictEqual(incoming.url, path);
                strictEqual(incoming.method, 'GET');
                strictEqual(outgoing.writableEnded, true);
                for (const channel of ['http.server.request.start', 'http.server.response.finish']) {
                    const published = publication(seen, channel, ['request', 'response', 'server', 'socket']);
                    strictEqual(published.server, server);
                    strictEqual(published.request, incoming);
                    strictEqual(published.response, outgoing);
                }
            });
        });
    });
}

Deno.test({ name: 'dc builtins: request.error preserves listener counts and precedes the error event', timeout: 15000 }, async () => {
    const reserved = new streams.TCP();
    try {
        reserved.bind({ ip: '127.0.0.1', port: 0 });
        const options = { host: '127.0.0.1', port: reserved.sockname.port, path: '/' };
        const baseline = http.get(options);
        const listenerCount = baseline.listenerCount('error');
        await withTimeout(new Promise<void>(resolve => baseline.once('error', () => resolve())), 5000);
        await capture(['http.client.request.error'], async seen => {
            const request = http.get(options);
            const instrumented = request.listenerCount('error');
            const closed = new Promise<void>(resolve => request.once('close', () => resolve()));
            let publishedAtError = 0;
            const failure = new Promise<NodeJS.ErrnoException>(resolve => request.once('error', error => {
                publishedAtError = seen.length;
                resolve(error);
            }));
            const [error] = await withTimeout(Promise.all([failure, closed]), 5000);
            const failed = publication(seen, 'http.client.request.error', ['error', 'request']);
            strictEqual(instrumented, listenerCount);
            strictEqual(publishedAtError, 1);
            strictEqual(failed.request, request);
            strictEqual(failed.error, error);
            strictEqual(request.method, 'GET');
            ok(error instanceof Error);
            strictEqual(error.code, 'ECONNREFUSED');
        });
    } finally {
        reserved.close();
    }
});

Deno.test('dc builtins: net socket payloads preserve connect and accept publication order', async () => {
    const order: string[] = [];
    let connectingAtPublish: boolean | undefined;
    let accepted: net.Socket | undefined;
    const server = net.createServer(socket => {
        order.push('connection');
        accepted = socket;
        socket.resume();
    });
    await withServer(server, async port => {
        await capture(socketChannels, async seen => {
            const client = net.connect(port, '127.0.0.1', () => client.end());
            client.resume();
            try {
                await withTimeout(new Promise<void>((resolve, reject) => {
                    client.once('close', () => resolve());
                    client.once('error', reject);
                }));
            } finally {
                client.destroy();
            }
            strictEqual(connectingAtPublish, false, 'publish before connect() starts dialling');
            strictEqual(publication(seen, 'net.client.socket', ['socket']).socket, client);
            strictEqual(publication(seen, 'net.server.socket', ['socket']).socket, accepted);
            ok(accepted?.remoteAddress);
            deepStrictEqual(order, ['connection', 'channel']);
        }, (name, message) => {
            if (name === 'net.client.socket') connectingAtPublish = (message as { socket: net.Socket }).socket.connecting;
            else order.push('channel');
        });
    });
});

Deno.test('dc builtins: no publish reaches a channel after unsubscribe', async () => {
    let afterUnsubscribe = 0;
    const names = [...clientChannels, ...serverChannels, ...socketChannels];
    const handler = () => { afterUnsubscribe++; };
    await withServer(http.createServer((_req, res) => res.end('u')), async port => {
        for (const name of names) dc.subscribe(name, handler);
        for (const name of names) {
            strictEqual(dc.unsubscribe(name, handler), true, name);
            strictEqual(dc.hasSubscribers(name), false, name);
        }
        await get(port);
    });
    strictEqual(afterUnsubscribe, 0);
});

Deno.test('dc builtins: node has no dns.lookup diagnostics channels', async () => {
    const names = ['dns.lookup.start', 'dns.lookup.end', 'dns.lookup.error'];
    const seen = await capture(names, async () => {
        for (const name of names) strictEqual(dc.hasSubscribers(name), true);
        const dns = await import('node:dns');
        await new Promise<void>(resolve => dns.lookup('localhost', () => resolve()));
    });
    strictEqual(seen.length, 0);
});
