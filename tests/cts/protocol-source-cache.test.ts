import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig } from '../../cts/src/config.ts';
import { err, ErrorKind, isResolutionMiss } from '../../cts/src/errors.ts';
import { runAsync, runSync, StepType, type Flow, type Step } from '../../cts/src/flow.ts';
import { DataHandler } from '../../cts/src/resolve/protocols/data.ts';
import { FileHandler } from '../../cts/src/resolve/protocols/file.ts';
import { HttpHandler } from '../../cts/src/resolve/protocols/http.ts';
import { JsrHandler } from '../../cts/src/resolve/protocols/jsr.ts';
import { joinPaths, normalizePath } from '../../cts/src/utils/path.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

function drive<T>(flow: Flow<T>, handler: (step: Step) => unknown): T {
    let state = flow.next();
    while (!state.done) {
        try {
            const step = state.value as Step;
            if (step.type === StepType.FLOW) {
                drive(step.flow, handler);
                state = flow.next(undefined);
            } else {
                state = flow.next(handler(step));
            }
        } catch (error) {
            state = flow.throw(error);
        }
    }
    return state.value;
}

Deno.test('cts data protocol: writes decoded text, base64 and typed cache entries', async () => {
    await withTempDir('cts-data-protocol', (root) => {
        const cacheDir = joinPaths(root, 'cache');
        const handler = new DataHandler(createConfig({ cacheDir }));
        const textSpec = 'data:application/typescript,export%20const%20value%3A%20number%20%3D%201%3B';
        const jsonSpec = 'data:application/json;base64,eyJvayI6dHJ1ZX0=';
        const textInfo = runSync(handler.resolve(textSpec, '/entry.ts'));
        strictEqual(textInfo.specPath, textSpec);
        strictEqual(textInfo.fileKind, 'source');
        ok(textInfo.localPath.startsWith(joinPaths(cacheDir, 'data')));
        ok(textInfo.localPath.endsWith('.ts'));
        strictEqual(readFileSync(textInfo.localPath, 'utf8'), 'export const value: number = 1;');
        strictEqual(handler.localPath(textSpec), textInfo.localPath);
        strictEqual(runSync(handler.resolve(textSpec, '/entry.ts')).localPath, textInfo.localPath);

        const jsonInfo = runSync(handler.resolve(jsonSpec, '/entry.ts'));
        strictEqual(jsonInfo.fileKind, 'json');
        strictEqual(readFileSync(jsonInfo.localPath, 'utf8'), '{"ok":true}');
        handler.clearCache();
        strictEqual(handler.localPath(textSpec), textInfo.localPath);

        for (const [specifier, expected, fileKind, extension] of [
            ['data: APPLICATION/JSON ; charset=UTF-8 ; BASE64 ,eyJvayI6dHJ1ZX0%3D#ignored',
                engine.encodeString('{"ok":true}'), 'json', '.json'],
            ['data:application/octet-stream; BASE64,%2B%2F8%3D#ignored',
                new Uint8Array([251, 255]), 'binary', '.bin'],
            ['data:application/octet-stream,%FF%00%80%2B%25%ZZ?tail#ignored',
                new Uint8Array([255, 0, 128, 43, 37, 37, 90, 90, 63, 116, 97, 105, 108]), 'binary', '.bin'],
            ['data:text/javascript,export%20default%20%22a%23b?c%22#ignored',
                engine.encodeString('export default "a#b?c"'), 'source', '.js'],
            ['data:;charset=UTF-8,%E4%B8%AD%F0%9F%98%80',
                engine.encodeString('中😀'), 'source', '.txt'],
        ] as const) {
            const info = runSync(handler.resolve(specifier, '/entry.ts'));
            strictEqual(info.specPath, specifier);
            strictEqual(info.fileKind, fileKind);
            ok(info.localPath.endsWith(extension));
            deepStrictEqual(new Uint8Array(readFileSync(info.localPath)), expected);
        }
    });
});

