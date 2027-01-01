import { type ChildProcess, spawn } from 'node:child_process';
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { withTimeout } from '../_helpers/timeout.ts';

// The running binary, not a guessed path: `resolve('build/stage/cno')` has no `.exe`
// and cno's spawn rejects that with ENOENT on win32 (real Node resolves it, since
// CreateProcess appends the extension).
const CNO = Deno.execPath().replace(/ \(deleted\)$/, '');
// fileURLToPath, not URL.pathname: pathname yields `/D:/a/b` with forward slashes,
// while the runtime reports native separators.
const TARGET = fileURLToPath(new URL('./targets/serve.target.ts', import.meta.url));

// Readiness polling runs inside the test timeout; cold module compilation does not.
// Keep the inner deadline below the enclosing Deno.test timeout.
const SERVER_START_BUDGET_MS = 8_000;
const SPAWN_TEST_TIMEOUT_MS = 10_000;

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

function isSandboxSocketError(error: unknown): boolean {
    const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).toLowerCase();
    const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
    return code === 'EPERM' || message.includes('eperm') || message.includes('operation not permitted');
}

function removeTree(path: string): void {
    try {
        Deno.removeSync(path, { recursive: true });
    } catch {
        // Best-effort cleanup for temporary socket directories.
    }
}

function supportsUnixSockets(): boolean {
    if (Deno.build.os === 'windows') return false;
    const dir = Deno.makeTempDirSync({ prefix: 'cno-unix-probe-' });
    const socketPath = `${dir}/probe.sock`;
    let listener: Deno.Listener | undefined;
    try {
        listener = Deno.listen({ transport: 'unix', path: socketPath });
        return true;
    } catch (error) {
        if (isSandboxSocketError(error)) return false;
        throw error;
    } finally {
        try { listener?.close(); } catch {}
        removeTree(dir);
    }
}

const UNIX_SOCKET_AVAILABLE = supportsUnixSockets();

async function readUntil(conn: Deno.Conn, marker: string): Promise<string> {
    const decoder = new TextDecoder();
    const buf = new Uint8Array(1024);
    let text = '';
    while (!text.includes(marker)) {
        const n = await withTimeout(conn.read(buf));
        if (n === null) break;
        text += decoder.decode(buf.subarray(0, n), { stream: true });
    }
    return text + decoder.decode();
}

async function assertHttpGet(
    conn: Deno.Conn,
    body: string,
    { path = '/', hostname = 'localhost' } = {},
): Promise<string> {
    await conn.write(new TextEncoder().encode(
        `GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`,
    ));
    const raw = await readUntil(conn, body);
    ok(raw.includes('HTTP/1.1 200'));
    ok(raw.includes(body));
    return raw;
}

// Find a free port by spawning with port 0 is not observable via stdout here,
// so we bind a fixed port unlikely to collide.
const PORT = 18091;
const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const WS_ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=';

function hasOpenSsl(): boolean {
    try {
        const result = new Deno.Command('openssl', {
            args: ['version'],
            stdout: 'null',
            stderr: 'piped',
        }).outputSync();
        if (!result.success) {
            throw new Error(`openssl version failed (exit ${result.code}): ${new TextDecoder().decode(result.stderr)}`);
        }
        return true;
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
    }
}

const TLS_FIXTURE_AVAILABLE = hasOpenSsl();

/** A failure we can attribute; retrying it would only convert it into a timeout. */
class DefinitiveError extends Error {}

interface Target {
    proc: ChildProcess;
    readonly failure: Error | null;
    readonly stderr: string;
    stop(): Promise<void>;
}

/**
 * Spawn the serve target and latch any spawn failure or early exit. Without the
 * 'error' handler a bad executable path surfaces only as the outer test timeout, with
 * the actual ENOENT never reported.
 */
