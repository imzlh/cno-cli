import { ok, rejects, strictEqual, throws } from 'node:assert';
import { createConfig } from '../../cts/src/config.ts';
import { codeForKind, err, ErrorKind, isResolutionMiss } from '../../cts/src/errors.ts';
import { StepType } from '../../cts/src/flow.ts';
import { sourceLocationUrl } from '../../cts/src/load/location.ts';
import { HttpHandler } from '../../cts/src/resolve/protocols/http.ts';
import { registerModuleHooks } from '../../cts/src/module-hooks.ts';
import { createStandaloneLoader } from '../../cts/src/runtime/standalone.ts';
import { ModuleOperation } from '../../cts/src/types.ts';
import { toFileUrl } from '../../cts/src/utils/path.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('cts import and require: missing errors preserve operation, specific codes and failure kinds', async () => {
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
                `export function probe(specifier) { return import(specifier); }
                 export function requireProbe(specifier) { return require(specifier); }`, parent,
            );
            const probe = namespace.probe as (specifier: string) => Promise<unknown>;
            const requireProbe = namespace.requireProbe as (specifier: string) => unknown;
            const missingUrl = toFileUrl(`${directory}/missing.js`);
            const suffix = '?redirect=./nested/../value#./part/../tail';
            for (const [specifier, expectedUrl] of [
                ['./missing.js', missingUrl],
                ['././missing.js', missingUrl],
                ['./nested/../missing.js', missingUrl],
                [`${directory}/nested/../missing.js`, missingUrl],
                [`./nested/../missing.js${suffix}`, `${missingUrl}${suffix}`],
                ['./nested/../missing.js#./part/../tail', `${missingUrl}#./part/../tail`],
                [`${directory}/./missing#part.js`, toFileUrl(`${directory}/missing#part.js`)],
                [missingUrl, missingUrl],
            ] as const) {
                await rejects(() => probe(specifier), error => {
                    ok(error instanceof Error);
                    strictEqual(Reflect.get(error, 'code'), 'ERR_MODULE_NOT_FOUND');
                    strictEqual(Reflect.get(error, 'url'), expectedUrl);
                    ok(error.kind === ErrorKind.FileNotFound || error.kind === ErrorKind.ModuleNotFound);
                    return true;
                });
            }
            for (let attempt = 0; attempt < 2; attempt++) {
                throws(() => requireProbe('./missing.js'), error => {
                    ok(error instanceof Error);
                    strictEqual(error.kind, ErrorKind.ModuleNotFound);
                    strictEqual(Reflect.get(error, 'code'), 'MODULE_NOT_FOUND');
                    const cause = Reflect.get(error, 'cause');
                    ok(cause instanceof Error);
                    strictEqual(Reflect.get(cause, 'code'), 'ENOENT');
                    return true;
                });
                await rejects(() => loader.resolver.resolveAsync('./async-missing.js', parent, {
                    operation: ModuleOperation.Require,
                }), { code: 'MODULE_NOT_FOUND' });
            }
            throws(() => loader.resolver.resolve('./async-missing.js', parent, {
                operation: ModuleOperation.Require,
            }), { code: 'MODULE_NOT_FOUND' });
            throws(() => loader.resolver.resolveForInspection('./missing.js', parent, {
                operation: ModuleOperation.Require,
            }), { code: 'MODULE_NOT_FOUND' });
            throws(() => loader.resolver.resolve('./missing.js', parent), { code: 'ENOENT' });
            throws(() => requireProbe('bun:missing-module-fixture'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
            Deno.writeTextFileSync(`${directory}/body-error.js`,
                `Deno.readTextFileSync(${JSON.stringify(`${directory}/body-file-missing`)});`);
            throws(() => requireProbe('./body-error.js'), { code: 'ENOENT' });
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

            const hookedParent = `${directory}/hook-parent.js`;
            const hookedUrl = toFileUrl(hookedParent).replace(/^file:\/\/\/([A-Z]):/, (_match, drive: string) => `file:///${drive.toLowerCase()}:`);
            Deno.writeTextFileSync(hookedParent, 'export const probe = specifier => import(specifier);');
            Deno.writeTextFileSync(`${directory}/hook-child.js`, 'export const value = 42;');
            const driveParent = `c:/cts-hook-parent.js${suffix}`;
            loader.resolver.registerRuntimeModule({ specPath: driveParent, localPath: hookedParent, fileKind: 'source' });
            strictEqual(loader.resolver.getInfo(`C:${driveParent.slice(2)}`).specPath, driveParent);
            strictEqual(loader.resolver.resolve('./hook-child.js', driveParent).localPath, `${directory}/hook-child.js`);
            const hooks = registerModuleHooks({
                resolve(specifier, context, next) {
                    return specifier === 'hook-parent'
                        ? { url: `${hookedUrl}${suffix}`, shortCircuit: true }
                        : next(specifier, context);
                },
            });
            let hooked: Record<string, unknown>;
            try {
                const location = await loader.runtime.resolveAsync('hook-parent', parent);
                strictEqual(sourceLocationUrl(location), `${hookedUrl}${suffix}`);
                strictEqual(loader.resolver.getInfo(location.specPath).specPath, location.specPath);
                hooked = await loader.runtime.evaluate(location);
            } finally {
                hooks.deregister();
            }
            const hookedProbe = hooked.probe as (specifier: string) => Promise<unknown>;
            strictEqual(Reflect.get(await hookedProbe('./hook-child.js') as object, 'value'), 42);
            await rejects(() => hookedProbe('./hook-missing.js'), error => {
                ok(error instanceof Error);
                strictEqual(Reflect.get(error, 'code'), 'ERR_MODULE_NOT_FOUND');
                strictEqual(Reflect.get(error, 'url'), hookedUrl.replace(/hook-parent\.js$/, 'hook-missing.js'));
                return true;
            });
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

function httpStatusOutcome(status: number, handler: HttpHandler): unknown {
    const flow = handler.resolve('https://example.invalid/mod.js', '/entry.js');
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

Deno.test('cts HTTP: only missing statuses are resolution misses', async () => {
    await withTempDir('import-http-errors', root => {
        const handler = new HttpHandler(createConfig({ cacheDir: `${root}/cache`, silent: true }));
        for (const status of [404, 410, 429, 500, 503]) {
            const error = httpStatusOutcome(status, handler);
            ok(error instanceof Error);
            const missing = status === 404 || status === 410;
            strictEqual(error.kind, missing ? ErrorKind.ModuleNotFound : ErrorKind.NetworkError);
            strictEqual(isResolutionMiss(error), missing);
        }
    });
});
