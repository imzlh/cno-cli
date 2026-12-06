/**
 * EventSource / WebSocket over a proxy.
 *
 * Load the clients from the same source graph as the connection hook so the
 * proxy fixtures control the clients under test.
 */
import { ok, strictEqual } from 'node:assert';
import { createServer, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { setRawConnectionHook } from '../../cno/src/utils/network-hooks.ts';
import { createProxyConnector, type ProxyConfig, type ProxyType } from '../../cno/src/utils/proxy.ts';
import { close as closeServer } from '../_helpers/network';
import { handleHttpProxySocket, handleTargetSocket, listenServer, type HttpProxyRequests, type ListeningServer } from '../_helpers/proxy-fixture';

const ssl = import.meta.use('ssl');

const runtimeGlobals = {
    Event: globalThis.Event,
    EventTarget: globalThis.EventTarget,
    CloseEvent: globalThis.CloseEvent,
    MessageEvent: globalThis.MessageEvent,
    EventSource: globalThis.EventSource,
    WebSocket: globalThis.WebSocket,
} as const;

const { EventSource } = await import('../../cno/src/webapi/sse.ts');
const { WebSocket } = await import('../../cno/src/webapi/websocket.ts');

// --- fixtures ----------------------------------------------------------------

function handleClientTargetSocket(socket: Socket): void {
    handleTargetSocket(socket);
    socket.on('error', () => {});
}

async function startTargetServer(): Promise<ListeningServer | null> {
    return listenServer(createServer(handleClientTargetSocket));
}

async function startSecureTargetServer(): Promise<(ListeningServer & { cert: string }) | null> {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const server = createTlsServer({ cert, key }, handleClientTargetSocket);
    server.on('tlsClientError', () => {});
    const listening = await listenServer(server);
    return listening ? { ...listening, cert } : null;
}

async function startHttpProxy(): Promise<(ListeningServer & HttpProxyRequests) | null> {
    const requests: HttpProxyRequests = { connects: [], forwards: [], authorizations: [] };
    const listening = await listenServer(createServer((socket: Socket) => {
        handleHttpProxySocket(socket, requests);
        socket.on('error', () => {});
    }));
    return listening ? { ...listening, ...requests } : null;
}

/**
 * Install the proxy connector.
 *
 * `trustRoots` keeps the WSS case honest now that the raw path verifies by
 * default: `new WebSocket(url)` takes no TLS options, so the trust decision has
 * to ride on the connector the test installs. The fixture certificate is named
 * as a root rather than verification being switched off.
 */
function useProxy(type: ProxyType, port: number, extras: Partial<ProxyConfig> = {}, trustRoots?: string[]): void {
    const scheme = type === 'https' ? 'https' : type.startsWith('socks') ? type : 'http';
    const config: ProxyConfig = { url: `${scheme}://127.0.0.1:${port}`, type, ...extras };
    setRawConnectionHook(createProxyConnector(() => config, trustRoots ? { caCerts: trustRoots } : undefined));
}

/** Resolve on the first message, reject on error, and never hang forever. */
function firstMessage(source: { onmessage: unknown; onerror: unknown }, label: string, ms = 8000): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} produced no message within ${ms}ms`)), ms);
        Reflect.set(source, 'onmessage', (event: { data: string }) => { clearTimeout(timer); resolve(event.data); });
        Reflect.set(source, 'onerror', () => { clearTimeout(timer); reject(new Error(`${label} failed`)); });
    });
}

// --- tests -------------------------------------------------------------------

Deno.test('proxy clients: importing source clients preserves the installed Web APIs', () => {
    for (const [name, ctor] of Object.entries(runtimeGlobals)) {
        strictEqual(Reflect.get(globalThis, name), ctor, name);
    }
});

Deno.test({ name: 'EventSource: receives SSE through HTTP proxy', timeout: 15000 }, async () => {
    const target = await startTargetServer();
    if (!target) return;
    const proxy = await startHttpProxy();
    if (!proxy) { await closeServer(target.server); return; }
    useProxy('http', proxy.port);
    const eventSource = new EventSource(`http://127.0.0.1:${target.port}/sse`);
    try {
        strictEqual(await firstMessage(eventSource, 'EventSource'), 'proxy-sse');
        // Plain http: target => absolute-form forwarding, never CONNECT.
        strictEqual(proxy.connects.length, 0);
        strictEqual(proxy.forwards.length, 1);
        ok(proxy.forwards[0]!.endsWith('/sse'));
    } finally {
        eventSource.close();
        setRawConnectionHook(null);
        await Promise.all([closeServer(proxy.server), closeServer(target.server)]);
    }
});

Deno.test({ name: 'EventSource: sends Proxy-Authorization through HTTP proxy', timeout: 15000 }, async () => {
    const target = await startTargetServer();
    if (!target) return;
    const proxy = await startHttpProxy();
    if (!proxy) { await closeServer(target.server); return; }
    useProxy('http', proxy.port, { user: 'u', pass: 'p' });
    const eventSource = new EventSource(`http://127.0.0.1:${target.port}/sse`);
    try {
        strictEqual(await firstMessage(eventSource, 'EventSource'), 'proxy-sse');
        strictEqual(proxy.authorizations[0], `Basic ${btoa('u:p')}`);
    } finally {
        eventSource.close();
        setRawConnectionHook(null);
        await Promise.all([closeServer(proxy.server), closeServer(target.server)]);
    }
});

Deno.test({ name: 'WebSocket: upgrades and receives a frame through HTTP proxy', timeout: 15000 }, async () => {
    const target = await startTargetServer();
    if (!target) return;
    const proxy = await startHttpProxy();
    if (!proxy) { await closeServer(target.server); return; }
    useProxy('http', proxy.port);
    const socket = new WebSocket(`ws://127.0.0.1:${target.port}/ws`);
    try {
        strictEqual(await firstMessage(socket, 'WebSocket'), 'proxy-ws');
        strictEqual(proxy.connects.length, 0);
        strictEqual(proxy.forwards.length, 1);
        // ws: is rewritten to http: for the absolute-form request-target.
        ok(proxy.forwards[0]!.startsWith('http://'));
    } finally {
        try { socket.close(); } catch { /* already closing */ }
        setRawConnectionHook(null);
        await Promise.all([closeServer(proxy.server), closeServer(target.server)]);
    }
});

Deno.test({ name: 'WebSocket: WSS uses CONNECT, TLS, upgrade and frames', timeout: 15000 }, async () => {
    const target = await startSecureTargetServer();
    if (!target) return;
    const proxy = await startHttpProxy();
    if (!proxy) { await closeServer(target.server); return; }
    // The target certificate is self-signed, so the test names it as a trust
    // root. Before the raw path verified anything this passed only because no
    // check ran at all.
    useProxy('http', proxy.port, {}, [target.cert]);
    const socket = new WebSocket(`wss://127.0.0.1:${target.port}/ws`);
    try {
        strictEqual(await firstMessage(socket, 'WSS WebSocket'), 'proxy-ws');
        strictEqual(proxy.connects.length, 1);
        strictEqual(proxy.connects[0], `127.0.0.1:${target.port}`);
        strictEqual(proxy.forwards.length, 0);
    } finally {
        try { socket.close(); } catch { /* already closing */ }
        setRawConnectionHook(null);
        await Promise.all([closeServer(proxy.server), closeServer(target.server)]);
    }
});