function startTarget(args: string[]): Target {
    const proc = spawn(CNO, args, {
        env: { ...process.env, CNO_SERVE_PORT: String(PORT) },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let failure: Error | null = null;
    let stderr = '';
    let stopping = false;
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    proc.on('error', (e: Error) => {
        failure ??= new DefinitiveError(`failed to spawn ${CNO}: ${e.message}`);
    });
    proc.on('exit', (code: number | null, signal: string | null) => {
        if (stopping) return;
        failure ??= new DefinitiveError(
            `serve target exited before listening (code=${code}, signal=${signal}); see its stderr above`,
        );
    });
    return {
        proc,
        get failure() {
            return failure;
        },
        get stderr() {
            return stderr;
        },
        async stop() {
            stopping = true;
            proc.kill('SIGKILL');
            if (proc.exitCode === null && proc.signalCode === null) {
                await new Promise((r) => proc.on('exit', r));
            }
        },
    };
}

/**
 * Poll until the target serves. A transport error means "not listening yet" and is
 * retried; a spawn failure or early child exit is definitive and is surfaced at once
 * rather than retried until the harness timeout replaces it. `target` is required so
 * the budget is always the one sized against the outer timeout.
 */
async function waitForServer(target: Target): Promise<void> {
    const deadline = Date.now() + SERVER_START_BUDGET_MS;
    let lastTransportError: unknown = null;
    while (Date.now() < deadline) {
        if (target.failure) throw target.failure;
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/text`);
            if (r.ok) return;
            await r.text();
            throw new DefinitiveError(`GET /text -> HTTP ${r.status} ${r.statusText}`);
        } catch (e) {
            if (e instanceof DefinitiveError) throw e;
            lastTransportError = e;
        }
        await sleep(120);
    }
    const detail = lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError);
    throw new Error(`server did not start within ${SERVER_START_BUDGET_MS}ms; last transport error: ${detail}`);
}

Deno.test('deno: upgradeWebSocket returns a 101 response and negotiated socket', () => {
    const request = new Request('http://localhost/ws', {
        headers: {
            upgrade: 'websocket',
            connection: 'keep-alive, Upgrade',
            'sec-websocket-key': WS_KEY,
            'sec-websocket-version': '13',
            'sec-websocket-protocol': 'chat, superchat',
        },
    });
    const upgrade = Deno.upgradeWebSocket(request, { protocol: 'superchat' });

    strictEqual(upgrade.response.status, 101);
    strictEqual(upgrade.response.headers.get('upgrade'), 'websocket');
    strictEqual(upgrade.response.headers.get('connection'), 'Upgrade');
    strictEqual(upgrade.response.headers.get('sec-websocket-accept'), WS_ACCEPT);
    strictEqual(upgrade.response.headers.get('sec-websocket-protocol'), 'superchat');
    ok(upgrade.socket instanceof WebSocket);
    strictEqual(upgrade.socket.readyState, WebSocket.CONNECTING);
});

Deno.test('deno: upgradeWebSocket validates required upgrade headers only', () => {
    const validHeaders = {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': WS_KEY,
    };
    strictEqual(Deno.upgradeWebSocket(new Request('http://localhost/ws', {
        headers: { ...validHeaders, 'sec-websocket-version': '12' },
    })).response.status, 101);
    strictEqual(Deno.upgradeWebSocket(new Request('http://localhost/ws', {
        headers: validHeaders,
    })).response.status, 101);

    throws(() => Deno.upgradeWebSocket(new Request('http://localhost/ws')), /'upgrade' header must contain 'websocket'/);
    throws(() => Deno.upgradeWebSocket(new Request('http://localhost/ws', {
        headers: { ...validHeaders, upgrade: 'h2c' },
    })), /'upgrade' header must contain 'websocket'/);
    throws(() => Deno.upgradeWebSocket(new Request('http://localhost/ws', {
        headers: { ...validHeaders, connection: 'keep-alive' },
    })), /'connection' header must contain 'Upgrade'/);
    throws(() => Deno.upgradeWebSocket(new Request('http://localhost/ws', {
        headers: { upgrade: 'websocket', connection: 'Upgrade' },
    })), /'sec-websocket-key' header must be set/);
});

Deno.test('deno: HttpClient exposes proxy helpers and rejects connections after close', async () => {
    const client = new Deno.HttpClient({
        proxy: {
            url: 'http://proxy.local:8080',
            basicAuth: { username: 'user', password: 'pass' },
        },
    }) as Deno.HttpClient & {
        getProxyUrl(): URL | null;
        getProxyAuth(): string | null;
        getSSLContext(): unknown;
        connect(hostname: string, port: number, isSecure: boolean): Promise<unknown>;
    };

    strictEqual(client.getProxyUrl()?.href, 'http://proxy.local:8080/');
    strictEqual(client.getProxyAuth(), 'Basic dXNlcjpwYXNz');
    strictEqual(client.getSSLContext(), null);

    client.close();
    await rejects(async () => client.connect('example.test', 443, true), { message: 'HttpClient is closed' });

    const ssl = import.meta.use('ssl');
    const { cert } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const tlsClient = new Deno.HttpClient({ caCerts: [cert] }) as Deno.HttpClient & {
        getSSLContext(): CModuleSSL.Context | null;
    };
    try {
        const context = tlsClient.getSSLContext();
        ok(context);
        strictEqual(tlsClient.getSSLContext(), context);
    } finally {
        tlsClient.close();
    }
});

Deno.test({ name: 'deno: HttpClient CONNECT preserves bytes pipelined by an HTTP proxy', timeout: 5000 }, async () => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const client = new Deno.HttpClient({
        proxy: {
            url: `http://127.0.0.1:${listener.addr.port}`,
            basicAuth: { username: '', password: 'secret' },
        },
    }) as Deno.HttpClient & {
        connect(hostname: string, port: number, isSecure: boolean): Promise<{
            read(buffer: Uint8Array): Promise<number>;
            close(): void;
        }>;
    };
    let proxy: Deno.Conn | undefined;
    let socket: Awaited<ReturnType<typeof client.connect>> | undefined;
    try {
        const accept = listener.accept();
        const connecting = client.connect('example.test', 443, true);
        proxy = await withTimeout(accept);
        const request = await readUntil(proxy, '\r\n\r\n');
        ok(request.startsWith('CONNECT example.test:443 HTTP/1.1\r\n'));
        ok(request.includes('Proxy-Authorization: Basic OnNlY3JldA==\r\n'));
        await proxy.write(new TextEncoder().encode('HTTP/1.1 200 Connection Established\r\n'));
        await proxy.write(new TextEncoder().encode('\r\nearly bytes'));
        socket = await withTimeout(connecting);
        const buffer = new Uint8Array(32);
        const bytesRead = await withTimeout(socket.read(buffer));
        strictEqual(new TextDecoder().decode(buffer.subarray(0, bytesRead)), 'early bytes');
    } finally {
        socket?.close();
        proxy?.close();
        listener.close();
        client.close();
    }
});