Deno.test('cts data protocol: invalid data URLs fail before writing cache files', async () => {
    await withTempDir('cts-data-invalid', (root) => {
        const handler = new DataHandler(createConfig({ cacheDir: joinPaths(root, 'cache') }));
        throws(() => runSync(handler.resolve('data:text/plain#fragment,body', '/entry.ts')), /Invalid data URL/);
        throws(() => handler.localPath('data:text/plain'), /Invalid data URL/);
    });
});

Deno.test('cts data protocol: source identities stay distinct across legacy cache hash collisions', async () => {
    await withTempDir('cts-data-cache-identity', (root) => {
        const config = createConfig({ cacheDir: joinPaths(root, 'cache') });
        const first = 'data:text/javascript,export%20const%20value%20%3D%20%221sbdpwq%22%3B';
        const second = 'data:text/javascript,export%20const%20value%20%3D%20%221vsdyz5%22%3B';
        const legacy = joinPaths(config.cacheDir, 'data', 'd7679c30.js');
        mkdirSync(joinPaths(config.cacheDir, 'data'), { recursive: true });
        writeFileSync(legacy, 'export const value = "legacy";');
        let firstPath = '';
        for (const specifiers of [[first, second], [second, first]]) {
            const handler = new DataHandler(config);
            for (const specifier of specifiers) {
                const info = runSync(handler.resolve(specifier, '/entry.ts'));
                strictEqual(readFileSync(info.localPath, 'utf8'), decodeURIComponent(specifier.slice(specifier.indexOf(',') + 1)));
                if (specifier === first) firstPath = info.localPath;
                else ok(info.localPath !== firstPath);
            }
        }
        strictEqual(readFileSync(legacy, 'utf8'), 'export const value = "legacy";');
    });
});

Deno.test('cts file protocol: resolves encoded file URLs and payload kinds', async () => {
    await withTempDir('cts-file-protocol', (root) => {
        const handler = new FileHandler(createConfig({ cacheDir: joinPaths(root, 'cache') }));
        const modPath = join(root, 'spaced file.cts').replaceAll('\\', '/');
        writeFileSync(modPath, 'module.exports = 1;\n');
        const url = pathToFileURL(modPath).href;
        const suffix = '?redirect=./nested/../value#tail/part';
        for (const [specifier, expected] of [
            [url, url],
            [url.replace('file.cts', '%66ile.cts').replace(/^file:/, 'FILE:'), url],
            [url + suffix, url + suffix],
        ]) {
            deepStrictEqual(runSync(handler.resolve(specifier, '/entry.ts')), {
                specPath: expected, localPath: modPath, fileKind: 'source',
            });
            strictEqual(handler.localPath(specifier), modPath);
        }
        throws(() => runSync(handler.resolve(pathToFileURL(join(root, 'missing.ts')).href, '/entry.ts')), /File not found/);
    });
});

