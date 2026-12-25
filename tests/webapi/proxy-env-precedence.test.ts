/**
 * Precedence uses hooks from one disk-imported graph. Raw client integration
 * records loopback proxy traffic: baked globals have separate hook instances.
 * example.invalid prevents bypass failures from reaching a third-party host.
 */
import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { createServer, type Server, type Socket } from 'node:net';
import { getCurlInitHook as getCnoCurlInitHook, getRawConnectionHook, setRawConnectionHook } from '../../cno/src/utils/network-hooks.ts';
import { getCurlInitHook as getCtsCurlInitHook } from '../../cts/src/utils/curl.ts';
import { runCno } from '../_helpers/cli-run';
import { withTempDir } from '../_helpers/temp';

const curl = import.meta.use('curl');

const PROXY_ENV = [
    'HTTP_PROXY', 'http_proxy',
    'HTTPS_PROXY', 'https_proxy',
    'ALL_PROXY', 'all_proxy',
    'NO_PROXY', 'no_proxy',
] as const;

/** The disk copy of the module under test, so its hook writes are observable. */
const { startProxy, stopNetwork } = await import('../../src/network.ts');

const { EventSource } = await import('../../cno/src/webapi/sse.ts');
const { WebSocket } = await import('../../cno/src/webapi/websocket.ts');

// --- loopback counting sink --------------------------------------------------

interface Sink {
    server: Server;
    port: number;
    /** First request line of every accepted connection, in arrival order. */
    lines: string[];
    /** Every accepted connection, whether or not a request line was seen. */
    arrivals: number;
}

function waitForSinkArrivals(sink: Sink, count: number, timeoutMs = 2000): Promise<void> {
    if (sink.arrivals >= count) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        const onConnection = () => {
            if (sink.arrivals < count) return;
            clearTimeout(timer);
            sink.server.off('connection', onConnection);
            resolve();
        };
        const timer = setTimeout(() => {
            sink.server.off('connection', onConnection);
            reject(new Error(`expected ${count} connections, got ${sink.arrivals}`));
        }, timeoutMs);
        sink.server.on('connection', onConnection);
        onConnection();
    });
}

interface CurlRecorder {
    handle: CModuleCURL.CURL;
    proxies: Array<{ url: string; type: unknown }>;
    options: Map<number, unknown>;
}

function recordCurl(): CurlRecorder {
    const proxies: Array<{ url: string; type: unknown }> = [];
    const options = new Map<number, unknown>();
    const handle = {
        setProxy(url: string, type?: unknown) {
            proxies.push({ url, type });
            return this;
        },
        setOpt(option: number, value: unknown) {
            options.set(option, value);
            return this;
        },
    } as unknown as CModuleCURL.CURL;
    return { handle, proxies, options };
}

function startSink(): Promise<Sink> {
    const lines: string[] = [];
    const sockets = new Set<Socket>();
    const sink = { lines, arrivals: 0 } as Sink;
    const server = createServer((socket: Socket) => {
        sink.arrivals++;
        sockets.add(socket);
        let buffer = '';
        let recorded = false;
        socket.on('data', (chunk: Buffer) => {
            if (recorded) return;
            buffer += chunk.toString('latin1');
            const end = buffer.indexOf('\r\n');
            if (end < 0) return;
            recorded = true;
            lines.push(buffer.slice(0, end));
            // Refuse rather than emulate a proxy: arrival is the assertion,
            // and a definite response keeps the client from hanging.
            try { socket.end('HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
        });
        socket.on('error', () => { /* client aborts are expected */ });
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('error', () => { /* surfaced by the listen callback failing */ });
    (sink as { destroyAll?: () => void }).destroyAll = () => { for (const s of sockets) try { s.destroy(); } catch { /* ignore */ } };
    return new Promise<Sink>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (typeof address === 'string' || address === null) { reject(new Error('sink: no port')); return; }
            sink.server = server;
            sink.port = address.port;
            resolve(sink);
        });
    });
}

function closeSink(sink: Sink): Promise<void> {
    (sink as { destroyAll?: () => void }).destroyAll?.();
    return new Promise<void>(resolve => sink.server.close(() => resolve()));
}

// --- environment control -----------------------------------------------------

function clearProxyEnv(): void {
    for (const name of PROXY_ENV) { try { Deno.env.delete(name); } catch { /* absent */ } }
}