Deno.test('deno: fetch rejects a closed HttpClient with BadResource before connecting', async () => {
    const client = Deno.createHttpClient();
    client.close();

    await rejects(async () => fetch('http://127.0.0.1:1/closed-client', { client } as RequestInit), Deno.errors.BadResource);
});

Deno.test('deno: Deno.serve rejects a non-function handler before listening', () => {
    const serve = Deno.serve as unknown as (options: Deno.ServeOptions, handler: unknown) => Deno.HttpServer;
    throws(
        () => serve({ hostname: '127.0.0.1', port: 0 }, {}),
        /Handler must be a function/,
    );
});

Deno.test('deno: Deno.serve forwards tcpBacklog to the core server', async () => {
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, tcpBacklog: 37 }, () => new Response('ok'));
    try {
        const coreServer = Reflect.get(server, 'server') as { config: { backlog: number } };
        strictEqual(coreServer.config.backlog, 37);
    } finally {
        await server.shutdown();
    }
});

Deno.test({ name: 'deno: automaticCompression reaches the HTTP core', timeout: 10000 }, async () => {
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, automaticCompression: true }, () => new Response(
        'compressible response '.repeat(128),
        { headers: { 'content-type': 'text/plain' } },
    ));
    let connection: Deno.Conn | undefined;
    try {
        connection = await Deno.connect({ hostname: '127.0.0.1', port: server.addr.port });
        for (const method of ['HEAD', 'GET']) {
            await connection.write(new TextEncoder().encode(
                `${method} / HTTP/1.1\r\nHost: local\r\nAccept-Encoding: gzip\r\nConnection: ${method === 'HEAD' ? 'keep-alive' : 'close'}\r\n\r\n`,
            ));
            const response = await withTimeout(readUntil(connection, '\r\n\r\n'), 2000, `compressed ${method} response head`);
            ok(response.startsWith('HTTP/1.1 200 '), response);
            const boundary = response.indexOf('\r\n\r\n');
            const headers = response.slice(0, boundary + 2).toLowerCase();
            ok(headers.includes('\r\ncontent-encoding: gzip\r\n'), headers);
            ok(headers.includes('\r\nvary: accept-encoding\r\n'), headers);
            if (method === 'HEAD') {
                strictEqual(response.slice(boundary + 4), '');
                ok(!headers.includes('transfer-encoding:'), headers);
            }
        }
    } finally {
        connection?.close();
        await server.shutdown();
    }
});

