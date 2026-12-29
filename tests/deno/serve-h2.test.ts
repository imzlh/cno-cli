/**
 * Deno.serve TLS path negotiates h2 when ext-h2 is linked.
 * Client: node:http2 over https with ALPN h2.
 */
import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { once } from 'node:events';
import * as http2 from 'node:http2';
import { createServer } from '@cnojs/http/server';
import { h2Available } from '@cnojs/http/h2-native';
import { getCurlInitHook, setCurlInitHook } from '../../cno/src/utils/network-hooks.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const curl = import.meta.use('curl');
const ssl = import.meta.use('ssl');
const CURL_VERSION_HTTP2 = 1 << 16;

function curlBuildInfo(): string {
    const version = curl.version;
    return `libcurl=${version.curl}, features=0x${version.features.toString(16)} (${version.features}), protocols=${version.protocols}`;
}

Deno.test({
    name: 'Deno.serve: an unsent prepared head permits error recovery with a locked response body',
    ignore: !h2Available(),
    timeout: 15000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const body = new ReadableStream<Uint8Array>();
    const response = new Response(body);
    const reader = response.body!.getReader();
    let failures = 0;
    const server = Deno.serve({
        hostname: '127.0.0.1', port: 0, cert, key, onListen() {},
        onError(error) {
            ok(error instanceof TypeError);
            failures++;
            return new Response('recovered', { status: 503 });
        },
    }, () => response);
    const session = http2.connect('https://127.0.0.1:' + (server.addr as Deno.NetAddr).port, { rejectUnauthorized: false });
    const failed = Promise.withResolvers<never>();
    session.on('error', failed.reject);
    try {
        await withTimeout(Promise.race([once(session, 'connect'), failed.promise]), 3000, 'h2 connect');
        const request = session.request({ ':path': '/' });
        const output = Promise.withResolvers<void>();
        const chunks: Buffer[] = [];
        let status: string | number | string[] | undefined;
        request.on('response', headers => { status = headers[':status']; });
        request.on('data', chunk => { chunks.push(Buffer.from(chunk)); });
        request.on('error', output.reject);
        request.on('end', () => output.resolve());
        await withTimeout(Promise.race([output.promise, failed.promise]), 3000, 'h2 recovery');
        strictEqual(String(status), '503');
        strictEqual(Buffer.concat(chunks).toString(), 'recovered');
        strictEqual(failures, 1);
    } finally {
        session.destroy();
        await reader.cancel();
        reader.releaseLock();
        await server.shutdown();
    }
});

