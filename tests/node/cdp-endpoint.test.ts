/**
 * In-process tests for the DevTools HTTP/WS endpoint (`src/inspector/worker/server.ts`).
 *
 * These import startServer from the working tree rather than spawning `cno.exe`, so
 * they validate the *source* and stay meaningful without a rebuild. That matters for
 * the security surface: the token gate, the DNS-rebinding Host check and the
 * discovery JSON are only reachable through real HTTP requests.
 *
 * Everything speaks raw TCP rather than fetch(), for two reasons:
 *   1. MEASURED: importing this module loads a second copy of `cno/src/webapi/*`,
 *      and the global fetch then throws `TypeError: Illegal invocation` from
 *      performFetch → addEventListener, because its AbortSignal brand check fails
 *      across the two copies. fetch() is simply not usable in this module graph.
 *   2. The Host cases need a forged and even duplicated Host header, which the
 *      fetch API forbids by design.
 *
 * Ports are OS-assigned so concurrent test files do not compete for fixed ports.
 */

import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { connect } from 'node:net';
import { TargetDomain } from '../../src/inspector/domains/target';
import { CDPDispatcher } from '../../src/inspector/worker/dispatcher';
import { startServer, type ServerHandle } from '../../src/inspector/worker/server';

const HOST = '127.0.0.1';

interface Endpoint {
    port: number;
    handle: ServerHandle;
    /** onConnect count — proves an upgrade reached the CDP wiring, not just 101. */
    connections: number;
}

async function withEndpoint(fn: (ep: Endpoint) => Promise<void>, host: string): Promise<void> {
    const ep: Endpoint = { port: 0, handle: null as unknown as ServerHandle, connections: 0 };
    const handle = await startServer({
        port: 0,
        host,
        entryUrl: 'file:///test/entry.ts',
        onConnect: () => { ep.connections++; },
    });
    ep.handle = handle;
    try {
        ep.port = Number(new URL(handle.wsUrl).port);
        await fn(ep);
    } finally {
        handle.close();
    }
}

function endpointTest(name: string, run: (ep: Endpoint) => Promise<void>, host = HOST): void {
    Deno.test({ name: `cdp endpoint: ${name}`, timeout: 20_000 }, () => withEndpoint(run, host));
}

interface RawResponse {
    status: number;
    /** Raw header block, lowercased for case-insensitive assertions. */
    head: string;
    body: string;
}

/**
 * One HTTP request over a raw socket. `Connection: close` makes the socket close
 * the end-of-response signal; a 101 never closes, so that is detected explicitly.
 * The explicit timeout keeps a hang from surfacing as an opaque outer timeout.
 */
function raw(port: number, requestLines: string[], host = HOST): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const socket = connect({ host, port }, () => {
            socket.write(requestLines.join('\r\n') + '\r\n\r\n');
        });
        let buf = '';
        let settled = false;
        const timer = setTimeout(() => {
            socket.destroy();
            if (!settled) {
                settled = true;
                reject(new Error(`raw request timed out; received ${JSON.stringify(buf.slice(0, 200))}`));
            }
        }, 5_000);
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const split = buf.indexOf('\r\n\r\n');
            const head = split === -1 ? buf : buf.slice(0, split);
            resolve({
                status: Number(head.split('\r\n')[0]?.split(' ')[1] ?? 0),
                head: head.toLowerCase(),
                body: split === -1 ? '' : buf.slice(split + 4),
            });
        };
        socket.on('data', (chunk: Buffer | string) => {
            buf += typeof chunk === 'string' ? chunk : chunk.toString();
            // A successful upgrade holds the connection open by definition.
            if (buf.startsWith('HTTP/1.1 101') && buf.includes('\r\n\r\n')) {
                socket.destroy();
                finish();
            }
        });
        socket.on('error', (e: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(e);
        });
        socket.on('close', finish);
    });
}

function get(port: number, path: string, extra: string[] = [], host = `${HOST}:${port}`): Promise<RawResponse> {
    return raw(port, [`GET ${path} HTTP/1.1`, `Host: ${host}`, 'Connection: close', ...extra]);
}