Deno.test({ name: 'deno: Deno.serve lifecycle exposes addr onListen finished abort and onError', timeout: 10000 }, async () => {
    const controller = new AbortController();
    const listened: Deno.NetAddr[] = [];
    const server = Deno.serve({
        hostname: '127.0.0.1',
        port: 0,
        signal: controller.signal,
        onListen(addr) {
            listened.push(addr);
        },
        onError(error) {
            return new Response(`handled:${(error as Error).message}`, { status: 418 });
        },
    }, (request, info) => {
        const url = new URL(request.url);
        if (url.pathname === '/boom') throw new Error('serve-boom');
        return Response.json({
            path: url.pathname,
            transport: info.remoteAddr.transport,
        });
    });

    try {
        strictEqual(server.addr.transport, 'tcp');
        strictEqual(server.addr.hostname, '127.0.0.1');
        ok(server.addr.port > 0);
        deepStrictEqual(listened, [server.addr]);
        strictEqual('then' in server, false);

        const done = withTimeout(server.finished.then(() => 'finished'));

        const response = await fetch(`http://127.0.0.1:${server.addr.port}/lifecycle`);
        strictEqual(response.status, 200);
        deepStrictEqual(await response.json(), {
            path: '/lifecycle',
            transport: 'tcp',
        });

        const handled = await fetch(`http://127.0.0.1:${server.addr.port}/boom`);
        strictEqual(handled.status, 418);
        strictEqual(await handled.text(), 'handled:serve-boom');

        controller.abort();
        strictEqual(await done, 'finished');
    } finally {
        try { await server.shutdown(); } catch {}
    }
});

Deno.test({ name: 'deno: Deno.serve completed waits for the full streamed response', timeout: 10000 }, async () => {
    const releaseBody = Promise.withResolvers<void>();
    const completion = Promise.withResolvers<'resolved' | 'rejected'>();
    let completionState = 'pending';
    let sentHead = false;
    const encoder = new TextEncoder();
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0 }, (_request, info) => {
        info.completed.then(
            () => {
                completionState = 'resolved';
                completion.resolve('resolved');
            },
            () => {
                completionState = 'rejected';
                completion.resolve('rejected');
            },
        );
        return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
                if (sentHead) return;
                sentHead = true;
                controller.enqueue(encoder.encode('head'));
                await releaseBody.promise;
                controller.enqueue(encoder.encode('tail'));
                controller.close();
            },
        }));
    });

    try {
        const response = await fetch(`http://127.0.0.1:${server.addr.port}/completed-stream`);
        ok(response.body);
        const reader = response.body.getReader();
        const first = await reader.read();
        strictEqual(new TextDecoder().decode(first.value), 'head');
        await sleep(25);
        strictEqual(completionState, 'pending', 'completed must stay pending while the body is streaming');

        releaseBody.resolve();
        const second = await reader.read();
        strictEqual(new TextDecoder().decode(second.value), 'tail');
        strictEqual((await reader.read()).done, true);
        strictEqual(await withTimeout(completion.promise), 'resolved');
    } finally {
        releaseBody.resolve();
        await server.shutdown();
    }
});

