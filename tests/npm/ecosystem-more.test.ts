import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { createServer, request } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp';
import { withServer } from '../_helpers/network';
import { withHttpServer } from './_http.ts';

Deno.test({ name: 'axios and got: follow redirects and send JSON bodies', timeout: 60000 }, async () => {
    const axiosMod = await import('npm:axios');
    const gotMod = await import('npm:got');
    const axios = axiosMod.default ?? axiosMod;
    const got = gotMod.default ?? gotMod.got ?? gotMod;

    await withHttpServer(async (baseUrl) => {
        const axiosRedirect = await axios.get(`${baseUrl}/redirect`);
        strictEqual(axiosRedirect.status, 200);
        strictEqual(axiosRedirect.data.ok, true);

        const gotRedirect = await got(`${baseUrl}/redirect`).json();
        strictEqual(gotRedirect.ok, true);

        const axiosPost = await axios.post(`${baseUrl}/echo`, { source: 'axios' });
        strictEqual(axiosPost.data.method, 'POST');
        ok(String(axiosPost.data.contentType).includes('application/json'));
        strictEqual(JSON.parse(axiosPost.data.body).source, 'axios');

        const gotPost = await got.post(`${baseUrl}/echo`, { json: { source: 'got' } }).json();
        strictEqual(gotPost.method, 'POST');
        ok(String(gotPost.contentType).includes('application/json'));
        strictEqual(JSON.parse(gotPost.body).source, 'got');
    });
});

Deno.test({ name: 'form-data and busboy: stream multipart upload through node:http', timeout: 60000 }, async () => {
    const formDataMod = await import('npm:form-data');
    const busboyMod = await import('npm:busboy');
    const FormData = formDataMod.default ?? formDataMod;
    const busboyFactory = busboyMod.default ?? busboyMod;

    const server = createServer((req, res) => {
        const bb = busboyFactory({ headers: req.headers });
        const fields: Record<string, string> = {};
        const files: Record<string, string> = {};
        bb.on('field', (name: string, value: string) => {
            fields[name] = value;
        });
        bb.on('file', (name: string, stream: NodeJS.ReadableStream, info: { filename: string }) => {
            let body = '';
            stream.setEncoding('utf8');
            stream.on('data', (chunk: string) => {
                body += chunk;
            });
            stream.on('end', () => {
                files[name] = `${info.filename}:${body}`;
            });
        });
        bb.on('close', () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ fields, files }));
        });
        req.pipe(bb);
    });

    await withServer(server, async (port) => {
        const form = new FormData();
        form.append('kind', 'compat');
        form.append('asset', Buffer.from('multipart-body'), { filename: 'asset.txt' });

        const result = await new Promise<Record<string, any>>((resolve, reject) => {
            const req = request({
                method: 'POST',
                host: '127.0.0.1',
                port,
                path: '/upload',
                headers: form.getHeaders(),
            }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    body += chunk;
                });
                res.on('end', () => resolve(JSON.parse(body)));
            });
            req.once('error', reject);
            form.pipe(req);
        });

        strictEqual(result.fields.kind, 'compat');
        strictEqual(result.files.asset, 'asset.txt:multipart-body');
    });
});

Deno.test({ name: 'tar: creates gzip archive and extracts files from disk', timeout: 60000 }, () => withTempDir('tar', async (root) => {
    const tar = await import('npm:tar');
    const input = join(root, 'input');
    const output = join(root, 'output');
    const archive = join(root, 'bundle.tgz');
    mkdirSync(join(input, 'nested'), { recursive: true });
    writeFileSync(join(input, 'nested', 'a.txt'), 'alpha');
    writeFileSync(join(input, 'b.txt'), 'bravo');

    await tar.c({ gzip: true, file: archive, cwd: input }, ['.']);
    mkdirSync(output);
    await tar.x({ file: archive, cwd: output });
    strictEqual(readFileSync(join(output, 'nested', 'a.txt'), 'utf8'), 'alpha');
    strictEqual(readFileSync(join(output, 'b.txt'), 'utf8'), 'bravo');
}));

Deno.test({ name: 'execa: runs a child process with stdin and captures stdout', timeout: 60000 }, async () => {
    const mod = await import('npm:execa');
    const execa = mod.execa ?? mod.default;
    const result = await execa('sh', ['-lc', 'read line; printf "child:%s" "$line"'], {
        input: 'payload\n',
    });
    strictEqual(result.exitCode, 0);
    strictEqual(result.stdout, 'child:payload');
});

Deno.test({ name: 'chokidar: observes add change and unlink events', timeout: 60000 }, () => withTempDir('chokidar', async (root) => {
    const mod = await import('npm:chokidar');
    const chokidar = mod.default ?? mod;
    const target = join(root, 'watched.txt');
    const events: string[] = [];

    const watcher = chokidar.watch(root, {
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 },
    });

    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`chokidar ready timed out; events=${events.join(',')}`)), 5000);
            watcher.once('ready', () => {
                clearTimeout(timer);
                resolve();
            });
        });

        watcher.on('all', (event: string, path: string) => {
            if (path === target) events.push(event);
        });
        const waitForEvent = (expected: string, trigger: () => void): Promise<void> => new Promise((resolve, reject) => {
            const listener = (event: string, path: string) => {
                if (path !== target || event !== expected) return;
                clearTimeout(timer);
                watcher.off('all', listener);
                resolve();
            };
            const timer = setTimeout(() => {
                watcher.off('all', listener);
                reject(new Error(`chokidar ${expected} event timed out; events=${events.join(',')}`));
            }, 5000);
            watcher.on('all', listener);
            try {
                trigger();
            } catch (error) {
                clearTimeout(timer);
                watcher.off('all', listener);
                reject(error);
            }
        });

        await waitForEvent('add', () => writeFileSync(target, 'one'));
        await waitForEvent('change', () => writeFileSync(target, 'two'));
        await waitForEvent('unlink', () => rmSync(target));
        deepStrictEqual(events, ['add', 'change', 'unlink']);
    } finally {
        await watcher.close();
    }
}));