function childProxyEnv(values: { http?: string; https?: string }): Record<string, string> {
    return {
        HTTP_PROXY: values.http ?? '',
        http_proxy: values.http ?? '',
        HTTPS_PROXY: values.https ?? '',
        https_proxy: values.https ?? '',
        ALL_PROXY: '',
        all_proxy: '',
        NO_PROXY: '',
        no_proxy: '',
    };
}

/** Replace the proxy env with exactly `values`, then re-read configuration.
 * Await this: startProxy() installs the curl/raw hooks asynchronously (its
 * dynamic connector import must settle), so a synchronous caller would assert
 * against a not-yet-installed hook. */
async function withProxyEnv(values: Record<string, string>): Promise<void> {
    clearProxyEnv();
    for (const [name, value] of Object.entries(values)) Deno.env.set(name, value);
    await startProxy();
}

/**
 * True when this machine has an enabled proxy in the registry. The env-wins and
 * registry-fallback cases mean different things depending on this, so it is read
 * rather than assumed.
 */
function registryProxyEnabled(): boolean {
    const win32 = import.meta.use('win32') as {
        HKCU?: number;
        readRegistry?: (root: number, key: string, name: string) => unknown;
    } | undefined;
    if (win32?.HKCU === undefined || !win32.readRegistry) return false;
    const key = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    try {
        if (!win32.readRegistry(win32.HKCU, key, 'ProxyEnable')) return false;
        const server = win32.readRegistry(win32.HKCU, key, 'ProxyServer');
        return typeof server === 'string' && server.length > 0;
    } catch {
        // Reading an absent value throws `InternalError: Win32 error 0`.
        return false;
    }
}

const REGISTRY_PROXY = registryProxyEnabled();

/** Drive the raw-connection hook the way EventSource and WebSocket do. */
async function connectThroughHook(url: string, expectedSink: Sink): Promise<void> {
    const hook = getRawConnectionHook();
    ok(hook, 'startProxy() must install a raw-connection hook');
    const connection = await hook(new URL(url));
    try {
        await waitForSinkArrivals(expectedSink, 1);
    } finally {
        try { connection.socket.close(); } catch {}
    }
}

function settle(client: { close(): void }, label: string, timeoutMs = 4000): Promise<string> {
    return new Promise<string>(resolve => {
        let done = false;
        const finish = (outcome: string) => {
            if (done) return;
            done = true;
            try { client.close(); } catch { /* already closing */ }
            resolve(`${label}:${outcome}`);
        };
        const target = client as unknown as Record<string, unknown>;
        target['onopen'] = () => finish('open');
        target['onerror'] = () => finish('error');
        target['onclose'] = () => finish('close');
        setTimeout(() => finish('timeout'), timeoutMs);
    });
}

// --- tests: precedence and merging ------------------------------------------

