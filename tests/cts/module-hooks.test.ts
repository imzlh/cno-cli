import { deepStrictEqual, notStrictEqual, strictEqual, throws } from 'node:assert';
import {
    hasModuleLoadHooks,
    hasModuleResolveHooks,
    registerModuleHooks,
    runModuleLoadHooks,
    runModuleResolveHooks,
} from '../../cts/src/module-hooks.ts';
import { createConfig } from '../../cts/src/config.ts';
import { ResolverSourceLoader } from '../../cts/src/load/adapter.ts';
import { SourceCacheMode, type SourceLocation } from '../../cts/src/load/providers.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { V4Runtime } from '../../cts/src/runtime/v4.ts';
import { Transformer } from '../../cts/src/source/transform.ts';
import { ModuleOperation, moduleViewRef } from '../../cts/src/types.ts';
import { joinPaths, toFileUrl } from '../../cts/src/utils/path.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('module hooks: resolve chain snapshots registrations and retains context defaults', () => {
    const context = { parentURL: 'file:///entry.mjs' };
    const override = { parentURL: 'file:///override.mjs' };
    const calls: string[] = [];
    const older = registerModuleHooks({
        resolve(specifier, received, next) {
            calls.push('older');
            strictEqual(received, override);
            return next(`${specifier}/child`);
        },
    });
    const loadOnly = registerModuleHooks({ load() { throw new Error('load hook ran during resolve'); } });
    const newer = registerModuleHooks({
        resolve(specifier, received, next) {
            calls.push('newer');
            strictEqual(received, context);
            older.deregister();
            older.deregister();
            return next(specifier, override);
        },
    });
    try {
        const result = runModuleResolveHooks('probe', context, (specifier, received) => {
            calls.push('terminal');
            strictEqual(received, override);
            return { url: specifier };
        });
        strictEqual(result.url, 'probe/child');
        deepStrictEqual(calls, ['newer', 'older', 'terminal']);

        calls.length = 0;
        runModuleResolveHooks('probe', context, (specifier, received) => {
            calls.push('terminal');
            strictEqual(received, override);
            return { url: specifier };
        });
        deepStrictEqual(calls, ['newer', 'terminal']);
        newer.deregister();
        newer.deregister();
        strictEqual(hasModuleResolveHooks(), false);
        strictEqual(hasModuleLoadHooks(), true);
    } finally {
        newer.deregister();
        loadOnly.deregister();
        older.deregister();
    }
});

Deno.test('module hooks: load chain preserves order, short circuits and thrown errors', () => {
    const calls: string[] = [];
    const failure = new Error('hook failure');
    const older = registerModuleHooks({
        load(url, context, next) {
            calls.push('older');
            if (url === 'fail') throw failure;
            return next(url, context);
        },
    });
    const newer = registerModuleHooks({
        load(url, context, next) {
            calls.push('newer');
            return url === 'virtual' ? { source: 'virtual source', shortCircuit: true } : next(url, context);
        },
    });
    const terminal = () => {
        calls.push('terminal');
        return { source: 'file source' };
    };
    try {
        strictEqual(runModuleLoadHooks('file', {}, terminal).source, 'file source');
        deepStrictEqual(calls, ['newer', 'older', 'terminal']);
        calls.length = 0;
        strictEqual(runModuleLoadHooks('virtual', {}, terminal).source, 'virtual source');
        deepStrictEqual(calls, ['newer']);
        calls.length = 0;
        throws(() => runModuleLoadHooks('fail', {}, terminal), (error) => error === failure);
        deepStrictEqual(calls, ['newer', 'older']);
    } finally {
        newer.deregister();
        older.deregister();
    }
    strictEqual(hasModuleLoadHooks(), false);
});

Deno.test('module hooks: skipped chains require an explicit short circuit', () => {
    const resolve = registerModuleHooks({
        resolve() { return { url: 'file:///virtual.mjs' }; },
    });
    try {
        throws(
            () => runModuleResolveHooks('virtual:', {}, () => ({ url: 'file:///fallback.mjs' })),
            error => error instanceof TypeError &&
                Reflect.get(error, 'code') === 'ERR_INVALID_RETURN_PROPERTY_VALUE',
        );
    } finally {
        resolve.deregister();
    }

    const load = registerModuleHooks({
        load() { return { source: 'export default 1;' }; },
    });
    try {
        throws(
            () => runModuleLoadHooks('file:///virtual.mjs', {}, () => ({ source: '' })),
            error => error instanceof TypeError &&
                Reflect.get(error, 'code') === 'ERR_INVALID_RETURN_PROPERTY_VALUE',
        );
    } finally {
        load.deregister();
    }
});