function upgradeLines(port: number, path: string, extra: string[] = [], host = `${HOST}:${port}`): string[] {
    return [
        `GET ${path} HTTP/1.1`,
        `Host: ${host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...extra,
    ];
}

endpointTest('discovery sends no CORS headers', async ({ port }) => {
    const res = await get(port, '/json/version', ['Origin: http://evil.example']);
    strictEqual(res.status, 200);
    // Unauthenticated discovery is only safe because a cross-origin page cannot
    // READ the response. If anyone ever adds Access-Control-Allow-Origin here,
    // any web page could lift the token, and the token is arbitrary code
    // execution with no permission layer behind it.
    ok(!res.head.includes('access-control-allow-origin'), 'discovery must not be CORS-readable');
});

endpointTest('a rebound Host is rejected on every route', async ({ port }) => {
    // DNS rebinding: a browser can be made to resolve evil.example to 127.0.0.1,
    // but it cannot forge Host. Real node answers 400 here too.
    for (const path of ['/json', '/json/list', '/json/version', '/nope']) {
        const res = await get(port, path, [], 'evil.example');
        strictEqual(res.status, 400, `${path} with a DNS Host must be 400`);
    }
});

endpointTest('IP-literal and localhost Hosts are accepted', async ({ port }) => {
    for (const host of [`${HOST}:${port}`, `localhost:${port}`, '[::1]', HOST]) {
        const res = await get(port, '/json/version', [], host);
        strictEqual(res.status, 200, `Host ${host} must be accepted, got ${res.status}`);
    }
});

endpointTest('malformed IP literals and ports are rejected', async ({ port }) => {
    for (const host of [
        '999.999.999.999',
        '127.0.0.256',
        '[not-an-ip]',
        '[12345::1]',
        '127.0.0.1:not-a-port',
        '127.0.0.1:65536',
        '127.0.0.1:9229@evil.example',
        '127.0.0.1:9229/path',
        '127.0.0.1:9229?other=value',
        '127.0.0.1:9229#fragment',
        '[::1]:9229&other=value',
        // The bracketed forms below all parsed as a valid IPv6 host under the cno
        // URL polyfill (real node throws on every one), so the old URL-round-trip
        // isIpv6Literal accepted them and the rebinding guard was bypassable.
        '[g::1]',
        '[]',
        '[1:::2]',
        '[::1::2]',
        '[1:2:3:4:5:6:7:8:9]',
        '[1:2:3:4:5:6:7]',
        '[fe80::1%25eth0]',
        '[::ffff:999.1.1.1]',
        '[1.2.3.4]',
    ]) {
        const res = await get(port, '/json/version', [], host);
        strictEqual(res.status, 400, `malformed Host ${host} must be rejected, got ${res.status}`);
    }
});

endpointTest('valid IPv6 Host forms are still accepted', async ({ port }) => {
    // Guards the opposite direction: a hand-written IPv6 validator must not
    // reject compression, the IPv4-mapped tail, or a bracketed host:port.
    for (const host of ['[::1]', '[::]', '[1:2:3:4:5:6:7:8]', '[::ffff:1.2.3.4]', '[2001:db8::1]', `[::1]:${port}`]) {
        const res = await get(port, '/json/version', [], host);
        strictEqual(res.status, 200, `valid Host ${host} must be accepted, got ${res.status}`);
    }
});

endpointTest('a duplicated Host fails closed', async ({ port }) => {
    // The H1 parser rejects a duplicate Content-Length but not a duplicate Host.
    // A last-wins map lookup would read only one of these and let a rebound
    // origin through, so EVERY occurrence has to pass.
    for (const { hosts, status } of [
        { hosts: [`Host: ${HOST}:${port}`], status: 200 },
        { hosts: ['Host: evil.example', `Host: ${HOST}:${port}`], status: 400 },
        { hosts: [`Host: ${HOST}:${port}`, 'Host: evil.example'], status: 400 },
    ]) {
        const res = await raw(port, ['GET /json/version HTTP/1.1', ...hosts, 'Connection: close']);
        strictEqual(res.status, status, hosts.join(' + '));
    }
});

endpointTest('unknown paths 404 and leak no token', async ({ port, handle }) => {
    const token = new URL(handle.wsUrl).searchParams.get('token') ?? '';
    const res = await get(port, '/not-a-route');
    strictEqual(res.status, 404);
    ok(!res.body.includes(token), 'a 404 must not carry the token');
});

endpointTest('ws upgrade without a token is refused', async (ep) => {
    const wsPath = new URL(ep.handle.wsUrl).pathname;
    const res = await raw(ep.port, upgradeLines(ep.port, wsPath));
    strictEqual(res.status, 403, 'a tokenless upgrade must be refused');
    strictEqual(ep.connections, 0, 'no CDP session may be established');
});

endpointTest('ws upgrade with a wrong token is refused', async ({ port, handle }) => {
    const url = new URL(handle.wsUrl);
    const token = url.searchParams.get('token') ?? '';
    // Same length as the real token, so this exercises the comparison itself and
    // not the length short-circuit in safeEqual.
    const wrong = token.replace(/[0-9a-f]/, (c) => (c === 'a' ? 'b' : 'a'));
    strictEqual(wrong.length, token.length);
    const res = await raw(port, upgradeLines(port, `${url.pathname}?token=${wrong}`));
    strictEqual(res.status, 403);
});

endpointTest('cross-origin ws upgrade is refused even with the token', async ({ port, handle }) => {
    const url = new URL(handle.wsUrl);
    // A DevTools frontend sends no Origin; a page driven by an attacker always
    // does. Driving the debugger is arbitrary code execution, so reject it.
    const res = await raw(
        port,
        upgradeLines(port, `${url.pathname}${url.search}`, ['Origin: http://evil.example']),
    );
    strictEqual(res.status, 403);
});

endpointTest('/json/version carries a usable ws URL', async (ep) => {
    // /json/version is the endpoint whose token gate was unsatisfiable: it is how
    // a client learns the ws URL, so requiring the token to read it meant nothing
    // could ever attach. Prove the URL it serves actually works.
    const discovery = await get(ep.port, '/json/version');
    strictEqual(discovery.status, 200, '/json/version must be reachable without a token');
    const version = JSON.parse(discovery.body) as Record<string, string>;
    strictEqual(version['Protocol-Version'], '1.3');
    const wsUrl = version.webSocketDebuggerUrl;
    if (!wsUrl) throw new Error('/json/version must carry webSocketDebuggerUrl');
    ok(wsUrl.startsWith('ws://'));
    const url = new URL(wsUrl);
    const res = await raw(ep.port, upgradeLines(ep.port, `${url.pathname}${url.search}`));
    strictEqual(res.status, 101, 'the URL advertised by /json/version must be attachable');
    strictEqual(ep.connections, 1);
});

for (const path of ['/json', '/json/list']) {
    endpointTest(`${path} advertises usable direct and frontend ws URLs`, async (ep) => {
        const discovery = await get(ep.port, path);
        strictEqual(discovery.status, 200, `${path} must be reachable without a token`);
        const entry = (JSON.parse(discovery.body) as Array<Record<string, string>>)[0];
        if (!entry) throw new Error('discovery listed no target');
        strictEqual(entry.webSocketDebuggerUrl, ep.handle.wsUrl);
        const advertised = new URL(entry.webSocketDebuggerUrl!);
        const token = advertised.searchParams.get('token');
        if (token === null || token.length === 0) throw new Error('webSocketDebuggerUrl must carry a token');
        const direct = await raw(ep.port, upgradeLines(ep.port, `${advertised.pathname}${advertised.search}`));
        strictEqual(direct.status, 101, 'a token read from open discovery is accepted on the upgrade');
        ok(direct.head.includes('sec-websocket-accept'), 'a 101 must carry Sec-WebSocket-Accept');
        strictEqual(ep.connections, 1, 'the direct URL must reach the CDP wiring');
        const frontend = entry.devtoolsFrontendUrl;
        if (!frontend) throw new Error('devtoolsFrontendUrl must be present');
        ok(frontend.includes(token), `devtoolsFrontendUrl must contain the token, got ${frontend}`);
        const wsParam = new URL(frontend.replace(/^devtools:\/\//, 'https://')).searchParams.get('ws');
        if (wsParam === null) throw new Error('devtoolsFrontendUrl must carry a ws param');
        const dialed = new URL(`ws://${wsParam}`);
        strictEqual(dialed.host, `${HOST}:${ep.port}`, 'the ws param must name this endpoint');
        strictEqual(dialed.pathname, advertised.pathname);
        strictEqual(dialed.searchParams.get('token'), token);
        const res = await raw(ep.port, upgradeLines(ep.port, `${dialed.pathname}${dialed.search}`));
        strictEqual(res.status, 101, 'the ws param from devtoolsFrontendUrl must upgrade');
        ok(res.head.includes('sec-websocket-accept'), 'a 101 must carry Sec-WebSocket-Accept');
        strictEqual(ep.connections, 2, 'a DevTools frontend can actually attach');
    });
}