Deno.test('proxy sources merge per scheme for both curl hooks', async () => {
    try {
        await withProxyEnv({});
        const registryHook = getCnoCurlInitHook();
        ok(registryHook);
        const registry = ['http', 'https'].map(scheme => {
            const recorder = recordCurl();
            registryHook(recorder.handle, new URL(`${scheme}://example.invalid/x`));
            return recorder.proxies;
        });
        strictEqual(registry.some(proxies => proxies.length > 0), REGISTRY_PROXY,
            'only an enabled registry proxy may supply the fallback');

        const httpUrl = 'http://127.0.0.1:19008/';
        const httpsUrl = 'http://127.0.0.1:19009/';
        const http = [{ url: httpUrl, type: 'http' }];
        const https = [{ url: httpsUrl, type: 'http' }];
        const cases: Array<[Record<string, string>, Array<CurlRecorder['proxies']>]> = [
            [{}, registry],
            [{ HTTP_PROXY: httpUrl }, [http, registry[1]]],
            [{ HTTPS_PROXY: httpsUrl }, [registry[0], https]],
            [{ HTTP_PROXY: httpUrl, HTTPS_PROXY: httpsUrl }, [http, https]],
            [{ ALL_PROXY: httpUrl }, [http, http]],
            [{ ALL_PROXY: httpUrl, HTTPS_PROXY: httpsUrl }, [http, https]],
            [{ http_proxy: httpUrl, https_proxy: httpsUrl }, [http, https]],
            [{ HTTP_PROXY: httpsUrl, http_proxy: httpUrl, HTTPS_PROXY: httpUrl, https_proxy: httpsUrl }, [http, https]],
            [{ HTTP_PROXY: 'gopher://invalid', HTTPS_PROXY: 'gopher://invalid' }, [[], []]],
            [{ HTTP_PROXY: httpUrl, HTTPS_PROXY: 'gopher://invalid' }, [http, []]],
            [{ HTTP_PROXY: '', HTTPS_PROXY: '' }, [[], []]],
            [{ ALL_PROXY: '' }, [[], []]],
            [{ HTTP_PROXY: httpUrl, http_proxy: '', HTTPS_PROXY: httpsUrl, https_proxy: '' }, [[], []]],
        ];
        for (const [env, expected] of cases) {
            await withProxyEnv(env);
            ok(getRawConnectionHook(), 'even invalid proxies must install the raw hook');
            for (const hook of [getCnoCurlInitHook(), getCtsCurlInitHook()]) {
                ok(hook, 'startProxy() must install each curl hook');
                for (const [index, scheme] of ['http', 'https'].entries()) {
                    const recorder = recordCurl();
                    hook(recorder.handle, new URL(`${scheme}://example.invalid/x`));
                    deepStrictEqual(recorder.proxies, expected[index], `${scheme}: ${JSON.stringify(env)}`);
                }
            }
        }
    } finally { clearProxyEnv(); stopNetwork(); }
});

// --- tests: traffic actually arrives at the proxy ----------------------------

Deno.test({ name: 'raw connections reach the env-named proxy', timeout: 20000 }, async () => {
    const sink = await startSink();
    try {
        await withProxyEnv({ HTTP_PROXY: `http://127.0.0.1:${sink.port}` });
        await connectThroughHook('http://example.invalid/x', sink);
        strictEqual(sink.arrivals, 1, 'the proxy must receive the connection');
    } finally { clearProxyEnv(); stopNetwork(); setRawConnectionHook(null); await closeSink(sink); }
});

Deno.test({ name: 'EventSource reaches the env-named proxy', timeout: 20000 }, async () => {
    const sink = await startSink();
    try {
        await withProxyEnv({ HTTP_PROXY: `http://127.0.0.1:${sink.port}` });
        const source = new EventSource('http://example.invalid/stream');
        await settle(source, 'sse');
        strictEqual(sink.arrivals, 1, 'EventSource must go through the proxy, not direct');
        ok(sink.lines[0]?.startsWith('GET http://example.invalid/stream'),
            `absolute-form request expected, got ${JSON.stringify(sink.lines[0])}`);
    } finally { clearProxyEnv(); stopNetwork(); setRawConnectionHook(null); await closeSink(sink); }
});

Deno.test({ name: 'WebSocket reaches the env-named proxy', timeout: 20000 }, async () => {
    const sink = await startSink();
    try {
        await withProxyEnv({ HTTP_PROXY: `http://127.0.0.1:${sink.port}` });
        const socket = new WebSocket('ws://example.invalid/ws');
        await settle(socket, 'ws');
        strictEqual(sink.arrivals, 1, 'WebSocket must go through the proxy, not direct');
        ok(sink.lines[0]?.startsWith('GET http://example.invalid/ws'),
            `absolute-form request expected, got ${JSON.stringify(sink.lines[0])}`);
    } finally { clearProxyEnv(); stopNetwork(); setRawConnectionHook(null); await closeSink(sink); }
});

/**
 * fetch is pinned against the real binary, not the disk graph.
 *
 * The curl hook lives in the baked graph, so a disk import cannot observe fetch.
 * The child invokes the actual CLI path with `--system-proxy` instead.
 */