Deno.test('module hooks: default location mapping stays request-scoped and precedes hook payload selection', async () => {
    await withTempDir('module-hook-default-location', async root => {
        const directory = root.replaceAll('\\', '/');
        const parent = joinPaths(directory, 'parent.js');
        const entry = joinPaths(directory, 'entry.weird');
        const entryUrl = toFileUrl(entry);
        const asset = joinPaths(directory, 'asset.weird');
        const assetUrl = toFileUrl(asset);
        const redirected = joinPaths(directory, 'redirected.weird');
        const redirectedUrl = toFileUrl(redirected);
        const assetSource = 'throw new Error("mapped imported asset executed");';
        Deno.writeTextFileSync(parent, 'export {};');
        Deno.writeTextFileSync(asset, assetSource);
        Deno.writeTextFileSync(entry, `
            import asset from './asset.weird';
            export const value: number = 42;
            export const bytes = asset;
            export const url = import.meta.url;
        `);
        Deno.writeTextFileSync(redirected, `
            const create = (tag: string, props: unknown) => [tag, props];
            export const value = <output answer={42 as number} />;
            export const url = import.meta.url;
        `);
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(directory, '.cache'), disableLock: true, silent: true,
        }), directory);
        const loader = new ResolverSourceLoader(resolver);
        const runtime = new V4Runtime({ loader, transformer: new Transformer({ jsx: 'react', jsxPragma: 'create' }) });
        const mapDefaultLocation = (location: SourceLocation): SourceLocation => location.payloadKind === PayloadKind.Bytes
            ? { ...location, payloadKind: PayloadKind.JavaScript, lang: location.localPath === redirected ? 'tsx' : 'ts' }
            : location;
        const options = { mapDefaultLocation };
        const formats: Array<{ specifier: string; format: string | null | undefined }> = [];
        let controller: ReturnType<typeof registerModuleHooks> | undefined;
        try {
            for (const location of [loader.resolve(entry, parent, options), loader.resolveForInspection(entry, parent, options)]) {
                strictEqual(location.specPath, entryUrl);
                strictEqual(location.localPath, entry);
                strictEqual(location.payloadKind, PayloadKind.JavaScript);
                strictEqual(location.lang, 'ts');
            }
            const ordinary = loader.resolve(entry, parent);
            strictEqual(ordinary.payloadKind, PayloadKind.Bytes);
            strictEqual(ordinary.lang, undefined);
            const attributed = await loader.resolveAsync(asset, parent, { ...options, attributes: { type: 'bytes' } });
            strictEqual(attributed.specPath, assetUrl);
            strictEqual(attributed.payloadKind, PayloadKind.Bytes);
            const source = await runtime.resolveAsync(entry, parent, options);
            strictEqual(source.specPath, entryUrl);
            strictEqual(source.lang, 'ts');
            const namespace = await runtime.evaluate(source);
            strictEqual(namespace.value, 42);
            strictEqual(namespace.url, entryUrl);
            strictEqual(new TextDecoder().decode(namespace.bytes as Uint8Array), assetSource);
            strictEqual(loader.resolve(asset, parent).payloadKind, PayloadKind.Bytes);
            strictEqual((await loader.resolveAsync(entry, parent)).payloadKind, PayloadKind.Bytes);

            controller = registerModuleHooks({
                resolve(specifier, context, nextResolve) {
                    if (specifier === 'short-bytes') return { url: assetUrl, format: 'bytes', shortCircuit: true };
                    if (specifier === 'attribute-bytes') {
                        return nextResolve(assetUrl, { ...context, importAttributes: { type: 'bytes' } });
                    }
                    const result = nextResolve(specifier === 'redirect' ? redirectedUrl
                        : specifier === 'bytes' ? assetUrl : specifier, context);
                    formats.push({ specifier, format: result.format });
                    return specifier === 'bytes' ? { ...result, format: 'bytes' } : result;
                },
                load(url, context, nextLoad) {
                    if (url === assetUrl) strictEqual(context.format, 'bytes');
                    return nextLoad(url, context);
                },
            });
            const forwardedUrl = entryUrl + '?forwarded';
            const forwarded = await runtime.resolveAsync(forwardedUrl, parent, options);
            strictEqual(forwarded.specPath, forwardedUrl);
            strictEqual(forwarded.localPath, entry);
            strictEqual(forwarded.lang, 'ts');
            const forwardedNamespace = await runtime.evaluate(forwarded);
            strictEqual(forwardedNamespace.value, 42);
            strictEqual(forwardedNamespace.url, forwardedUrl);
            strictEqual(new TextDecoder().decode(forwardedNamespace.bytes as Uint8Array), assetSource);
            strictEqual(formats.find(result => result.specifier === forwardedUrl)?.format, 'module-typescript');
            strictEqual(formats.find(result => result.specifier === './asset.weird')?.format, 'bytes');

            const redirect = runtime.resolve('redirect', parent, options);
            strictEqual(redirect.specPath, redirectedUrl);
            strictEqual(redirect.localPath, redirected);
            strictEqual(redirect.lang, 'tsx');
            const redirectedNamespace = await runtime.evaluate(redirect);
            deepStrictEqual(redirectedNamespace.value, ['output', { answer: 42 }]);
            strictEqual(redirectedNamespace.url, redirectedUrl);

            const bytes = runtime.resolve('bytes', parent, options);
            strictEqual(bytes.specPath, moduleViewRef(assetUrl, 'binary'));
            strictEqual(bytes.url, assetUrl);
            strictEqual(bytes.localPath, asset);
            strictEqual(bytes.payloadKind, PayloadKind.Bytes);
            strictEqual(formats.find(result => result.specifier === 'bytes')?.format, 'module-typescript');
            const bytesNamespace = await runtime.evaluate(bytes);
            strictEqual(new TextDecoder().decode(bytesNamespace.default as Uint8Array), assetSource);
            const shortBytes = await runtime.resolveAsync('short-bytes', parent, options);
            strictEqual(shortBytes.specPath, bytes.specPath);
            strictEqual(shortBytes.url, assetUrl);
            strictEqual(shortBytes.payloadKind, PayloadKind.Bytes);
            strictEqual(await runtime.evaluate(shortBytes), bytesNamespace);
            const attributeBytes = runtime.resolve('attribute-bytes', parent, options);
            strictEqual(attributeBytes.specPath, assetUrl);
            strictEqual(attributeBytes.localPath, asset);
            strictEqual(attributeBytes.payloadKind, PayloadKind.Bytes);
            const assetNamespace = await runtime.evaluate(attributeBytes);
            strictEqual(new TextDecoder().decode(assetNamespace.default as Uint8Array), assetSource);
            notStrictEqual(assetNamespace, bytesNamespace);
        } finally {
            controller?.deregister();
            runtime.dispose();
            loader.extensions.dispose();
            resolver.close();
        }
    });
});