Deno.test('cts http protocol: normalizes relative URLs and caches successful fetch bytes', async () => {
    await withTempDir('cts-http-protocol', (root) => {
        const handler = new HttpHandler(createConfig({
            cacheDir: joinPaths(root, 'cache'), requestTimeout: 1234, silent: true,
        }));
        const sources = new Map([
            ['https://example.test/pkg/dep.ts', engine.encodeString('export const dep = 1;\n')],
            ['https://example.test/a//entry.js', engine.encodeString('export default "double";\n')],
            ['https://example.test/a/entry.js', engine.encodeString('export default "single";\n')],
            ['https://example.test/a/entry.js/', engine.encodeString('export default "trailing";\n')],
            ['https://example.test/a/entry.js//', engine.encodeString('export default "double trailing";\n')],
            ['https://example.test/a//dep.js', engine.encodeString('export default "double dep";\n')],
            ['https://example.test/a/dep.js', engine.encodeString('export default "single dep";\n')],
        ]);
        const steps: Step[] = [];
        const fetched: string[] = [];
        const handleStep = (step: Step): unknown => {
            steps.push(step);
            if (step.type === StepType.FS_EXISTS) return existsSync(step.path);
            if (step.type === StepType.NET_FETCH) {
                strictEqual(step.timeout, 1234);
                const body = sources.get(step.url);
                ok(body, `unexpected fetch ${step.url}`);
                fetched.push(step.url);
                return { status: 200, headers: [['content-type', 'application/typescript']],
                    body };
            }
            if (step.type === StepType.FS_ENSURE_DIR) {
                mkdirSync(step.path, { recursive: true });
                return undefined;
            }
            if (step.type === StepType.FS_WRITE_BYTES) {
                mkdirSync(join(step.path, '..'), { recursive: true });
                writeFileSync(step.path, step.data as Uint8Array);
                return undefined;
            }
            throw new Error(`unexpected step ${step.type}`);
        };
        const info = drive(handler.resolve('./dep.ts', 'https://example.test/pkg/main.ts'), handleStep);
        strictEqual(info.specPath, 'https://example.test/pkg/dep.ts');
        strictEqual(info.fileKind, 'source');
        strictEqual(readFileSync(info.localPath, 'utf8'), 'export const dep = 1;\n');
        strictEqual(handler.localPath(info.specPath), info.localPath);
        strictEqual(steps.filter(step => step.type === StepType.NET_FETCH).length, 1);
        strictEqual(drive(handler.resolve(info.specPath, 'https://example.test/pkg/main.ts'), (step) => {
            throw new Error(`cached resolve should not request step ${step.type}`);
        }).localPath, info.localPath);

        const cachePaths = new Set([info.localPath]);
        for (const url of sources.keys()) {
            if (url === info.specPath) continue;
            const relative = url.endsWith('/dep.js');
            const parent = relative ? url.slice(0, -'dep.js'.length) + 'entry.js' : '/entry.ts';
            const resolved = drive(handler.resolve(relative ? './dep.js' : url, parent), handleStep);
            strictEqual(resolved.specPath, url);
            strictEqual(cachePaths.has(resolved.localPath), false, url);
            cachePaths.add(resolved.localPath);
            deepStrictEqual(new Uint8Array(readFileSync(resolved.localPath)), sources.get(url), url);
            const cached = drive(handler.resolve(url, parent), (step) => {
                throw new Error(`cached resolve should not request step ${step.type}`);
            });
            strictEqual(cached.localPath, resolved.localPath);
            deepStrictEqual(new Uint8Array(readFileSync(cached.localPath)), sources.get(url), url);
        }
        deepStrictEqual(fetched, [...sources.keys()]);
    });
});

Deno.test('cts http protocol: coalesces concurrent downloads and retries after failure', async () => {
    await withTempDir('cts-http-protocol-concurrent', async root => {
        let requests = 0;
        const server = Deno.serve({ hostname: '127.0.0.1', port: 0 }, () => ++requests === 1
            ? new Response('temporary failure', { status: 503 })
            : new Response('export const value = 1;'));
        const handler = new HttpHandler(createConfig({
            cacheDir: joinPaths(root, 'cache'), requestTimeout: 2000, silent: true,
        }));
        const url = 'http://127.0.0.1:' + server.addr.port + '/shared.ts';
        try {
            const first = await Promise.allSettled([
                runAsync(handler.resolve(url, '/entry-a.ts')),
                runAsync(handler.resolve(url, '/entry-b.ts')),
            ]);
            for (const result of first) {
                ok(result.status === 'rejected');
                strictEqual(result.reason.kind, ErrorKind.NetworkError);
                strictEqual(result.reason.message, 'HTTP 503 fetching ' + url);
            }
            strictEqual(requests, 1);
            const resolved = await runAsync(handler.resolve(url, '/entry-c.ts'));
            strictEqual(resolved.specPath, url);
            strictEqual(readFileSync(resolved.localPath, 'utf8'), 'export const value = 1;');
            strictEqual(requests, 2);
        } finally {
            await withTimeout(server.shutdown(), 3000, 'HTTP source server shutdown');
        }
    });
});