Deno.test({ name: 'fetch reaches the env-named proxy (spawned binary)', timeout: 60000 }, async () => {
    const sink = await startSink();
    try {
        await withTempDir('envproxy', async (tempDir) => {
            const script = `${tempDir}/fetch-child.mjs`;
            await Deno.writeTextFile(script, [
                `try {`,
                `  const r = await fetch('http://example.invalid/x', { signal: AbortSignal.timeout(8000) });`,
                `  console.log('status=' + r.status);`,
                `  await r.text().catch(() => undefined);`,
                `} catch (e) { console.log('err=' + e.name); }`,
                `console.log('REACHED END');`,
            ].join('\n'));
            const { stdout } = await runCno(['--system-proxy', 'run', script], undefined,
                childProxyEnv({ http: `http://127.0.0.1:${sink.port}` }));
            ok(stdout.includes('REACHED END'), `child did not finish: ${stdout}`);
            strictEqual(sink.arrivals, 1, `fetch must go through the proxy; child said: ${stdout.trim()}`);
            ok(sink.lines[0]?.startsWith('GET http://example.invalid/x'),
                `absolute-form request expected, got ${JSON.stringify(sink.lines[0])}`);
        });
    } finally {
        await closeSink(sink);
    }
});

Deno.test({ name: 'CLI proxy settings survive entry completion and timer work', timeout: 15000 }, async () => {
    const proxy = await startSink();
    const origin = await startSink();
    const url = `http://127.0.0.1:${origin.port}`;
    const code = `
        function request(label) {
            return new Promise((resolve, reject) => {
                const client = new EventSource(${JSON.stringify(url)} + '/' + label);
                const timer = setTimeout(() => {
                    client.close(); reject(new Error('proxy request timed out'));
                }, 2500);
                client.onerror = () => {
                    clearTimeout(timer); client.close();
                    console.log('PROXY:' + label); resolve();
                };
            });
        }
        await request('entry');
        setTimeout(() => request('timer').catch(error => {
            console.error(error); process.exitCode = 1;
        }), 25);
    `;
    try {
        await withTempDir('proxy-lifetime', async (tempDir) => {
            const script = `${tempDir}/proxy-child.mjs`;
            await Deno.writeTextFile(script, code);
            for (const command of [['run', script], ['eval', code]]) {
                const { code: exitCode, stdout, stderr } = await runCno(['--system-proxy', ...command], undefined,
                    { ...childProxyEnv({ http: `http://127.0.0.1:${proxy.port}` }), NODE_OPTIONS: '' });
                strictEqual(exitCode, 0, stdout + stderr);
                deepStrictEqual(stdout.trim().split(/\r?\n/), ['PROXY:entry', 'PROXY:timer']);
            }
            strictEqual(origin.arrivals, 0, 'neither entry nor deferred requests may bypass the configured proxy');
            deepStrictEqual(proxy.lines, [
                `GET ${url}/entry HTTP/1.1`, `GET ${url}/timer HTTP/1.1`,
                `GET ${url}/entry HTTP/1.1`, `GET ${url}/timer HTTP/1.1`,
            ]);
        });
    } finally {
        await Promise.all([closeSink(proxy), closeSink(origin)]);
    }
});

Deno.test({ name: 'fetch system proxy selects HTTP_PROXY and HTTPS_PROXY independently', timeout: 60000 }, async () => {
    const httpProxy = await startSink();
    const httpsProxy = await startSink();
    try {
        await withTempDir('proxy-schemes', async (tempDir) => {
            const script = `${tempDir}/fetch-child.mjs`;
            await Deno.writeTextFile(script, [
                `for (const url of ['http://example.invalid/http', 'https://example.invalid/https']) {`,
                `  try { await fetch(url, { signal: AbortSignal.timeout(8000) }); } catch {}`,
                `}`,
                `console.log('REACHED END');`,
            ].join('\n'));
            const { stdout } = await runCno(['--system-proxy', 'run', script], undefined, childProxyEnv({
                http: `http://127.0.0.1:${httpProxy.port}`,
                https: `http://127.0.0.1:${httpsProxy.port}`,
            }));
            ok(stdout.includes('REACHED END'), `child did not finish: ${stdout}`);
            strictEqual(httpProxy.arrivals, 1, 'HTTP fetch must reach HTTP_PROXY');
            strictEqual(httpsProxy.arrivals, 1, 'HTTPS fetch must reach HTTPS_PROXY');
            ok(httpProxy.lines[0]?.startsWith('GET http://example.invalid/http'),
                `HTTP proxy must receive an absolute-form request, got ${JSON.stringify(httpProxy.lines[0])}`);
            ok(httpsProxy.lines[0]?.startsWith('CONNECT example.invalid:443'),
                `HTTPS proxy must receive CONNECT, got ${JSON.stringify(httpsProxy.lines[0])}`);
        });
    } finally {
        await Promise.all([closeSink(httpProxy), closeSink(httpsProxy)]);
    }
});