Deno.test({ name: 'deno: Deno.serve recovers from response validation with fresh response state', timeout: 5000 }, async () => {
    const errors: unknown[] = [];
    const server = Deno.serve({
        hostname: '127.0.0.1',
        port: 0,
        onError(error) {
            errors.push(error);
            return new Response('recovered', { status: 418 });
        },
    }, () => new Response('unreachable', {
        headers: { 'content-length': '11', 'transfer-encoding': 'chunked' },
    }));
    try {
        const response = await fetch(`http://127.0.0.1:${server.addr.port}/invalid-response`, {
            signal: AbortSignal.timeout(2000),
        });
        strictEqual(response.status, 418);
        strictEqual(await response.text(), 'recovered');
        strictEqual(errors.length, 1);
        strictEqual((errors[0] as Error).message, 'Transfer-Encoding and Content-Length cannot coexist');
    } finally {
        await server.shutdown();
    }
});

Deno.test({ name: 'deno: Deno.serve shutdown drains active requests', timeout: 10000 }, async () => {
    const requestStarted = Promise.withResolvers<void>();
    const releaseRequest = Promise.withResolvers<void>();
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0 }, async () => {
        requestStarted.resolve();
        await releaseRequest.promise;
        return new Response('graceful-response');
    });
    let shutdownPromise: Promise<void> | undefined;

    try {
        const responsePromise = fetch(`http://127.0.0.1:${server.addr.port}/slow`);
        void responsePromise.catch(() => {});
        await withTimeout(requestStarted.promise);

        let shutdownFinished = false;
        let serverFinished = false;
        const finishedPromise = server.finished.then(() => { serverFinished = true; });
        shutdownPromise = server.shutdown().then(() => { shutdownFinished = true; });

        await sleep(25);
        strictEqual(shutdownFinished, false, 'shutdown must wait for the active request');
        strictEqual(serverFinished, false, 'finished must wait for the active request');

        releaseRequest.resolve();
        const response = await withTimeout(responsePromise);
        strictEqual(response.status, 200);
        strictEqual(await response.text(), 'graceful-response');

        await withTimeout(shutdownPromise);
        await withTimeout(finishedPromise);
        strictEqual(shutdownFinished, true);
        strictEqual(serverFinished, true);
    } finally {
        releaseRequest.resolve();
        try { await withTimeout(shutdownPromise ?? server.shutdown()); } catch {}
    }
});

// Client abort mid-stream must not call onError / invent a 500.
Deno.test({
    name: 'deno: Deno.serve client abort mid-response does not invoke onError',
    timeout: 10000,
}, async () => {
    const onErrorHits: unknown[] = [];
    const controller = new AbortController();
    const completion = Promise.withResolvers<unknown>();

    const server = Deno.serve({
        hostname: '127.0.0.1',
        port: 0,
        signal: controller.signal,
        onError(error) {
            onErrorHits.push(error);
            return new Response('should-not-run', { status: 500 });
        },
    }, (_request, info) => {
        info.completed.then(
            () => completion.resolve(null),
            (error) => completion.resolve(error),
        );
        // Streaming body so the peer can leave before end().
        const body = new ReadableStream<Uint8Array>({
            start(ctrl) {
                const enc = new TextEncoder();
                ctrl.enqueue(enc.encode('chunk1'));
                const tick = () => {
                    try {
                        ctrl.enqueue(enc.encode('x'.repeat(8 * 1024)));
                        setTimeout(tick, 0);
                    } catch {
                        // Controller closed after client abort.
                    }
                };
                setTimeout(tick, 0);
            },
        });
        return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
        });
    });

    try {
        const port = server.addr.port;
        const res = await fetch(`http://127.0.0.1:${port}/stream-abort`);
        ok(res.body);
        const reader = res.body.getReader();
        await reader.read();
        await reader.cancel();
        const completionError = await withTimeout(completion.promise);
        strictEqual(onErrorHits.length, 0, `onError must not fire on peer disconnect: ${onErrorHits}`);
        ok(completionError instanceof Deno.errors.Interrupted, 'completed must reject with Interrupted on disconnect');
    } finally {
        controller.abort();
        try { await withTimeout(server.finished); } catch {}
        try { await server.shutdown(); } catch {}
    }
});