Deno.test({
    name: 'Deno.serve: TLS ALPN h2 handler round-trip',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const peer = Promise.withResolvers<Deno.Addr>();

    let server: Deno.HttpServer | undefined;
    let session: http2.ClientHttp2Session | undefined;
    try {
        server = Deno.serve({
            hostname: '127.0.0.1',
            port: 0,
            cert,
            key,
            onListen: () => {},
        }, (req, info) => {
            peer.resolve(info.remoteAddr);
            strictEqual(req.method, 'GET');
            ok(req.url.includes('/deno-h2'), req.url);
            return new Response('serve-h2-ok', {
                status: 200,
                headers: { 'content-type': 'text/plain' },
            });
        });
        const port = server.addr.transport === 'tcp' ? server.addr.port : 0;
        ok(port > 0, `bound port ${port}`);

        const activeSession = http2.connect(`https://127.0.0.1:${port}`, {
            rejectUnauthorized: false,
            ALPNProtocols: ['h2'],
        });
        session = activeSession;
        const failed = Promise.withResolvers<never>();
        activeSession.on('error', failed.reject);
        await Promise.race([once(activeSession, 'connect'), failed.promise]);
        strictEqual(activeSession.alpnProtocol, 'h2');
        const clientPort = activeSession.socket?.localPort;
        ok(typeof clientPort === 'number' && clientPort > 0);

        const req = activeSession.request({
            ':method': 'GET',
            ':path': '/deno-h2',
            ':scheme': 'https',
            ':authority': `127.0.0.1:${port}`,
        });

        const chunks: Buffer[] = [];
        const response = new Promise<Record<string, string | string[]>>((resolve, reject) => {
            let headers: Record<string, string | string[]> | undefined;
            const cleanup = () => {
                req.off('response', onResponse);
                req.off('data', onData);
                req.off('end', onEnd);
                req.off('error', onError);
                req.off('aborted', onAborted);
                req.off('close', onClose);
            };
            const onResponse = (value: Record<string, string | string[]>) => { headers = value; };
            const onData = (chunk: Buffer) => { chunks.push(chunk); };
            const onEnd = () => {
                cleanup();
                if (headers) resolve(headers);
                else reject(new Error('HTTP/2 stream ended before response headers'));
            };
            const onError = (error: unknown) => {
                cleanup();
                reject(error);
            };
            const onAborted = () => onError(new Error('HTTP/2 response aborted before end'));
            const onClose = () => onError(new Error('HTTP/2 response closed before end'));
            req.on('response', onResponse);
            req.on('data', onData);
            req.on('end', onEnd);
            req.on('error', onError);
            req.on('aborted', onAborted);
            req.on('close', onClose);
        });
        const responseHeaders = await Promise.race([response, failed.promise]);

        strictEqual(String(responseHeaders[':status']), '200');
        strictEqual(responseHeaders['transfer-encoding'], undefined);
        strictEqual(Buffer.concat(chunks).toString(), 'serve-h2-ok');
        const remote = await peer.promise;
        strictEqual(remote.transport, 'tcp');
        if (remote.transport !== 'tcp') throw new Error('expected TCP peer');
        strictEqual(remote.hostname, activeSession.socket?.localAddress);
        strictEqual(remote.port, clientPort);
        ok(remote.port !== port, 'client ephemeral port must differ from the listener');
    } finally {
        session?.destroy();
        await server?.shutdown();
    }
});

Deno.test({
    name: 'Deno.serve: TLS h2 multiplexes flow-controlled request and response bodies',
    ignore: !h2Available(),
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    let activeRequests = 0;
    let maxActiveRequests = 0;
    let arrivals = 0;
    let arrivalTimedOut = false;
    let arrivalsAtDeadline: number | undefined;
    const allArrived = Promise.withResolvers<void>();
    let arrivalDeadline: ReturnType<typeof setTimeout> | undefined;
    const releaseArrivals = () => {
        if (arrivalDeadline !== undefined) clearTimeout(arrivalDeadline);
        arrivalDeadline = undefined;
        allArrived.resolve();
    };
    let server: Deno.HttpServer | undefined;
    let session: http2.ClientHttp2Session | undefined;
    try {
        server = Deno.serve({
            hostname: '127.0.0.1', port: 0, cert, key, onListen() {},
        }, async request => {
            activeRequests++;
            maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
            if (++arrivals === 3) releaseArrivals();
            await allArrived.promise;
            activeRequests--;
            return new Response(await request.arrayBuffer());
        });
        const port = server.addr.transport === 'tcp' ? server.addr.port : 0;
        const activeSession = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
        session = activeSession;
        const failed = Promise.withResolvers<never>();
        activeSession.on('error', failed.reject);
        await Promise.race([once(activeSession, 'connect'), failed.promise]);
        strictEqual(activeSession.alpnProtocol, 'h2');
        arrivalDeadline = setTimeout(() => {
            arrivalTimedOut = true;
            arrivalsAtDeadline = arrivals;
            releaseArrivals();
        }, 15000);
        const transfers = [0x41, 0x62, 0x39].map(async value => {
            const payload = Buffer.alloc(256 * 1024, value);
            const request = activeSession.request({ 'X-Stream': String(value), ':method': 'POST', ':path': `/echo/${value}` }, { endStream: false });
            const chunks: Buffer[] = [];
            const result = new Promise<void>((resolve, reject) => {
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('error', reject);
                request.on('end', resolve);
            });
            request.end(payload);
            await result;
            deepStrictEqual(Buffer.concat(chunks), payload);
        });
        await Promise.race([Promise.all(transfers), failed.promise]);
        strictEqual(arrivalTimedOut, false, `arrival barrier timed out at ${arrivalsAtDeadline}/3 handlers; final arrivals=${arrivals}, max concurrency=${maxActiveRequests}`);
        strictEqual(arrivals, 3, `expected three request handlers to arrive, got ${arrivals}`);
        strictEqual(maxActiveRequests, 3, `expected three concurrent handlers, got ${maxActiveRequests}; arrivals=${arrivals}`);
    } finally {
        releaseArrivals();
        session?.destroy();
        await server?.shutdown();
    }
});