Deno.test('cdp endpoint: page discovery follows live Target updates without replacing the socket', async () => {
    const dispatcher = new CDPDispatcher();
    const events: Array<{ method: string; params: unknown }> = [];
    const target = new TargetDomain(dispatcher, (method, params) => events.push({ method, params }));
    const entryUrl = 'file:///host.ts';
    target.setEntryUrl(entryUrl);
    const handle = await startServer({ port: 0, entryUrl, getTarget: () => target.getTarget(), onConnect() {} });
    const port = Number(new URL(handle.wsUrl).port);
    try {
        let connected = true;
        await dispatcher.dispatch('Target.setDiscoverTargets', { discover: true }, { isCurrent: () => connected });
        const page = { type: 'page', url: 'https://example.test/path', title: 'Eview page', description: 'Preview' } as const;
        target.setTarget(page);
        target.setTarget({ ...page });
        const listed = JSON.parse((await get(port, '/json/list')).body)[0];
        const info = await dispatcher.dispatch('Target.getTargetInfo', {});
        deepStrictEqual(events.map(({ method }) => method), ['Target.targetCreated', 'Target.targetInfoChanged']);
        deepStrictEqual(events[1].params, info);
        deepStrictEqual(info, { targetInfo: {
            targetId: listed.id, type: page.type, title: page.title, url: page.url,
            attached: true, canAccessOpener: false, browserContextId: '',
        } });
        for (const [key, value] of Object.entries(page)) strictEqual(listed[key], value);
        const frontend = new URL(listed.devtoolsFrontendUrl);
        strictEqual(frontend.pathname, '/bundled/inspector.html');
        strictEqual(frontend.searchParams.has('v8only'), false);
        strictEqual(frontend.searchParams.get('ws'), handle.wsUrl.slice('ws://'.length));
        connected = false;
        target.setTarget(null);
        strictEqual(events.length, 2);
        const restored = JSON.parse((await get(port, '/json')).body)[0];
        strictEqual(restored.type, 'node');
        strictEqual(restored.title, 'cno');
        strictEqual(restored.url, entryUrl);
        strictEqual(restored.webSocketDebuggerUrl, handle.wsUrl);
        strictEqual(new URL(restored.devtoolsFrontendUrl).searchParams.get('v8only'), 'true');
    } finally {
        handle.close();
    }
});

