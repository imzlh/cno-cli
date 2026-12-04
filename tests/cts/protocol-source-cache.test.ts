import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig } from '../../cts/src/config.ts';
import { err, ErrorKind } from '../../cts/src/errors.ts';
import { runSync, StepType, type Flow, type Step } from '../../cts/src/flow.ts';
import { DataHandler } from '../../cts/src/resolve/protocols/data.ts';
import { FileHandler } from '../../cts/src/resolve/protocols/file.ts';
import { HttpHandler } from '../../cts/src/resolve/protocols/http.ts';
import { JsrHandler } from '../../cts/src/resolve/protocols/jsr.ts';
import { joinPaths, normalizePath } from '../../cts/src/utils/path.ts';
import { withTempDir } from '../_helpers/temp.ts';

const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

function drive<T>(flow: Flow<T>, handler: (step: Step) => unknown): T {
    let state = flow.next();
    while (!state.done) {
        try {
            state = flow.next(handler(state.value as Step));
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
    });
});

Deno.test('cts data protocol: invalid data URLs fail before writing cache files', async () => {
    await withTempDir('cts-data-invalid', (root) => {
        const handler = new DataHandler(createConfig({ cacheDir: joinPaths(root, 'cache') }));
        throws(() => runSync(handler.resolve('data:text/plain,hello%ZZ', '/entry.ts')), /URL decode failed/);
        throws(() => handler.localPath('data:text/plain'), /Invalid data URL/);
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
        const steps: Step[] = [];
        const info = drive(handler.resolve('./dep.ts', 'https://example.test/pkg/main.ts'), (step) => {
            steps.push(step);
            if (step.type === StepType.FS_EXISTS) return false;
            if (step.type === StepType.NET_FETCH) {
                strictEqual(step.url, 'https://example.test/pkg/dep.ts');
                strictEqual(step.timeout, 1234);
                return { status: 200, headers: [['content-type', 'application/typescript']],
                    body: engine.encodeString('export const dep = 1;\n') };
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
        });
        strictEqual(info.specPath, 'https://example.test/pkg/dep.ts');
        strictEqual(info.fileKind, 'source');
        strictEqual(readFileSync(info.localPath, 'utf8'), 'export const dep = 1;\n');
        strictEqual(handler.localPath(info.specPath), info.localPath);
        strictEqual(steps.filter(step => step.type === StepType.NET_FETCH).length, 1);
        strictEqual(drive(handler.resolve(info.specPath, 'https://example.test/pkg/main.ts'), (step) => {
            throw new Error(`cached resolve should not request step ${step.type}`);
        }).localPath, info.localPath);
    });
});

Deno.test('cts http protocol: non-2xx responses throw module not found errors', async () => {
    await withTempDir('cts-http-protocol-error', (root) => {
        const handler = new HttpHandler(createConfig({ cacheDir: joinPaths(root, 'cache'), silent: true }));
        throws(() => drive(handler.resolve('https://example.test/missing.ts', '/entry.ts'), (step) => {
            if (step.type === StepType.FS_EXISTS) return false;
            if (step.type === StepType.NET_FETCH) return { status: 404, headers: [], body: new Uint8Array(0) };
            throw new Error(`unexpected step ${step.type}`);
        }), /HTTP 404 fetching https:\/\/example\.test\/missing\.ts/);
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

Deno.test('cts jsr protocol: localPath rejects escaping specifier paths', () => {
    const handler = new JsrHandler(createConfig({ cacheDir: '/tmp/cts-jsr-local-path', silent: true }));
    throws(() => handler.localPath('jsr:@scope/pkg@1.0.0/../../outside.ts'), /Unsafe JSR module path/);
});

Deno.test('cts jsr protocol: refreshes invalid cached metadata but preserves cache read errors', () => {
    const cacheDir = '/tmp/cts-jsr-cache-errors';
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
