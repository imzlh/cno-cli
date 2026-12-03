import { ok, rejects, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConfig } from '../../cts/src/config.ts';
import { codeForKind, err, ErrorKind, isResolutionMiss } from '../../cts/src/errors.ts';
import { StepType } from '../../cts/src/flow.ts';
import { HttpHandler } from '../../cts/src/resolve/protocols/http.ts';
import { createStandaloneLoader } from '../../cts/src/runtime/standalone.ts';
import { toFileUrl } from '../../cts/src/utils/path.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('cts import: real hook errors preserve missing URLs, specific codes and failure kinds', async () => {
    await withTempDir('import-error-codes', async root => {
        const directory = root.replaceAll('\\', '/');
        const parent = `${directory}/entry.js`;
        Deno.writeTextFileSync(parent, 'export {};');
        const loader = createStandaloneLoader(createConfig({
            cacheDir: `${directory}/cache`, disableLock: true, enableCache: false,
            enableOxc: false, enableNode: false, cachedOnly: true, silent: true,
        }));
        const failures = new Map<string, Error>([
            ['failure:package', err(ErrorKind.ModuleNotFound, 'package export', undefined, 'ERR_PACKAGE_PATH_NOT_EXPORTED')],
            ['failure:network', err(ErrorKind.NetworkError, 'transport failure')],
            ['failure:generic', new Error('provider failure')],
        ]);
        loader.extensions.registerProtocol('failure', {
            resolve(request) { throw failures.get(request.specifier); },
        });
        try {
            const namespace = await loader.runtime.evaluateSourceEntry(
                'export function probe(specifier) { return import(specifier); }', parent,
            );
            const probe = namespace.probe as (specifier: string) => Promise<unknown>;
            const missingUrl = toFileUrl(`${directory}/missing.js`);
            for (const specifier of ['./missing.js', missingUrl]) {
                await rejects(() => probe(specifier), error => {
                    ok(error instanceof Error);
                    strictEqual(Reflect.get(error, 'code'), 'ERR_MODULE_NOT_FOUND');
                    strictEqual(Reflect.get(error, 'url'), missingUrl);
                    ok(error.kind === ErrorKind.FileNotFound || error.kind === ErrorKind.ModuleNotFound);
                    return true;
                });
            }
            await rejects(() => probe('cts-missing-package-fixture'), error => {
                ok(error instanceof Error);
                strictEqual(Reflect.get(error, 'code'), 'ERR_MODULE_NOT_FOUND');
                ok(!Object.hasOwn(error, 'url'));
                return true;
            });
            await rejects(() => probe('failure:package'), error => {
                ok(error instanceof Error);
                strictEqual(Reflect.get(error, 'code'), 'ERR_PACKAGE_PATH_NOT_EXPORTED');
                ok(!Object.hasOwn(error, 'url'));
                return true;
            });
            for (const [specifier, kind] of [
                ['failure:network', ErrorKind.NetworkError],
                ['failure:generic', ErrorKind.Generic],
            ] as const) {
                await rejects(() => probe(specifier), error => {
                    ok(error instanceof Error);
                    strictEqual(error.kind, kind);
                    strictEqual(Reflect.get(error, 'code'), codeForKind(kind));
                    ok(!isResolutionMiss(error));
                    return true;
                });
            }
        } finally {
            loader.dispose();
        }
    });
});

Deno.test('cts err: error codes distinguish source errors, resolution misses and other failures', () => {
    const codeless = new Set([ErrorKind.SyntaxError, ErrorKind.TransformError]);
    const missing = new Set([ErrorKind.ModuleNotFound, ErrorKind.FileNotFound]);
    for (const kind of Object.values(ErrorKind)) {
        if (typeof kind !== 'number') continue;
        const error = err(kind, `probe ${kind}`);
        const code = Reflect.get(error, 'code');
        if (codeless.has(kind)) strictEqual(code, undefined);
        else {
            strictEqual(typeof code, 'string');
            ok((code as string).length > 0);
        }
        strictEqual(isResolutionMiss(error), missing.has(kind));
    }
    strictEqual(codeForKind(ErrorKind.ModuleNotFound), 'MODULE_NOT_FOUND');
    strictEqual(codeForKind(ErrorKind.FileNotFound), 'ENOENT');
});

function httpStatusOutcome(status: number): unknown {
    const config = createConfig({ cacheDir: '/unused-import-error-cache', silent: true });
    const flow = new HttpHandler(config).resolve('https://example.invalid/mod.js', '/entry.js');
    let step = flow.next();
    while (!step.done && step.value.type !== StepType.NET_FETCH) step = flow.next(undefined);
    ok(!step.done, 'expected a transport request');
    try {
        flow.next({ status, headers: [], body: new Uint8Array(0) });
    } catch (error) {
        return error;
    }
    throw new Error('status unexpectedly resolved');
}

Deno.test('cts HTTP: only missing statuses are resolution misses', () => {
    for (const status of [404, 410, 429, 500, 503]) {
        const error = httpStatusOutcome(status);
        ok(error instanceof Error);
        const missing = status === 404 || status === 410;
        strictEqual(error.kind, missing ? ErrorKind.ModuleNotFound : ErrorKind.NetworkError);
        strictEqual(isResolutionMiss(error), missing);
    }
});

Deno.test('cts JSR: metadata and source status failures use the HTTP classification', () => {
    const source = readFileSync(join(import.meta.dirname!, '../../cts/src/resolve/protocols/jsr.ts'), 'utf8');
    strictEqual((source.match(/this\.httpStatusError\(res\.status/g) ?? []).length, 2);
});

Deno.test('cts flow: transfer failures preserve NetworkError classification', () => {
    const source = readFileSync(join(import.meta.dirname!, '../../cts/src/flow.ts'), 'utf8');
    for (const call of ['await curl.perform()', 'curl.performSync()']) {
        const start = source.indexOf(call);
        ok(start > 0);
        ok(source.slice(start, start + 120).includes('catch (e) {'));
        ok(source.indexOf('fetchFailed(step, e)', start) > start);
    }
    ok(/err\(ErrorKind\.NetworkError, `Failed to fetch/.test(source));
});
