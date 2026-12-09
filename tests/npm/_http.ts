import { createServer } from 'node:http';
import { withServer } from '../_helpers/network.ts';

export async function withHttpServer(fn: (baseUrl: string) => Promise<void>, redirect = '/json'): Promise<void> {
    const server = createServer((req, res) => {
        if (req.url === '/redirect') {
            res.writeHead(302, { location: redirect });
            res.end();
            return;
        }
        if (req.url === redirect) {
            res.writeHead(200, { 'content-type': redirect === '/json' ? 'application/json' : 'text/plain' });
            res.end(redirect === '/json' ? JSON.stringify({ ok: true, method: req.method }) : 'redirect-ok');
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