endpointTest('wildcard discovery uses the reachable authority and preserves target identity', async (ep) => {
    const bound = new URL(ep.handle.wsUrl);
    const reachableHost = HOST;
    const authority = `${reachableHost}:${ep.port}`;
    strictEqual(bound.hostname, '0.0.0.0');
    ok(ep.port > 0 && ep.port <= 65535);
    for (const path of ['/json', '/json/list', '/json/version']) {
        const discovery = await get(ep.port, path, [], authority);
        strictEqual(discovery.status, 200);
        const value = JSON.parse(discovery.body);
        const entry = path === '/json/version' ? value : value[0];
        const advertised = new URL(entry.webSocketDebuggerUrl);
        strictEqual(advertised.host, authority);
        strictEqual(advertised.pathname, bound.pathname);
        strictEqual(advertised.search, bound.search);
        if (path !== '/json/version') {
            const frontend = new URL(entry.devtoolsFrontendUrl).searchParams.get('ws');
            strictEqual(frontend, entry.webSocketDebuggerUrl.slice('ws://'.length));
        }
        const attached = await raw(
            Number(advertised.port),
            upgradeLines(Number(advertised.port), `${advertised.pathname}${advertised.search}`, [], advertised.host),
            advertised.hostname,
        );
        strictEqual(attached.status, 101);
    }
    strictEqual(ep.connections, 3);

    for (const [requestHost, expected] of [
        [reachableHost, authority],
        ['[::1]', `[::1]:${ep.port}`],
        ['::1', `[::1]:${ep.port}`],
        ['[::1]:9555', '[::1]:9555'],
    ]) {
        const discovery = await get(ep.port, '/json/version', [], requestHost);
        strictEqual(discovery.status, 200);
        strictEqual(new URL(JSON.parse(discovery.body).webSocketDebuggerUrl).host, expected);
    }
    const noHost = await raw(ep.port, ['GET /json/version HTTP/1.0', 'Connection: close']);
    strictEqual(noHost.status, 200);
    strictEqual(JSON.parse(noHost.body).webSocketDebuggerUrl, ep.handle.wsUrl);
}, '0.0.0.0');

