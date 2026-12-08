import { ok, strictEqual } from 'node:assert';
import { createServer } from 'node:http';
import { withServer } from '../_helpers/network.ts';

async function withBehaviorServer(fn: (baseUrl: string) => Promise<void>): Promise<void> {
    const server = createServer((req, res) => {
        if (req.url === '/redirect') {
            res.writeHead(302, { location: '/final' });
            res.end();
            return;
        }
        if (req.url === '/final') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('redirect-ok');
            return;
        }
        if (req.url === '/echo') {
            const chunks: Buffer[] = [];
            req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    method: req.method,
                    contentType: req.headers['content-type'],
                    body: Buffer.concat(chunks).toString('utf8'),
                }));
            });
            return;
        }
        res.writeHead(404);
        res.end('missing');
    });

    await withServer(server, (port) => fn(`http://127.0.0.1:${port}`));
}

Deno.test({ name: 'fetch clients: parse GET JSON, send POST bodies, and follow redirects', timeout: 30000 }, async () => {
    const nodeFetch2Mod = await import('npm:node-fetch@2');
    const nodeFetch3Mod = await import('npm:node-fetch@3');
    const crossFetchMod = await import('npm:cross-fetch');
    const undici = await import('npm:undici@5.28.5');
    const clients: Array<[string, (url: string, init?: Record<string, unknown>) => Promise<any>]> = [
        ['undici@5', undici.fetch],
        ['node-fetch@2', nodeFetch2Mod.default ?? nodeFetch2Mod],
        ['node-fetch@3', nodeFetch3Mod.default],
        ['cross-fetch', crossFetchMod.fetch ?? crossFetchMod.default ?? crossFetchMod],
    ];

    await withBehaviorServer(async (baseUrl) => {
        for (const [name, fetchFn] of clients) {
            const getResponse = await fetchFn(`${baseUrl}/echo`);
            strictEqual(getResponse.status, 200, `${name} GET should succeed`);
            strictEqual((await getResponse.json()).method, 'GET', `${name} should parse GET JSON`);

            const redirected = await fetchFn(`${baseUrl}/redirect`);
            strictEqual(redirected.status, 200, `${name} should follow redirect`);
            strictEqual(await redirected.text(), 'redirect-ok', `${name} should read redirected body`);

            const response = await fetchFn(`${baseUrl}/echo`, {
                method: 'POST',
                headers: { 'content-type': 'text/plain;charset=utf-8' },
                body: `${name}-payload`,
            });
            strictEqual(response.status, 200, `${name} POST should succeed`);
            const echo = await response.json();
            strictEqual(echo.method, 'POST', `${name} should preserve POST method`);
            strictEqual(echo.body, `${name}-payload`, `${name} should send request body`);
            ok(String(echo.contentType).includes('text/plain'), `${name} should send content-type header`);
        }
    });
});
