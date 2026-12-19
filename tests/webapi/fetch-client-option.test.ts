import { ok, rejects, strictEqual, throws } from 'node:assert';
import { createServer, type Server, type Socket } from 'node:net';
import { runCno } from '../_helpers/cli-run';
import { close as closeServer } from '../_helpers/network.ts';
import { handleTargetSocket, listenServer, type ListeningServer } from '../_helpers/proxy-fixture';
import { withTempDir } from '../_helpers/temp';

// Keep fetch and HttpClient on the baked Web globals; disk imports mix AbortSignal realms.
// Proxy routing is measured at real sockets, not by mocking curl options.
function requestRecorder(reply: (request: string) => string) {
    return (socket: Socket) => {
        let request = '';
        const onData = (chunk: Buffer) => {
            request += chunk.toString('latin1');
            if (!request.includes('\r\n\r\n')) return;
            socket.removeListener('data', onData);
            socket.end(reply(request));
        };
        socket.on('data', onData);
        socket.on('error', () => socket.destroy());
    };
}

/** Records the request line of anything that reaches it, then answers `body`. */
function recorder(sink: string[], body: string) {
    return requestRecorder(request => {
        sink.push(request.split('\r\n')[0] ?? '');
        return `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;
    });
}

/** Respond with 407 until the expected proxy credential is sent. */
function authenticatedProxyRecorder(sink: string[], expected: string) {
    return requestRecorder(request => {
        sink.push(request);
        return request.toLowerCase().includes(`proxy-authorization: ${expected}`.toLowerCase())
            ? 'HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\nclient-proxy'
            : 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
    });
}

interface Fixture { origin: ListeningServer; proxy: ListeningServer; originHits: string[]; proxySeen: string[] }

/** Origin + forward proxy on loopback. Arrival at a real socket is the measurement. */
async function startFixture(): Promise<Fixture | null> {
    const originHits: string[] = [];
    const proxySeen: string[] = [];
    const origin = await listenServer(createServer(recorder(originHits, 'origin')));
    if (!origin) return null;
    const proxy = await listenServer(createServer(recorder(proxySeen, 'proxy')));
    if (!proxy) { await closeServer(origin.server); return null; }
    return { origin, proxy, originHits, proxySeen };
}

async function stopFixture(fixture: Fixture): Promise<void> {
    await closeServer(fixture.origin.server);
    await closeServer(fixture.proxy.server);
}

interface KeepAliveFixture {
    server: Server;
    port: number;
    sockets: Socket[];
}

async function startKeepAliveFixture(): Promise<KeepAliveFixture | null> {
    const sockets: Socket[] = [];
    const listening = await listenServer(createServer(socket => {
        sockets.push(socket);
        let pending = Buffer.alloc(0);
        socket.on('data', (chunk: Buffer) => {
            pending = Buffer.concat([pending, chunk]);
            while (true) {
                const headerEnd = pending.indexOf('\r\n\r\n');
                if (headerEnd === -1) return;
                pending = pending.subarray(headerEnd + 4);
                socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
            }
        });
        socket.on('error', () => socket.destroy());
    }));
    return listening ? { ...listening, sockets } : null;
}

async function canBindLoopback(): Promise<boolean> {
    const listening = await listenServer(createServer());
    if (!listening) return false;
    await closeServer(listening.server);
    return true;
}

const LOOPBACK_FIXTURES_AVAILABLE = await canBindLoopback();

async function stopKeepAliveFixture(fixture: KeepAliveFixture): Promise<void> {
    for (const socket of fixture.sockets) socket.destroy();
    await closeServer(fixture.server);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

Deno.test({ name: 'fetch client: a client proxy is applied, so traffic arrives at the proxy not the origin', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    const fixture = await startFixture();
    if (!fixture) throw new Error('loopback proxy fixture failed after the capability probe');
    const { origin, proxy, originHits, proxySeen } = fixture;
    const client = Deno.createHttpClient({ proxy: { url: `http://127.0.0.1:${proxy.port}` } });
    try {
        const response = await fetch(`http://127.0.0.1:${origin.port}/via-proxy`, { client } as RequestInit);
        const body = await response.text();

        // Before the fix: proxySeen=0, originHits=1 — the client was dropped and the
        // request went straight out. That is the silent downgrade this pins.
        strictEqual(proxySeen.length, 1, `proxy must receive exactly one request, saw ${proxySeen.length}`);
        strictEqual(originHits.length, 0, 'request must NOT bypass the proxy and reach the origin directly');
        ok(proxySeen[0]?.includes(`http://127.0.0.1:${origin.port}/via-proxy`), `proxy must see absolute-form target, saw: ${proxySeen[0]}`);
        strictEqual(body, 'proxy', 'the body must come from the proxy');
    } finally {
        client.close();
        await stopFixture(fixture);
    }
});

Deno.test({ name: 'fetch client: a closed client rejects before contacting the server', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    const fixture = await startFixture();
    if (!fixture) throw new Error('loopback proxy fixture failed after the capability probe');
    const { origin, originHits } = fixture;
    const client = Deno.createHttpClient();
    client.close();
    try {
        await rejects(
            () => fetch(`http://127.0.0.1:${origin.port}/closed-client`, { client } as RequestInit),
            Deno.errors.BadResource,
        );
        strictEqual(originHits.length, 0, 'a closed client must be rejected before opening a connection');
    } finally {
        await stopFixture(fixture);
    }
});

Deno.test({ name: 'fetch client: curl surfaces a real proxy transport failure', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    let proxyHits = 0;
    const proxy = await listenServer(createServer(socket => {
        proxyHits++;
        socket.destroy();
    }));
    if (!proxy) throw new Error('loopback proxy fixture failed after the capability probe');
    const client = Deno.createHttpClient({ proxy: { url: `http://127.0.0.1:${proxy.port}` } });
    const previousNoProxy = Deno.env.get('NO_PROXY');
    const previousNoProxyLower = Deno.env.get('no_proxy');
    try {
        Deno.env.set('NO_PROXY', '*');
        Deno.env.set('no_proxy', '*');
        await rejects(() => fetch('http://example.invalid/proxy-failure', { client } as RequestInit));
        strictEqual(proxyHits, 1, 'the request must reach the configured proxy before failing');
    } finally {
        client.close();
        if (previousNoProxy === undefined) Deno.env.delete('NO_PROXY');
        else Deno.env.set('NO_PROXY', previousNoProxy);
        if (previousNoProxyLower === undefined) Deno.env.delete('no_proxy');
        else Deno.env.set('no_proxy', previousNoProxyLower);
        await closeServer(proxy.server);
    }
});

Deno.test({ name: 'fetch client: poolIdleTimeout closes idle keep-alive sockets', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    const fixture = await startKeepAliveFixture();
    if (!fixture) throw new Error('loopback keep-alive fixture failed after the capability probe');
    const client = Deno.createHttpClient({ http2: false, poolIdleTimeout: 20 });
    try {
        const url = `http://127.0.0.1:${fixture.port}/idle-timeout`;
        strictEqual(await (await fetch(url, { client } as RequestInit)).text(), 'ok');
        strictEqual(fixture.sockets.length, 1);
        await waitFor(() => fixture.sockets[0]?.destroyed === true, 'poolIdleTimeout to close the idle socket');

        strictEqual(await (await fetch(url, { client } as RequestInit)).text(), 'ok');
        strictEqual(fixture.sockets.length, 2, 'the next request must establish a new connection');
    } finally {
        client.close();
        await stopKeepAliveFixture(fixture);
    }
});

Deno.test({ name: 'fetch client: custom proxy credentials replace system proxy credentials', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 60000 }, async () => {
    const systemRequests: string[] = [];
    const clientRequests: string[] = [];
    const clientAuth = Buffer.from('client-user:client-pass').toString('base64');
    const systemAuth = Buffer.from('system-user:system-pass').toString('base64');
    const systemProxy = await listenServer(createServer(recorder(systemRequests, 'system-proxy')));
    if (!systemProxy) throw new Error('system proxy fixture failed after the capability probe');
    const clientProxy = await listenServer(createServer(authenticatedProxyRecorder(clientRequests, `Basic ${clientAuth}`)));
    if (!clientProxy) {
        await closeServer(systemProxy.server);
        throw new Error('client proxy fixture failed after the capability probe');
    }
    const directRequests: string[] = [];
    const origin = await listenServer(createServer(socket => {
        socket.once('data', (data: Buffer) => directRequests.push(data.toString()));
        handleTargetSocket(socket);
    }));
    if (!origin) {
        await Promise.all([closeServer(systemProxy.server), closeServer(clientProxy.server)]);
        throw new Error('origin fixture failed after the capability probe');
    }

    try {
        await withTempDir('client-proxy', async (tempDir) => {
            const script = `${tempDir}/client-proxy.mjs`;
            await Deno.writeTextFile(script, [
                `using direct = Deno.createHttpClient({});`,
                `const directResponse = await fetch('http://127.0.0.1:${origin.port}/direct', { client: direct });`,
                `if (await directResponse.text() !== 'proxy-ok') throw new Error('explicit direct client used system proxy');`,
                `const socket = new WebSocket('ws://127.0.0.1:${origin.port}/ws', { client: direct, headers: { 'x-route': 'direct' } });`,
                `await new Promise((resolve, reject) => { socket.onmessage = resolve; socket.onerror = reject; });`,
                `socket.close();`,
                `Deno.env.set('NO_PROXY', '*');`,
                `Deno.env.set('no_proxy', '*');`,
                `const client = Deno.createHttpClient({`,
                `  proxy: {`,
                `    url: ${JSON.stringify(`http://127.0.0.1:${clientProxy.port}`)},`,
                `    basicAuth: { username: 'client-user', password: 'client-pass' },`,
                `  },`,
                `});`,
                `try {`,
                `  const response = await fetch('http://example.invalid/through-client', { client });`,
                `  if (response.status !== 200 || await response.text() !== 'client-proxy') throw new Error('client proxy was not used');`,
                `  console.log('REACHED END');`,
                `} finally { client.close(); }`,
            ].join('\n'));
            const { code, stdout, stderr } = await runCno(['--system-proxy', 'run', script], undefined, {
                HTTP_PROXY: `http://system-user:system-pass@127.0.0.1:${systemProxy.port}`,
                http_proxy: `http://system-user:system-pass@127.0.0.1:${systemProxy.port}`,
                HTTPS_PROXY: '',
                https_proxy: '',
                ALL_PROXY: '',
                all_proxy: '',
                NO_PROXY: '',
                no_proxy: '',
            });
            strictEqual(code, 0, stderr);
            ok(stdout.includes('REACHED END'), `child did not finish: ${stdout}`);
            strictEqual(directRequests.length, 2);
            ok(/^x-route: direct\r?$/im.test(directRequests[1]));
            strictEqual(systemRequests.length, 0, 'a custom HttpClient proxy must replace the system proxy');
            ok(clientRequests.some(request => request.toLowerCase().includes(`proxy-authorization: basic ${clientAuth}`.toLowerCase())),
                'the custom proxy must receive its own credentials');
            ok(clientRequests.every(request => !request.toLowerCase().includes(`proxy-authorization: basic ${systemAuth}`.toLowerCase())),
                'system proxy credentials must never reach the custom proxy');
        });
    } finally {
        await Promise.all([closeServer(systemProxy.server), closeServer(clientProxy.server), closeServer(origin.server)]);
    }
});

Deno.test({ name: 'fetch client: without a client the request goes direct (control)', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    const fixture = await startFixture();
    if (!fixture) throw new Error('loopback proxy fixture failed after the capability probe');
    const { origin, originHits, proxySeen } = fixture;
    try {
        strictEqual(await (await fetch(`http://127.0.0.1:${origin.port}/direct`)).text(), 'origin');
        strictEqual(originHits.length, 1, 'control: request must reach the origin');
        strictEqual(proxySeen.length, 0, 'control: the proxy must be untouched');
    } finally {
        await stopFixture(fixture);
    }
});

Deno.test({ name: 'fetch client: a non-HttpClient client throws TypeError, never silently ignored', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    const fixture = await startFixture();
    if (!fixture) throw new Error('loopback proxy fixture failed after the capability probe');
    const { origin, originHits } = fixture;
    try {
        const url = `http://127.0.0.1:${origin.port}/bogus`;
        // Deno 2.9.3 refuses duck-typed objects too, so `{ close(){} }` must fail.
        for (const bogus of [{}, 42, 'str', { close() { /* duck-typed */ } }, true, []]) {
            await rejects(
                () => fetch(url, { client: bogus } as RequestInit),
                error => error instanceof TypeError && /must be a Deno\.HttpClient/.test(error.message),
                `client=${JSON.stringify(bogus)} must be rejected, not ignored`,
            );
        }
        // A rejected client must abort before anything touches the network.
        strictEqual(originHits.length, 0, 'a bogus client must not produce a connection');
    } finally {
        await stopFixture(fixture);
    }
});

Deno.test({ name: 'fetch client: null and undefined mean "no client" and are accepted', ignore: !LOOPBACK_FIXTURES_AVAILABLE, timeout: 20000 }, async () => {
    const fixture = await startFixture();
    if (!fixture) throw new Error('loopback proxy fixture failed after the capability probe');
    const { origin, originHits } = fixture;
    try {
        const url = `http://127.0.0.1:${origin.port}/nullclient`;
        strictEqual(await (await fetch(url, { client: null } as RequestInit)).text(), 'origin');
        strictEqual(await (await fetch(url, { client: undefined } as RequestInit)).text(), 'origin');
        strictEqual(originHits.length, 2, 'both null and undefined must proceed as if no client was given');
    } finally {
        await stopFixture(fixture);
    }
});

Deno.test('fetch client: invalid constructor options are rejected eagerly', () => {
    throws(() => Deno.createHttpClient({ cert: 'x' }), TypeError);
    throws(() => Deno.createHttpClient({ key: 'y' }), TypeError);
    throws(() => Deno.createHttpClient({ proxy: {} as { url: string } }), TypeError);
    throws(() => Deno.createHttpClient({ proxy: { url: 'bogus' } }), TypeError);
});