Deno.test({
    name: 'deno: Deno.serve supports Unix domain socket path and reports Unix addr',
    ignore: !UNIX_SOCKET_AVAILABLE,
    timeout: 10000,
}, async () => {
    const dir = Deno.makeTempDirSync();
    const socketPath = `${dir}/serve.sock`;
    const controller = new AbortController();
    const listened: Deno.UnixAddr[] = [];
    let server: Deno.HttpServer | undefined;
    let conn: Deno.UnixConn | undefined;

    try {
        server = Deno.serve({
            path: socketPath,
            signal: controller.signal,
            onListen(addr) {
                if (addr.transport === 'unix') listened.push(addr);
            },
        }, (_request, info) => {
            deepStrictEqual(info.remoteAddr, { transport: 'unix', path: socketPath });
            return new Response('unix-ok');
        });

        deepStrictEqual(server.addr, { transport: 'unix', path: socketPath });
        deepStrictEqual(listened, [{ transport: 'unix', path: socketPath }]);

        conn = await Deno.connect({ transport: 'unix', path: socketPath });
        const raw = await assertHttpGet(conn, 'unix-ok', { path: '/unix' });
        const lowerRaw = raw.toLowerCase();
        ok(lowerRaw.includes('content-length: 7') || lowerRaw.includes('transfer-encoding: chunked'));

        controller.abort();
        await withTimeout(server.finished);
    } finally {
        try { conn?.close(); } catch {}
        try { await server?.shutdown(); } catch {}
        removeTree(dir);
    }
});

Deno.test({ name: 'deno: Deno.serve handles text/json/404 routes', timeout: SPAWN_TEST_TIMEOUT_MS }, async () => {
    const target = startTarget(['--inspect=0', 'run', '--allow-net', TARGET]);
    try {
        await waitForServer(target);

        const text = await fetch(`http://127.0.0.1:${PORT}/text`);
        strictEqual(await text.text(), 'hello');
        strictEqual(text.status, 200);

        const json = await fetch(`http://127.0.0.1:${PORT}/json`);
        strictEqual(json.status, 200);
        const j = await json.json();
        strictEqual(j.ok, true);

        const miss = await fetch(`http://127.0.0.1:${PORT}/nope`);
        strictEqual(miss.status, 404);
    } finally {
        await target.stop();
    }
});

Deno.test({ name: 'deno: Deno.serve handles request body HEAD stream and handler errors', timeout: SPAWN_TEST_TIMEOUT_MS }, async () => {
    const target = startTarget(['run', '--allow-net', TARGET]);
    try {
        await waitForServer(target);
        const header = await fetch(`http://127.0.0.1:${PORT}/headers`, {
            headers: { 'x-foo': 'bar' },
        });
        strictEqual(await header.text(), 'bar');

        const echoed = await fetch(`http://127.0.0.1:${PORT}/echo`, {
            method: 'POST',
            body: 'request-body',
        });
        strictEqual(echoed.status, 200, target.stderr);
        strictEqual(await echoed.text(), 'request-body');

        const head = await fetch(`http://127.0.0.1:${PORT}/text`, { method: 'HEAD' });
        strictEqual(head.status, 200);
        strictEqual(await head.text(), '');

        const stream = await fetch(`http://127.0.0.1:${PORT}/stream`);
        strictEqual(stream.status, 200);
        strictEqual(await stream.text(), 'stream-body');

        for (const path of ['/bad', '/throw']) {
            const response = await fetch(`http://127.0.0.1:${PORT}${path}`);
            strictEqual(response.status, 500);
            strictEqual(await response.text(), 'Internal Server Error');
        }
        await withTimeout((async () => {
            while (!target.stderr.includes('serve-target-boom')) await sleep(10);
        })());
        ok(target.stderr.includes('Deno.serve request error'));
    } finally {
        await target.stop();
    }
});

// ─── cno serve CLI flags (--unix, --cert/--key) ─────────────────────────────

const CLI_TARGET = fileURLToPath(new URL('./targets/serve-cli.target.ts', import.meta.url));

async function connectUnixWithRetry(socketPath: string, budgetMs: number, target: Target): Promise<Deno.Conn> {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
        if (target.failure) throw target.failure;
        try {
            return await Deno.connect({ transport: 'unix', path: socketPath });
        } catch (error) {
            if (isSandboxSocketError(error)) throw error;
        }
        await sleep(120);
    }
    throw new Error(`unix socket ${socketPath} never appeared within ${budgetMs}ms`);
}