Deno.test('cts http protocol: response statuses preserve errors and classify only misses', async () => {
    await withTempDir('cts-http-protocol-error', (root) => {
        const handler = new HttpHandler(createConfig({ cacheDir: joinPaths(root, 'cache'), silent: true }));
        for (const status of [404, 410, 429, 500, 503]) {
            const url = `https://example.test/status-${status}.ts`;
            const missing = status === 404 || status === 410;
            throws(() => drive(handler.resolve(url, '/entry.ts'), (step) => {
                if (step.type === StepType.FS_EXISTS) return false;
                if (step.type === StepType.NET_FETCH) return { status, headers: [], body: new Uint8Array(0) };
                throw new Error(`unexpected step ${step.type}`);
            }), error => error instanceof Error &&
                error.kind === (missing ? ErrorKind.ModuleNotFound : ErrorKind.NetworkError) &&
                error.message === `HTTP ${status} fetching ${url}` &&
                isResolutionMiss(error) === missing);
        }
    });
});

Deno.test('cts protocols: cached-only rejects HTTP and JSR misses before network', async () => {
    await withTempDir('cts-cached-only-protocols', (root) => {
        const config = createConfig({ cacheDir: joinPaths(root, 'cache'), cachedOnly: true, silent: true });
        const handlers = [
            { handler: new HttpHandler(config), specifier: 'https://example.test/missing.ts' },
            { handler: new JsrHandler(config), specifier: 'jsr:@scope/pkg@1.0.0/mod.ts' },
        ];
        for (const { handler, specifier } of handlers) {
            throws(() => drive(handler.resolve(specifier, '/entry.ts'), (step) => {
                if (step.type === StepType.FS_EXISTS) return false;
                throw new Error(`unexpected network step ${step.type}`);
            }), /--cached-only/);
        }
    });
});

Deno.test('cts jsr protocol: verifies manifest checksum before writing downloaded bytes', async () => {
    await withTempDir('cts-jsr-integrity', (root) => {
        const cacheDir = joinPaths(root, 'cache');
        const source = engine.encodeString('export const value = 1;\n');
        const metadata = engine.encodeString(JSON.stringify({
            manifest: { '/mod.ts': { size: source.byteLength,
                checksum: `sha256-${crypto.hexEncode(crypto.sha256(source))}` } },
        }));
        const steps: Step[] = [];
        const info = drive(new JsrHandler(createConfig({ cacheDir, silent: true }))
            .resolve('jsr:@scope/pkg@1.0.0/mod.ts', '/entry.ts'), (step) => {
            steps.push(step);
            if (step.type === StepType.FS_EXISTS) return false;
            if (step.type === StepType.NET_FETCH) return {
                status: 200, headers: [], body: step.url.endsWith('/1.0.0_meta.json') ? metadata : source,
            };
            if (step.type === StepType.FS_ENSURE_DIR || step.type === StepType.FS_WRITE_BYTES ||
                step.type === StepType.FS_WRITE_TEXT) return undefined;
            throw new Error(`unexpected step ${step.type}`);
        });
        strictEqual(info.specPath, 'jsr:@scope/pkg@1.0.0/mod.ts');
        strictEqual(steps.filter(step => step.type === StepType.NET_FETCH).length, 2);
        const bad = new JsrHandler(createConfig({ cacheDir: joinPaths(root, 'bad-cache'), silent: true }));
        throws(() => drive(bad.resolve('jsr:@scope/pkg@1.0.0/mod.ts', '/entry.ts'), (step) => {
            if (step.type === StepType.FS_EXISTS) return false;
            if (step.type === StepType.NET_FETCH) return {
                status: 200, headers: [], body: step.url.endsWith('/1.0.0_meta.json')
                    ? metadata : engine.encodeString('tampered'),
            };
            return undefined;
        }), /Integrity check failed/);
    });
});