Deno.test({
    name: 'fetch: HttpClient negotiates HTTP/2 by default and honours http2 false',
    ignore: !h2Available() || (curl.version.features & CURL_VERSION_HTTP2) === 0,
    timeout: 20000,
}, async () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: 'localhost', days: 1 });
    const negotiated: string[] = [];
    const curlInitTargets: string[] = [];
    const curlDiagnostics: Array<{
        target: string;
        handle: CModuleCURL.CURL;
        debugEvents: number;
        textLines: string[];
        httpVersion?: number;
        httpVersionError?: string;
    }> = [];
    const previousCurlInitHook = getCurlInitHook();
    const server = createServer(async (request, response) => {
        negotiated.push(request.httpVersion);
        await response.end('fetch-protocol');
    }, { hostname: '127.0.0.1', port: 0, cert, key });
    let client: Deno.HttpClient | undefined;
    let http1: Deno.HttpClient | undefined;
    try {
        server.listen();
        await server.acceptLoop();
        const address = server.address();
        ok(address && 'port' in address);
        setCurlInitHook((handle, target) => {
            previousCurlInitHook?.(handle, target);
            if (curlInitTargets.length < 16) curlInitTargets.push(target.href);
            if (target.hostname !== 'localhost' || target.port !== String(address.port)) return;
            const diagnostic = { target: target.href, handle, debugEvents: 0, textLines: [] as string[] };
            curlDiagnostics.push(diagnostic);
            handle.onDebug((type, data) => {
                diagnostic.debugEvents++;
                if (type === curl.CURLINFO_TEXT && diagnostic.textLines.length < 24) {
                    const line = new TextDecoder().decode(new Uint8Array(data)).trim();
                    diagnostic.textLines.push(line.length > 512 ? `${line.slice(0, 512)}…` : line);
                }
            });
        });
        client = Deno.createHttpClient({ caCerts: [cert] });
        http1 = Deno.createHttpClient({ caCerts: [cert], http2: false });
        const url = `https://localhost:${address.port}/`;
        for (const transport of [client, http1]) {
            const firstDiagnostic = curlDiagnostics.length;
            const response = await fetch(url, { client: transport });
            strictEqual(await response.text(), 'fetch-protocol');
            for (const diagnostic of curlDiagnostics.slice(firstDiagnostic)) {
                try {
                    const version = diagnostic.handle.getInfo(curl.CURLINFO_HTTP_VERSION);
                    if (version != null) diagnostic.httpVersion = Number(version);
                } catch (error) {
                    diagnostic.httpVersionError = String(error);
                }
            }
        }
        const curlDetails = curlDiagnostics.map((diagnostic, index) => {
            const text = diagnostic.textLines.length > 0
                ? `\n    curl text:\n      ${diagnostic.textLines.join('\n      ')}`
                : '';
            const version = diagnostic.httpVersion === undefined
                ? (diagnostic.httpVersionError ? `unavailable (${diagnostic.httpVersionError})` : 'unavailable')
                : String(diagnostic.httpVersion);
            return `\n  request ${index + 1}: target=${diagnostic.target}, curl HTTP version=${version}, debug callbacks=${diagnostic.debugEvents}${text}`;
        }).join('');
        deepStrictEqual(negotiated, ['2.0', '1.1'],
            `unexpected HTTP protocol negotiation (${curlBuildInfo()})`
                + `\ncurl init-hook targets: ${JSON.stringify(curlInitTargets)}`
                + (curlDetails || '\nno matching curl init-hook call was observed')
        );
    } finally {
        setCurlInitHook(previousCurlInitHook);
        client?.close();
        http1?.close();
        server.close();
    }
});