// --- tests: NO_PROXY --------------------------------------------------------

Deno.test({ name: 'NO_PROXY bypasses the proxy and reaches the matching origin', timeout: 20000 }, async () => {
    const sink = await startSink();
    const origin = await startSink();
    try {
        await withProxyEnv({ HTTP_PROXY: `http://127.0.0.1:${sink.port}`, NO_PROXY: '127.0.0.1' });
        await connectThroughHook(`http://127.0.0.1:${origin.port}/x`, origin);
        strictEqual(sink.arrivals, 0, 'a NO_PROXY host must not reach the proxy');
        strictEqual(origin.arrivals, 1, 'a NO_PROXY host must connect directly to the origin');
    } finally { clearProxyEnv(); stopNetwork(); setRawConnectionHook(null); await Promise.all([closeSink(sink), closeSink(origin)]); }
});

Deno.test({ name: 'no_proxy lowercase also bypasses and reaches the matching origin', timeout: 20000 }, async () => {
    const sink = await startSink();
    const origin = await startSink();
    try {
        await withProxyEnv({ http_proxy: `http://127.0.0.1:${sink.port}`, no_proxy: '127.0.0.1' });
        await connectThroughHook(`http://127.0.0.1:${origin.port}/x`, origin);
        strictEqual(sink.arrivals, 0, 'lowercase no_proxy must be honoured');
        strictEqual(origin.arrivals, 1, 'a lowercase no_proxy host must connect directly to the origin');
    } finally { clearProxyEnv(); stopNetwork(); setRawConnectionHook(null); await Promise.all([closeSink(sink), closeSink(origin)]); }
});

Deno.test({ name: 'NO_PROXY that does not match still proxies', timeout: 20000 }, async () => {
    const sink = await startSink();
    try {
        await withProxyEnv({ HTTP_PROXY: `http://127.0.0.1:${sink.port}`, NO_PROXY: 'other.invalid' });
        await connectThroughHook('http://example.invalid/x', sink);
        strictEqual(sink.arrivals, 1, 'a non-matching NO_PROXY must not disable the proxy');
    } finally { clearProxyEnv(); stopNetwork(); setRawConnectionHook(null); await closeSink(sink); }
});

Deno.test({
    name: 'env NO_PROXY applies to a configured registry-sourced proxy',
    ignore: !REGISTRY_PROXY, // requires an enabled Windows registry proxy
    fn: async () => {
        try {
            await withProxyEnv({ NO_PROXY: 'example.invalid' });
            let proxied = 0;
            for (const hook of [getCnoCurlInitHook(), getCtsCurlInitHook()]) {
                ok(hook);
                for (const scheme of ['http', 'https']) {
                    const recorder = recordCurl();
                    hook(recorder.handle, new URL(`${scheme}://example.invalid/x`));
                    proxied += recorder.proxies.length;
                    if (recorder.proxies.length) strictEqual(recorder.options.get(curl.CURLOPT_NOPROXY), 'example.invalid');
                }
            }
            ok(proxied, 'the registry proxy must still be in effect');
        } finally { clearProxyEnv(); stopNetwork(); }
    },
});

Deno.test('stopNetwork clears hooks and the retained curl hook proxy', async () => {
    try {
        await withProxyEnv({ HTTP_PROXY: 'http://127.0.0.1:19008' });
        const hook = getCnoCurlInitHook();
        ok(hook);
        const before = recordCurl();
        hook(before.handle, new URL('http://example.invalid/'));
        strictEqual(before.proxies[0]?.url, 'http://127.0.0.1:19008/');
        clearProxyEnv();
        stopNetwork();
        strictEqual(getRawConnectionHook(), null);
        strictEqual(getCnoCurlInitHook(), null);
        strictEqual(getCtsCurlInitHook(), null);
        const after = recordCurl();
        hook(after.handle, new URL('http://example.invalid/'));
        deepStrictEqual(after.proxies, []);
        strictEqual(after.options.get(curl.CURLOPT_PROXY), null);
        strictEqual(after.options.get(curl.CURLOPT_NOPROXY), null);
    } finally { clearProxyEnv(); stopNetwork(); }
});