Deno.test('module hooks: adapter preserves resolution identity and forwarded source language', async () => {
    await withTempDir('module-hook-location', async root => {
        const directory = root.replaceAll('\\', '/');
        const parent = joinPaths(directory, 'entry.js');
        const first = joinPaths(directory, 'first.js');
        const second = joinPaths(directory, 'second.js');
        const firstUrl = toFileUrl(first);
        const rawUrl = firstUrl.replace(/first\.js$/, '%66irst.js').replace(/^file:/, 'FILE:');
        const virtual = joinPaths(directory, 'virtual.js');
        const virtualUrl = toFileUrl(virtual);
        const lockedUrl = toFileUrl(joinPaths(directory, 'locked.js'));
        const scopedUrl = `${virtualUrl}?mode=one#scope`;
        const typed = joinPaths(directory, 'typed.js');
        const typedUrl = toFileUrl(typed);
        const payload = joinPaths(directory, 'payload.js');
        const payloadUrl = `${toFileUrl(payload)}?view=1#payload`;
        const json = joinPaths(directory, 'data.json');
        const jsonUrl = toFileUrl(json);
        const source = `
            import * as self from ${JSON.stringify(firstUrl)};
            export { self };
            export const url = import.meta.url;
            export function load() { return require('./second.js'); }
        `;
        Deno.writeTextFileSync(parent, 'export {};');
        Deno.writeTextFileSync(first, source);
        Deno.writeTextFileSync(second, 'export const value = "second";');
        Deno.writeTextFileSync(typed, 'export const value: number = 42; export const url = import.meta.url;');
        Deno.writeTextFileSync(payload, 'export const value = "original";');
        Deno.writeTextFileSync(json, '{"value":42}');
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(directory, '.cache'), disableLock: true, silent: true,
            importMap: { [firstUrl]: toFileUrl(second) },
        }), directory);
        const loader = new ResolverSourceLoader(resolver);
        const runtime = new V4Runtime({ loader });
        const secondParents: Array<string | undefined> = [];
        const loadUrls: string[] = [];
        const sourceLanguageFormats: string[] = [];
        const requestContexts: Array<{ url: string; conditions: string[]; attributes: Record<string, unknown> }> = [];
        const options = { operation: ModuleOperation.Require, attributes: { purpose: 'final-target' } };
        loader.extensions.registerProtocol('lang-test', {
            resolve(request) {
                if (request.specifier !== 'lang-test:lower' && request.specifier !== 'lang-test:upper') return null;
                return {
                    specPath: request.specifier,
                    payloadKind: PayloadKind.JavaScript,
                    lang: request.specifier.endsWith('upper') ? 'TS' : 'ts',
                };
            },
            load(location) {
                return {
                    source: 'export const value: number = 42;',
                    descriptor: {
                        payloadKind: PayloadKind.JavaScript,
                        sourceDigest: location.specPath,
                        lang: location.lang,
                    },
                    cacheMode: SourceCacheMode.Runtime,
                };
            },
        });
        const controller = registerModuleHooks({
            resolve(specifier, context, nextResolve) {
                if (specifier.startsWith('hook-context:')) return { url: specifier, shortCircuit: true };
                if (specifier === 'probe') {
                    const firstResult = nextResolve('./first.js', context);
                    nextResolve('./second.js', context);
                    return { ...firstResult };
                }
                if (specifier === 'alias' || specifier === firstUrl) return { url: rawUrl, shortCircuit: true };
                if (specifier === 'text') return { ...nextResolve('./first.js', context), format: 'text' };
                if (specifier === 'typed-resolve') {
                    return { ...nextResolve(`${typedUrl}?resolved`, context), format: 'module-typescript' };
                }
                if (specifier === 'typed-null') {
                    return { ...nextResolve(`${typedUrl}?default`, context), format: 'commonjs-typescript' };
                }
                if (specifier === './second.js') secondParents.push(context.parentURL);
                return nextResolve(specifier, context);
            },
            load(url, context, nextLoad) {
                loadUrls.push(url);
                if (url.startsWith('lang-test:')) sourceLanguageFormats.push(context.format ?? '');
                if (url === payloadUrl) {
                    const source = context.format === 'text' ? 'HOOKED_TEXT'
                        : context.format === 'bytes' ? 'HOOKED_BYTES'
                        : 'export const value = "hooked"; export const url = import.meta.url;';
                    return { ...nextLoad(url, context), source };
                }
                if (url.startsWith('hook-context:')) {
                    requestContexts.push({
                        url, conditions: [...(context.conditions ?? [])], attributes: { ...context.importAttributes },
                    });
                    context.conditions?.push('hook-mutated');
                    if (context.importAttributes) context.importAttributes.purpose = 'hook-mutated';
                    if (context.conditions?.includes('require')) {
                        if (url === 'hook-context:retry-load') throw new Error('require source unavailable');
                        if (url === 'hook-context:retry-parse') return { source: 'export const = ;', shortCircuit: true };
                    }
                    return { source: 'export const value = 42;', shortCircuit: true };
                }
                if (url.startsWith(virtualUrl)) {
                    strictEqual(context.importAttributes?.purpose, 'final-target');
                    return { source: 'export const value = "virtual";', shortCircuit: true };
                }
                if (url.startsWith(typedUrl)) {
                    if (url.endsWith('?module-typescript') || url.endsWith('?commonjs-typescript')) {
                        const format = url.slice(url.indexOf('?') + 1);
                        const result = nextLoad(url, { ...context, format });
                        strictEqual(result.format, format);
                        return result;
                    }
                    if (url.endsWith('?resolved') || url.endsWith('?default')) {
                        strictEqual(context.format, 'module-typescript');
                        const result = nextLoad(url, url.endsWith('?default') ? { ...context, format: null } : context);
                        strictEqual(result.format, 'module-typescript');
                        return result;
                    }
                    if (url.endsWith('?invalid-payload')) return nextLoad(url, { ...context, format: 'json' });
                    if (url.endsWith('?redirect-payload')) return nextLoad(jsonUrl, context);
                }
                return nextLoad(url, context);
            },
        });
        try {
            strictEqual(loader.resolveFinalTarget(firstUrl, parent, options).specPath, firstUrl);
            const resolved = loader.resolve('probe', parent);
            strictEqual(resolved.specPath, firstUrl);
            strictEqual(resolved.localPath, first);
            runtime.compiler.prepare(runtime.resolve(firstUrl, parent));
            strictEqual(runtime.graph.records().length, 0);
            const alias = runtime.resolve('alias', parent);
            strictEqual(alias.specPath, firstUrl);
            strictEqual(alias.url, rawUrl);
            const namespace = await runtime.evaluate(alias);
            strictEqual(namespace.self, namespace);
            strictEqual(namespace.url, rawUrl);
            strictEqual(await runtime.import(firstUrl, parent), namespace);
            strictEqual(runtime.location(firstUrl).url, rawUrl);
            secondParents.length = 0;
            strictEqual((namespace.load as () => Record<string, unknown>)().value, 'second');
            strictEqual((runtime.require('./second.js', firstUrl) as Record<string, unknown>).value, 'second');
            strictEqual((await runtime.import('./second.js', firstUrl)).value, 'second');
            deepStrictEqual(secondParents, [rawUrl, rawUrl, rawUrl]);
            strictEqual(runtime.location(firstUrl).url, rawUrl);

            const text = runtime.resolve('text', parent);
            loadUrls.length = 0;
            strictEqual((await runtime.evaluate(text)).default, source);
            strictEqual(loadUrls.length > 0, true);
            strictEqual(loadUrls.every(url => url === firstUrl), true);

            loadUrls.length = 0;
            const payloadNamespace = await runtime.evaluate(runtime.resolve(payloadUrl, parent));
            strictEqual(payloadNamespace.value, 'hooked');
            strictEqual(payloadNamespace.url, payloadUrl);
            for (const type of ['text', 'bytes']) {
                const view = runtime.resolve(payloadUrl, parent, { attributes: { type } });
                strictEqual(view.specPath, moduleViewRef(payloadUrl, type === 'text' ? 'text' : 'binary'));
                strictEqual(view.url, payloadUrl);
                strictEqual(resolver.getInfo(view.specPath).specPath, payloadUrl);
                const viewNamespace = await runtime.evaluate(view);
                notStrictEqual(viewNamespace, payloadNamespace);
                strictEqual(type === 'text' ? viewNamespace.default
                    : new TextDecoder().decode(viewNamespace.default as Uint8Array), `HOOKED_${type.toUpperCase()}`);
                strictEqual(runtime.requireLocation(view), viewNamespace);
            }
            strictEqual(await runtime.import(payloadUrl, parent), payloadNamespace);
            deepStrictEqual(loadUrls, [payloadUrl, payloadUrl, payloadUrl]);

            strictEqual(loader.resolveFinalTarget(rawUrl, parent, options).specPath, firstUrl);
            strictEqual(loader.resolveFinalTarget(virtual, parent, options).specPath, virtualUrl);
            strictEqual((runtime.requireLocation(loader.resolveFinalTarget(virtualUrl, parent, options)) as { value: string }).value, 'virtual');
            const scoped = loader.resolveFinalTarget(scopedUrl, parent, options);
            strictEqual(scoped.specPath, scopedUrl);
            strictEqual(scoped.localPath, virtual);
            strictEqual((runtime.requireLocation(scoped) as { value: string }).value, 'virtual');

            resolver.lockStore.setModule({ specPath: lockedUrl, localPath: first, fileKind: 'source' });
            strictEqual(loader.resolveFinalTarget(lockedUrl, parent, options).localPath, first);

            for (const format of ['module-typescript', 'commonjs-typescript']) {
                const location = runtime.resolve(`${typedUrl}?${format}`, parent);
                const namespace = await runtime.evaluate(location);
                strictEqual(namespace.value, 42);
                strictEqual(namespace.url, `${typedUrl}?${format}`);
                strictEqual(runtime.requireLocation(location), namespace);
            }
            for (const specifier of ['typed-resolve', 'typed-null']) {
                const location = runtime.resolve(specifier, parent);
                strictEqual(location.lang, 'ts');
                strictEqual((await runtime.evaluate(location)).value, 42);
            }

            for (const specifier of ['lang-test:lower', 'lang-test:upper']) {
                strictEqual((await runtime.evaluate(runtime.resolve(specifier, parent))).value, 42);
            }
            deepStrictEqual(sourceLanguageFormats, ['module-typescript', 'module-typescript']);

            for (const suffix of ['invalid-payload', 'redirect-payload']) {
                const invalidPayload = loader.resolve(`${typedUrl}?${suffix}`, parent);
                throws(() => loader.loadSync(invalidPayload), /cannot change the resolved payload kind/);
            }

            for (const failure of ['load', 'parse']) {
                const specifier = `hook-context:retry-${failure}`;
                const published = runtime.graph.records().length;
                throws(() => runtime.require(specifier, parent));
                strictEqual(runtime.graph.records().length, published);
                strictEqual(runtime.graph.get(specifier), undefined);
                const namespace = await runtime.import(specifier, parent);
                strictEqual(namespace.value, 42);
                strictEqual(runtime.require(specifier, parent), namespace);
                deepStrictEqual(requestContexts.filter(context => context.url === specifier)
                    .map(context => context.conditions.includes('require')), [true, false]);
            }

            const sharedUrl = 'hook-context:shared';
            const firstOptions = {
                operation: ModuleOperation.Require,
                conditions: ['request-first'],
                attributes: { purpose: 'first' },
            };
            const secondOptions = {
                operation: ModuleOperation.DynamicImport,
                conditions: ['request-second'],
                attributes: { purpose: 'second' },
            };
            const finalOptions = { conditions: ['request-final'], attributes: { purpose: 'final' } };
            const [firstRequest, secondRequest] = await Promise.all([
                runtime.resolveAsync(sharedUrl, parent, firstOptions),
                runtime.resolveAsync(sharedUrl, parent, secondOptions),
            ]);
            const finalRequest = loader.resolveFinalTarget(sharedUrl, parent, finalOptions);
            strictEqual(loader.resolveForInspection(sharedUrl, parent, {
                conditions: ['request-inspection'], attributes: { purpose: 'inspection' },
            }).specPath, sharedUrl);
            for (const requestOptions of [firstOptions, secondOptions, finalOptions]) {
                requestOptions.conditions.push('caller-mutated');
                requestOptions.attributes.purpose = 'caller-mutated';
            }
            await Promise.all([
                runtime.loader.load(secondRequest), runtime.loader.load(firstRequest), runtime.loader.load(finalRequest),
            ]);
            const expectedContexts = [
                {
                    url: sharedUrl,
                    conditions: ['default', 'import', 'module-sync', 'node', 'node-addons', 'request-second'],
                    attributes: { purpose: 'second' },
                },
                {
                    url: sharedUrl,
                    conditions: ['default', 'module-sync', 'node', 'node-addons', 'request-first', 'require'],
                    attributes: { purpose: 'first' },
                },
                {
                    url: sharedUrl,
                    conditions: ['default', 'import', 'module-sync', 'node', 'node-addons', 'request-final'],
                    attributes: { purpose: 'final' },
                },
            ];
            deepStrictEqual(requestContexts.filter(context => context.url === sharedUrl), expectedContexts);
            await Promise.all([
                runtime.loader.load(finalRequest), runtime.loader.load(firstRequest), runtime.loader.load(secondRequest),
            ]);
            deepStrictEqual(requestContexts.filter(context => context.url === sharedUrl).slice(3),
                [expectedContexts[2], expectedContexts[1], expectedContexts[0]]);
            controller.deregister();
            const lateOptions = {
                operation: ModuleOperation.Require,
                conditions: ['request-late'],
                attributes: { purpose: 'late' },
            };
            const lateRequest = await loader.resolveAsync('lang-test:lower', parent, lateOptions);
            lateOptions.conditions.push('caller-mutated');
            lateOptions.attributes.purpose = 'caller-mutated';
            const lateContexts: Array<{ conditions?: string[]; importAttributes?: Record<string, unknown> }> = [];
            const lateController = registerModuleHooks({
                load(url, context, nextLoad) {
                    if (url !== lateRequest.specPath) return nextLoad(url, context);
                    lateContexts.push({
                        conditions: [...(context.conditions ?? [])],
                        importAttributes: { ...context.importAttributes },
                    });
                    context.conditions?.push('hook-mutated');
                    if (context.importAttributes) context.importAttributes.purpose = 'hook-mutated';
                    return nextLoad(url, context);
                },
            });
            try {
                await loader.load(lateRequest);
                await loader.load(lateRequest);
                deepStrictEqual(lateContexts, Array.from({ length: 2 }, () => ({
                    conditions: ['default', 'module-sync', 'node', 'node-addons', 'request-late', 'require'],
                    importAttributes: { purpose: 'late' },
                })));
            } finally {
                lateController.deregister();
            }
        } finally {
            controller.deregister();
            runtime.dispose();
            loader.extensions.dispose();
            resolver.close();
        }
    });
});