Deno.test({
    name: 'deno: cno serve --unix listens on a socket file and answers fetch',
    ignore: !UNIX_SOCKET_AVAILABLE,
    timeout: SPAWN_TEST_TIMEOUT_MS,
}, async () => {
    const dir = await Deno.makeTempDir();
    const socketPath = `${dir}/cno.sock`;
    const target = startTarget(['serve', '--unix', socketPath, CLI_TARGET]);
    let conn: Deno.Conn | null = null;
    try {
        conn = await connectUnixWithRetry(socketPath, SERVER_START_BUDGET_MS, target);
        await assertHttpGet(conn, 'cli-ok');
    } finally {
        try { conn?.close(); } catch {}
        await target.stop();
        removeTree(dir);
    }
});

Deno.test({
    name: 'deno: cno serve --cert/--key completes a TLS handshake with the pinned CA',
    ignore: !TLS_FIXTURE_AVAILABLE,
    timeout: SPAWN_TEST_TIMEOUT_MS,
}, async () => {
    const dir = await Deno.makeTempDir();
    let target: Target | undefined;
    let conn: Deno.TlsConn | null = null;
    try {
        // The round trip needs a self-signed pair; skip where openssl is not
        // available rather than weakening client verification.
        const gen = await new Deno.Command('openssl', {
            // Modern verifiers require a SAN, not just CN, for hostname checks.
            args: ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
                '-subj', '/CN=127.0.0.1',
                '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
                '-keyout', `${dir}/key.pem`, '-out', `${dir}/cert.pem`],
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        if (!gen.success) {
            const decoder = new TextDecoder();
            throw new Error([
                `openssl req failed (exit ${gen.code})`,
                decoder.decode(gen.stdout).trim(),
                decoder.decode(gen.stderr).trim(),
            ].filter(Boolean).join('\n'));
        }
        const caCerts = [new TextDecoder().decode(await Deno.readFile(`${dir}/cert.pem`))];
        target = startTarget([
            'serve', `--port=${PORT}`, `--cert=${dir}/cert.pem`, `--key=${dir}/key.pem`, CLI_TARGET,
        ]);

        const deadline = Date.now() + SERVER_START_BUDGET_MS;
        let lastError: unknown = null;
        while (Date.now() < deadline) {
            if (target.failure) {
                throw new DefinitiveError(`${target.failure.message}\n${target.stderr}`, { cause: target.failure });
            }
            try {
                conn = await Deno.connectTls({ hostname: '127.0.0.1', port: PORT, caCerts });
                break;
            } catch (error) {
                lastError = error;
            }
            await sleep(120);
        }
        if (!conn) {
            throw new Error(`TLS server never accepted within ${SERVER_START_BUDGET_MS}ms; last error: ${lastError}`);
        }
        await assertHttpGet(conn, 'cli-ok', { hostname: '127.0.0.1' });
    } finally {
        try { conn?.close(); } catch {}
        await target?.stop();
        removeTree(dir);
    }
});

Deno.test({ name: 'deno: cno serve validates the TLS pair and PEM files before listening', timeout: SPAWN_TEST_TIMEOUT_MS }, async () => {
    const assertInvalid = async (args: string[], message: string): Promise<void> => {
        const output = await new Deno.Command(Deno.execPath(), {
            args, stdout: 'piped', stderr: 'piped',
        }).output();
        const text = new TextDecoder().decode(output.stdout) + new TextDecoder().decode(output.stderr);
        strictEqual(output.code, 1);
        ok(text.includes(message), text);
    };

    await assertInvalid(['serve', '--cert=whatever.pem', CLI_TARGET], '--cert and --key must be supplied together');
    await assertInvalid(['serve', '--cert=missing-cert.pem', '--key=missing-key.pem', CLI_TARGET],
        '--cert: cannot read file: missing-cert.pem');
    await assertInvalid([
        'serve', '--unix=/tmp/cno-incompatible.sock', '--cert=cert.pem', '--key=key.pem', CLI_TARGET,
    ], '--unix cannot be combined with --cert/--key');
});