Deno.test('cts jsr protocol: rejects metadata paths outside the package cache', async () => {
    await withTempDir('cts-jsr-path-containment', (root) => {
        const cacheDir = joinPaths(root, 'cache');
        const versionDir = joinPaths(cacheDir, 'jsr', 'scope', 'pkg', '1.0.0');
        const source = engine.encodeString('export const value = 1;\n');
        const checksum = `sha256-${crypto.hexEncode(crypto.sha256(source))}`;
        for (const target of ['../../../../../escaped.ts', '..\\..\\..\\..\\..\\escaped.ts']) {
            const metadata = engine.encodeString(JSON.stringify({ exports: { '.': target },
                manifest: { [`/${target}`]: { size: source.byteLength, checksum } } }));
            const steps: Step[] = [];
            const handler = new JsrHandler(createConfig({ cacheDir, silent: true }));
            throws(() => drive(handler.resolve('jsr:@scope/pkg@1.0.0', '/entry.ts'), (step) => {
                steps.push(step);
                if (step.type === StepType.FS_EXISTS) return false;
                if (step.type === StepType.NET_FETCH) {
                    if (!step.url.endsWith('/1.0.0_meta.json')) throw new Error(`unsafe fetch: ${step.url}`);
                    return { status: 200, headers: [], body: metadata };
                }
                if (step.type === StepType.FS_ENSURE_DIR || step.type === StepType.FS_WRITE_TEXT) return undefined;
                throw new Error(`unsafe path reached step ${step.type}`);
            }), /Unsafe JSR module path/);
            strictEqual(steps.filter(step => step.type === StepType.NET_FETCH).length, 1);
            for (const step of steps) {
                if (step.type !== StepType.FS_ENSURE_DIR && step.type !== StepType.FS_WRITE_TEXT &&
                    step.type !== StepType.FS_WRITE_BYTES) continue;
                const path = normalizePath(step.path);
                ok(path === versionDir || path.startsWith(versionDir + '/'), `path escaped package cache: ${path}`);
            }
        }
    });
});

Deno.test('cts jsr protocol: localPath rejects escaping specifier paths', async () => {
    await withTempDir('cts-jsr-local-path', (cacheDir) => {
        const handler = new JsrHandler(createConfig({ cacheDir, silent: true }));
        throws(() => handler.localPath('jsr:@scope/pkg@1.0.0/../../outside.ts'), /Unsafe JSR module path/);
    });
});

Deno.test('cts jsr protocol: refreshes invalid cached metadata but preserves cache read errors', async () => {
    await withTempDir('cts-jsr-cache-errors', (cacheDir) => {
        const source = engine.encodeString('export const value = 1;\n');
        const metadata = engine.encodeString(JSON.stringify({
            manifest: { '/mod.ts': { checksum: `sha256-${crypto.hexEncode(crypto.sha256(source))}` } },
        }));
        const requests: string[] = [];
        let existsCalls = 0;
        const refreshed = drive(new JsrHandler(createConfig({ cacheDir, silent: true }))
            .resolve('jsr:@scope/pkg@1.0.0/mod.ts', '/entry.ts'), (step) => {
            if (step.type === StepType.FS_EXISTS) return ++existsCalls === 1;
            if (step.type === StepType.FS_READ_TEXT) return '{ not json';
            if (step.type === StepType.NET_FETCH) {
                requests.push(step.url);
                return { status: 200, headers: [], body: step.url.endsWith('_meta.json') ? metadata : source };
            }
            if (step.type === StepType.FS_ENSURE_DIR || step.type === StepType.FS_WRITE_TEXT ||
                step.type === StepType.FS_WRITE_BYTES) return undefined;
            throw new Error(`unexpected step ${step.type}`);
        });
        strictEqual(refreshed.fileKind, 'source');
        strictEqual(requests.length, 2);
        ok(requests[0]!.endsWith('/1.0.0_meta.json'));
        const failure = err(ErrorKind.PermissionError, 'cache read denied');
        let requestedNetwork = false;
        throws(() => drive(new JsrHandler(createConfig({ cacheDir, silent: true }))
            .resolve('jsr:@scope/pkg@1.0.0/mod.ts', '/entry.ts'), (step) => {
            if (step.type === StepType.FS_EXISTS) return true;
            if (step.type === StepType.FS_READ_TEXT) throw failure;
            if (step.type === StepType.NET_FETCH) requestedNetwork = true;
            throw new Error(`unexpected step ${step.type}`);
        }), (error: unknown) => error === failure);
        strictEqual(requestedNetwork, false);
    });
});
