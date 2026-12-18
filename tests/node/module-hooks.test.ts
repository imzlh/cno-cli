import { ok, strictEqual, throws } from 'node:assert';
import Module, * as module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('module hooks: require-in-the-middle style _load patch can rewrite exports', () => {
    return withTempDir('module-hooks-ritm', (root) => {
        Deno.writeTextFileSync(path.join(root, 'dep.js'), 'module.exports = { original: true };');
        const req = module.createRequire(path.join(root, 'entry.cjs'));

        const orig = Module._load;
        let calls = 0;
        try {
            Module._load = function (request: string, parent: unknown, isMain: boolean) {
                calls++;
                const exports = orig.call(this, request, parent, isMain);
                if (String(request).includes('dep') && exports && typeof exports === 'object') {
                    return { ...(exports as object), instrumented: true };
                }
                return exports;
            };
            const loaded = req('./dep.js') as { original: boolean; instrumented: boolean };
            strictEqual(loaded.original, true);
            strictEqual(loaded.instrumented, true);
        } finally {
            Module._load = orig;
        }
        strictEqual(calls, 1);
    });
});

Deno.test('module hooks: require.extensions is one shared table', () => {
    const a = module.createRequire(path.join(Deno.cwd(), 'a.cjs')) as unknown as { extensions: unknown; cache: unknown };
    const b = module.createRequire(path.join(Deno.cwd(), 'b.cjs')) as unknown as { extensions: unknown; cache: unknown };
    strictEqual(a.extensions, b.extensions, 'two createRequire() results must share one extensions table');
    strictEqual(a.extensions, Module._extensions, 'require.extensions must be Module._extensions');
    strictEqual(a.cache, Module._cache, 'require.cache must be Module._cache');
});

Deno.test('module hooks: require.extensions handlers use Module._compile and share Node cache state', () => {
    return withTempDir('module-hooks-ext', (root) => {
        const filename = path.join(root, 'data.custom');
        Deno.writeTextFileSync(filename, 'not JavaScript {{{');
        const entry = new Module(path.join(root, 'entry.cjs'));
        const table = Module._extensions as Record<string, ((mod: InstanceType<typeof Module>, filename: string) => unknown) | undefined>;
        const originalCustom = table['.custom'];
        let handlerCalls = 0;
        let wasCachedBeforeHandler = false;
        let wasUnloadedBeforeHandler = false;
        const handler = (mod: InstanceType<typeof Module>, resolved: string): unknown => {
            handlerCalls++;
            wasCachedBeforeHandler = Module._cache[resolved] === mod;
            wasUnloadedBeforeHandler = !mod.loaded;
            mod._compile('module.exports = { value: 42, filename: __filename, dirname: __dirname };', resolved);
            return 'handler return values are ignored';
        };
        table['.custom'] = handler;
        try {
            Object.defineProperty(table, '.defined', { value: handler, configurable: true, writable: true });
            strictEqual(table['.defined'], handler, 'defineProperty must accept an executable extension handler');
            delete table['.defined'];

            const loaded = entry.require('./data') as { value: number; filename: string; dirname: string };
            const cached = Module._cache[filename] as InstanceType<typeof Module>;
            strictEqual(entry.require('./data'), loaded, 'the second require must return the cached exports object');
            strictEqual(entry.require('./data.custom'), loaded, 'explicit and extensionless requests share the resolved module');
            strictEqual(Module._resolveFilename('./data', entry), filename);
            strictEqual(loaded.value, 42);
            strictEqual(loaded.filename, filename);
            strictEqual(loaded.dirname, root);
            strictEqual(handlerCalls, 1);
            strictEqual(wasCachedBeforeHandler, true);
            strictEqual(wasUnloadedBeforeHandler, true);
            strictEqual(cached.loaded, true);
            strictEqual(cached.parent, entry);
            ok(entry.children.includes(cached));
        } finally {
            delete Module._cache[filename];
            if (originalCustom === undefined) delete table['.custom'];
            else table['.custom'] = originalCustom;
        }
    });
});

Deno.test('module hooks: failed extension handlers preserve errors and clean cache and children for retry', () => {
    return withTempDir('module-hooks-ext-failure', (root) => {
        const filename = path.join(root, 'fail.custom');
        Deno.writeTextFileSync(filename, 'ignored');
        const entry = new Module(path.join(root, 'entry.cjs'));
        const table = Module._extensions as Record<string, ((mod: InstanceType<typeof Module>, filename: string) => unknown) | undefined>;
        const original = table['.custom'];
        const failure = Object.assign(new Error('extension handler failed'), { code: 'ERR_EXTENSION_ORACLE' });
        let calls = 0;
        table['.custom'] = () => {
            calls++;
            throw failure;
        };
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                let caught: unknown;
                try {
                    entry.require('./fail.custom');
                } catch (error) {
                    caught = error;
                }
                strictEqual(caught, failure, 'the original thrown object must escape unchanged');
                strictEqual(Module._cache[filename], undefined);
                strictEqual(entry.children.some(child => child.filename === filename), false);
            }
            strictEqual(calls, 2, 'a failed module must be retried on the next require');
        } finally {
            if (original === undefined) delete table['.custom'];
            else table['.custom'] = original;
            delete Module._cache[filename];
        }
    });
});

Deno.test('module hooks: registerHooks loads custom source for an unregistered extension', () => {
    return withTempDir('module-hooks-custom-load', (root) => {
        const filename = path.join(root, 'data.custom');
        const targetUrl = pathToFileURL(filename).href;
        Deno.writeTextFileSync(filename, 'not JavaScript {{{');
        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const controller = module.registerHooks({
            resolve(specifier: string, context: unknown, next: (specifier: string, context?: unknown) => unknown) {
                return specifier === './data.custom'
                    ? { url: targetUrl, format: 'module', shortCircuit: true }
                    : next(specifier, context);
            },
            load(url: string, context: unknown, next: (url: string, context?: unknown) => unknown) {
                return url === targetUrl
                    ? { source: 'module.exports = { handled: true, filename: __filename };', shortCircuit: true }
                    : next(url, context);
            },
        } as never);
        try {
            const loaded = req('./data.custom') as { handled: boolean; filename: string };
            strictEqual(loaded.handled, true);
            strictEqual(loaded.filename.replaceAll('\\', '/'), filename.replaceAll('\\', '/'));
        } finally {
            controller.deregister();
        }
    });
});

Deno.test('module hooks: a custom .js handler can call the original CTS extension without recursion', () => {
    return withTempDir('module-hooks-js-extension', (root) => {
        const filename = path.join(root, 'dep.js');
        Deno.writeTextFileSync(filename, 'module.exports = { original: true };');
        const entry = new Module(path.join(root, 'entry.cjs'));
        const table = Module._extensions as Record<string, ((mod: InstanceType<typeof Module>, filename: string) => unknown) | undefined>;
        const original = table['.js']!;
        let calls = 0;
        table['.js'] = function (mod, resolved) {
            calls++;
            original.call(this, mod, resolved);
        };
        try {
            const loaded = entry.require('./dep.js') as { original: boolean };
            strictEqual(loaded.original, true);
            strictEqual(calls, 1);
            strictEqual((Module._cache[filename] as InstanceType<typeof Module>).loaded, true);
        } finally {
            table['.js'] = original;
            delete Module._cache[filename];
        }
    });
});

Deno.test('module hooks: registerHooks transforms source without replacing extension handlers', () => {
    return withTempDir('module-hooks-pirates', (root) => {
        const filename = path.join(root, 'dep.js');
        const targetUrl = pathToFileURL(filename).href;
        Deno.writeTextFileSync(filename, 'module.exports = { base: true };');
        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const table = Module._extensions;
        const originalJs = table['.js'];
        const customJs = () => {};
        table['.js'] = customJs;
        strictEqual(table['.js'], customJs, 'extension handlers are mutable');
        table['.js'] = originalJs;
        strictEqual(table['.js'], originalJs);

        let resolveCalls = 0;
        let loadCalls = 0;
        const controller = module.registerHooks({
            resolve(specifier: string, context: unknown, next: (specifier: string, context?: unknown) => unknown) {
                resolveCalls++;
                return next(specifier, context);
            },
            load(url: string, context: unknown, next: (url: string, context?: unknown) => {
                source: string | Uint8Array | ArrayBuffer;
            }) {
                const result = next(url, context);
                if (url !== targetUrl) return result;
                loadCalls++;
                const source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
                return { ...result, source: `${source}\nmodule.exports.transformed = true;` };
            },
        } as never);
        try {
            const loaded = req('./dep.js') as { base: boolean; transformed: boolean };
            ok(resolveCalls > 0, 'resolve hook must fire');
            strictEqual(loadCalls, 1);
            strictEqual(loaded.base, true);
            strictEqual(loaded.transformed, true);
        } finally {
            controller.deregister();
        }
    });
});

Deno.test('module hooks: resolve hook is shared with CTS import.meta.resolve', () => {
    return withTempDir('module-hooks-meta-resolve', (root) => {
        const importer = path.join(root, 'vite.config.mjs');
        const dependency = path.join(root, 'dep.mjs');
        Deno.writeTextFileSync(importer, 'export default {};\n');
        Deno.writeTextFileSync(dependency, 'export const value = 42;\n');

        const prefix = 'vite-module-runner:import-meta-resolve/v1/';
        let calls = 0;
        const controller = module.registerHooks({
            resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c?: unknown) => { url: string }) {
                calls++;
                if (specifier.startsWith(prefix)) {
                    const [nextSpecifier, parentURL] = JSON.parse(specifier.slice(prefix.length)) as [string, string];
                    specifier = nextSpecifier;
                    context.parentURL = parentURL;
                }
                return nextResolve(specifier, context);
            },
        } as never);

        let resolved: string;
        try {
            const request = prefix + JSON.stringify(['./dep.mjs', pathToFileURL(importer).href]);
            resolved = import.meta.resolve(request);
        } finally {
            controller.deregister();
        }

        strictEqual(fileURLToPath(resolved), dependency);
        strictEqual(calls, 1, 'CTS import.meta.resolve must traverse the registered hook exactly once');
        import.meta.resolve('./module.test.ts');
        strictEqual(calls, 1, 'deregister must detach the hook from CTS');
    });
});

Deno.test('module hooks: resolve hook is shared with CTS dynamic import', async () => {
    await withTempDir('module-hooks-dynamic-import', async (root) => {
        const importer = path.join(root, 'entry.mjs');
        const dependency = path.join(root, 'dep.mjs');
        Deno.writeTextFileSync(importer, 'export default {};\n');
        Deno.writeTextFileSync(dependency, 'export const value = 42;\n');

        const prefix = 'cno-module-hook:dynamic-import/';
        let calls = 0;
        const controller = module.registerHooks({
            resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c?: unknown) => { url: string }) {
                calls++;
                if (specifier.startsWith(prefix)) {
                    const [nextSpecifier, parentURL] = JSON.parse(specifier.slice(prefix.length)) as [string, string];
                    specifier = nextSpecifier;
                    context.parentURL = parentURL;
                }
                return nextResolve(specifier, context);
            },
        } as never);

        try {
            const request = prefix + JSON.stringify(['./dep.mjs', pathToFileURL(importer).href]);
            const namespace = await import(request) as { value?: number };
            strictEqual(namespace.value, 42);
            strictEqual(calls, 1, 'CTS dynamic import must traverse the registered hook exactly once');
        } finally {
            controller.deregister();
        }
    });
});

Deno.test('module hooks: CTS honors an in-place nextResolve URL rewrite', () => {
    return withTempDir('module-hooks-result-rewrite', (root) => {
        const importer = path.join(root, 'entry.mjs');
        const first = path.join(root, 'first.mjs');
        const second = path.join(root, 'second.mjs');
        Deno.writeTextFileSync(importer, 'export default {};\n');
        Deno.writeTextFileSync(first, 'export const value = 1;\n');
        Deno.writeTextFileSync(second, 'export const value = 2;\n');

        const controller = module.registerHooks({
            resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c?: unknown) => { url: string }) {
                if (specifier !== 'cno-hook:rewrite-result') return nextResolve(specifier, context);
                context.parentURL = pathToFileURL(importer).href;
                const result = nextResolve('./first.mjs', context);
                result.url = pathToFileURL(second).href;
                return result;
            },
        } as never);

        try {
            const resolved = import.meta.resolve('cno-hook:rewrite-result');
            strictEqual(fileURLToPath(resolved), second);
        } finally {
            controller.deregister();
        }
    });
});

Deno.test('module hooks: load hook deregistration applies to fresh module identities', () => {
    return withTempDir('module-hooks-loadsrc', (root) => {
        Deno.writeTextFileSync(path.join(root, 'dep.js'), 'module.exports = { real: true };');
        Deno.writeTextFileSync(path.join(root, 'fresh.js'), 'module.exports = { real: true };');
        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const targets = new Set(['dep.js', 'fresh.js'].map(filename => pathToFileURL(path.join(root, filename)).href));

        const controller = module.registerHooks({
            load(url: string, ctx: unknown, next: (u: string, c?: unknown) => unknown) {
                if (targets.has(url)) {
                    return { format: 'module', source: 'module.exports = { swapped: true };', shortCircuit: true };
                }
                return next(url, ctx);
            },
        } as never);
        let swapped: { swapped?: boolean };
        try {
            swapped = req('./dep.js') as { swapped?: boolean };
        } finally {
            controller.deregister();
        }
        strictEqual(swapped.swapped, true, 'load hook source must be honored');

        delete (Module._cache as Record<string, unknown>)[req.resolve('./dep.js')];
        strictEqual(req('./dep.js'), swapped, 'loaded identities retain their evaluated source');
        const real = req('./fresh.js') as { real?: boolean };
        strictEqual(real.real, true, 'fresh identities use the source loader after deregistration');
    });
});

Deno.test('module hooks: hook machinery does not break JSON loads', () => {
    return withTempDir('module-hooks-regression', (root) => {
        Deno.writeTextFileSync(path.join(root, 'data.json'), '{"name":"pkg"}');
        const req = module.createRequire(path.join(root, 'entry.cjs'));

        strictEqual((req('./data.json') as { name: string }).name, 'pkg');
    });
});

Deno.test('module hooks: require.cache deletion preserves graph identity and removes overrides', async () => {
    return withTempDir('module-hooks-cache', async (root) => {
        Deno.writeTextFileSync(
            path.join(root, 'counter.js'),
            'globalThis.__moduleHookRuns = (globalThis.__moduleHookRuns || 0) + 1; module.exports = { runs: globalThis.__moduleHookRuns };',
        );
        const req = module.createRequire(path.join(root, 'entry.cjs'));

        const first = req('./counter.js') as { runs: number };
        strictEqual(req('./counter.js'), first);
        const resolved = req.resolve('./counter.js');

        delete (req as unknown as { cache: Record<string, unknown> }).cache[resolved];
        strictEqual(req('./counter.js'), first);
        delete (Module._cache as Record<string, unknown>)[resolved];
        strictEqual(req('./counter.js'), first);
        const namespace = await import(resolved);
        strictEqual(namespace.default, first);
        strictEqual(namespace.runs, first.runs);

        const override = { runs: 99 };
        try {
            Module._cache[resolved] = { exports: override };
            strictEqual(req('./counter.js'), override);
            strictEqual(await import(resolved), namespace);
            strictEqual(namespace.default, first);
        } finally {
            delete Module._cache[resolved];
        }
        strictEqual(req('./counter.js'), first);
        strictEqual(first.runs, 1);
        strictEqual(Reflect.get(globalThis, '__moduleHookRuns'), first.runs);
    });
});

Deno.test('module hooks: Module._cache replacement shares overrides without replacing the graph', () => {
    return withTempDir('module-hooks-cache-replace', (root) => {
        Deno.writeTextFileSync(
            path.join(root, 'counter.js'),
            'globalThis.__moduleCacheReplaceRuns = (globalThis.__moduleCacheReplaceRuns || 0) + 1; module.exports = { runs: globalThis.__moduleCacheReplaceRuns };',
        );
        const a = module.createRequire(path.join(root, 'a.cjs')) as unknown as { cache: Record<string, unknown>; resolve(id: string): string; (id: string): unknown };
        const b = module.createRequire(path.join(root, 'b.cjs')) as unknown as { cache: Record<string, unknown>; (id: string): unknown };
        const original = Module._cache;
        const replacement = Object.create(null) as Record<string, unknown>;
        let resolved: string | undefined;
        try {
            const first = a('./counter.js') as { runs: number };
            strictEqual(first.runs, 1);
            resolved = a.resolve('./counter.js');
            const retainedOverride = { runs: 55 };
            original[resolved] = { exports: retainedOverride };
            Module._cache = original;
            strictEqual(a.cache, original);
            strictEqual(a('./counter.js'), retainedOverride);
            delete original[resolved];
            strictEqual(a('./counter.js'), first);
            Module._cache = replacement;
            strictEqual(Module._cache, replacement);
            strictEqual(a.cache, replacement);
            strictEqual(b.cache, replacement);

            strictEqual(a('./counter.js'), first);
            original[resolved] = { exports: { runs: 77 } };
            strictEqual(b('./counter.js'), first, 'a saved cache object must not mutate the replacement backend');
            delete replacement[resolved];
            strictEqual(b('./counter.js'), first);

            const override = { runs: 99 };
            replacement[resolved] = { exports: override };
            strictEqual(a('./counter.js'), override);
            strictEqual(b('./counter.js'), override);
            delete replacement[resolved];
            strictEqual(a('./counter.js'), first);
            Module._cache = original;
            strictEqual(a.cache, original);
            strictEqual((b('./counter.js') as { runs: number }).runs, 77, 'restoring a saved cache object must restore its current entries');
            delete original[resolved];
            strictEqual(b('./counter.js'), first);
            strictEqual(Reflect.get(globalThis, '__moduleCacheReplaceRuns'), first.runs);
        } finally {
            Module._cache = original;
            if (resolved !== undefined) delete original[resolved];
        }
    });
});

Deno.test('module hooks: require.cache replacement is process-wide', () => {
    return withTempDir('module-hooks-require-cache-replace', (root) => {
        Deno.writeTextFileSync(
            path.join(root, 'counter.js'),
            'globalThis.__requireCacheReplaceRuns = (globalThis.__requireCacheReplaceRuns || 0) + 1; module.exports = { runs: globalThis.__requireCacheReplaceRuns };',
        );
        const a = module.createRequire(path.join(root, 'a.cjs')) as unknown as { cache: Record<string, unknown>; (id: string): unknown };
        const b = module.createRequire(path.join(root, 'b.cjs')) as unknown as { cache: Record<string, unknown>; (id: string): unknown };
        const original = Module._cache;
        const replacement = Object.create(null) as Record<string, unknown>;
        try {
            const first = a('./counter.js') as { runs: number };
            strictEqual(first.runs, 1);
            a.cache = replacement;
            strictEqual(a.cache, replacement);
            strictEqual(b.cache, replacement);
            strictEqual(Module._cache, replacement);
            strictEqual(b('./counter.js'), first);
            strictEqual(a('./counter.js'), first);
            strictEqual(Reflect.get(globalThis, '__requireCacheReplaceRuns'), first.runs);
        } finally {
            Module._cache = original;
        }
    });
});

Deno.test('module hooks: in-body extension table replacement stays shared and dispatches handlers', () => {
    return withTempDir('module-hooks-inbody-extensions-replace', (root) => {
        const filename = path.join(root, 'data.js');
        Deno.writeTextFileSync(filename, 'ignored');
        Deno.writeTextFileSync(
            path.join(root, 'probe.cjs'),
            `const M = require('module');
             const table = Object.create(null);
             require.extensions = table;
             let handlerCalls = 0;
             table['.js'] = (loaded, filename) => { handlerCalls++; loaded.exports = { filename }; };
             const loaded = require('./data.js');
             module.exports = {
                 sameRequire: require.extensions === table,
                 sameModule: M._extensions === table,
                 handlerCalls,
                 loadedFilename: loaded.filename,
             };`,
        );
        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const original = Module._extensions;
        try {
            const result = req('./probe.cjs') as {
                sameRequire: boolean;
                sameModule: boolean;
                handlerCalls: number;
                loadedFilename: string;
            };
            strictEqual(result.sameRequire, true);
            strictEqual(result.sameModule, true);
            strictEqual(result.handlerCalls, 1);
            strictEqual(result.loadedFilename, filename);
            strictEqual(req.extensions, Module._extensions, 'new createRequire views must observe the replacement');
        } finally {
            Module._extensions = original;
            delete Module._cache[filename];
        }
    });
});

Deno.test('module hooks: patched Module._resolveFilename fires for require(), not just require.resolve()', () => {
    return withTempDir('module-hooks-resolve-load', (root) => {
        Deno.writeTextFileSync(path.join(root, 'dep.js'), 'module.exports = { base: true };');
        Deno.writeTextFileSync(path.join(root, 'resolve.js'), 'module.exports = 1;');
        const req = module.createRequire(path.join(root, 'entry.cjs'));

        const orig = Module._resolveFilename;
        let calls = 0;
        let seen = '';
        try {
            Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
                calls++;
                const resolved = orig.call(this, request, parent, isMain, options);
                seen = resolved;
                return resolved;
            };
            const loaded = req('./dep.js') as { base: boolean };
            strictEqual(loaded.base, true, 'module must still load');
            strictEqual(calls, 1, 'require() must consult Module._resolveFilename');
            ok(seen.endsWith('dep.js'), `resolver must see the target, got ${seen}`);

            calls = 0;
            strictEqual(req.resolve('./resolve.js'), path.join(root, 'resolve.js'));
            strictEqual(calls, 1, 'require.resolve() must consult Module._resolveFilename');

            Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
                return request === './alias.js'
                    ? path.join(root, 'dep.js')
                    : orig.call(this, request, parent, isMain, options);
            };
            strictEqual(req.resolve('./alias.js'), path.join(root, 'dep.js'));
            strictEqual(req('./alias.js'), loaded, 'a resolver redirect must not resolve the missing original request');

            const virtual = path.join(root, 'virtual.js');
            const controller = module.registerHooks({
                load(url: string, context: unknown, next: (url: string, context: unknown) => unknown) {
                    return url === pathToFileURL(virtual).href
                        ? { source: 'module.exports = { virtual: true };', shortCircuit: true }
                        : next(url, context);
                },
            } as never);
            try {
                Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
                    return request === './virtual-alias.js' ? virtual : orig.call(this, request, parent, isMain, options);
                };
                strictEqual(req('./virtual-alias.js').virtual, true);
            } finally {
                controller.deregister();
            }
        } finally {
            Module._resolveFilename = orig;
        }
    });
});

Deno.test('module hooks: resolver captures isolate inspections and reject ambiguous identities', () => {
    return withTempDir('module-hooks-capture', (root) => {
        const filename = path.join(root, 'shared.js');
        const target = pathToFileURL(filename).href;
        Deno.writeTextFileSync(filename, 'module.exports = { url: import.meta.url };');
        const req = module.createRequire(path.join(root, 'entry.js'));
        const original = Module._resolveFilename;
        let phase = 'inspection';
        let loadConditions: string[] | undefined;
        const controller = module.registerHooks({
            resolve(specifier: string, context: { conditions: string[] }, next: (specifier: string, context: unknown) => unknown) {
                if (specifier === 'capture:probe') {
                    return next('./shared.js', { ...context, conditions: [...context.conditions, phase] });
                }
                if (specifier === 'capture:first' || specifier === 'capture:second') {
                    return { url: `${target}?${specifier.slice('capture:'.length)}`, shortCircuit: true };
                }
                return next(specifier, context);
            },
            load(url: string, context: { conditions: string[] }, next: (url: string, context: unknown) => unknown) {
                if (url === target) loadConditions = context.conditions;
                return next(url, context);
            },
        } as never);
        try {
            Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
                if (request === 'capture:entry') {
                    req.resolve('capture:probe');
                    phase = 'execution';
                    return original.call(this, 'capture:probe', parent, isMain, options);
                }
                if (request === 'capture:ambiguous') {
                    const first = original.call(this, 'capture:first', parent, isMain, options);
                    original.call(this, 'capture:second', parent, isMain, options);
                    return first;
                }
                return original.call(this, request, parent, isMain, options);
            };
            strictEqual(req('capture:entry').url, target);
            ok(loadConditions?.includes('execution'));
            ok(!loadConditions?.includes('inspection'));
            throws(() => req('capture:ambiguous'), /ambiguous filename/);
            strictEqual(req('capture:first').url, `${target}?first`);
        } finally {
            Module._resolveFilename = original;
            controller.deregister();
        }
    });
});

Deno.test('module hooks: explicit Module._compile observes prototype source transforms', () => {
    return withTempDir('module-hooks-proto-compile', (root) => {
        const filename = path.join(root, 'compiled.js');
        Deno.writeTextFileSync(path.join(root, 'dep.js'), 'export const base = true;');
        const compiled = new Module(filename);

        const proto = Module.prototype as unknown as { _compile: (code: string, f: string) => unknown };
        const orig = proto._compile;
        let calls = 0;
        let loaded: { base?: boolean; transformed?: boolean };
        try {
            proto._compile = function (code: string, filename: string) {
                calls++;
                return orig.call(this, `${code}\nmodule.exports.transformed = true;`, filename);
            };
            compiled._compile(`
                import { base } from './dep.js';
                export const staticValue = 42;
                module.exports = { base };
            `, filename);
            loaded = compiled.exports as { base?: boolean; transformed?: boolean };
        } finally {
            proto._compile = orig;
        }
        strictEqual(calls, 1);
        strictEqual(loaded.base, true);
        strictEqual(loaded.transformed, true);
    });
});

Deno.test('module hooks: ordinary mixed-source loads do not dispatch Module.prototype._compile', async () => {
    return withTempDir('module-hooks-compile-boundary', async (root) => {
        const filename = path.join(root, 'mixed.js');
        Deno.writeTextFileSync(filename, `
            import { createRequire } from 'node:module';
            const require = createRequire(import.meta.url);
            export const value = 41;
            module.exports = { filename: require('node:path').basename(__filename) };
        `);
        const req = module.createRequire(path.join(root, 'entry.cjs'));

        const proto = Module.prototype as unknown as { _compile: (code: string, f: string) => unknown };
        const orig = proto._compile;
        let calls = 0;
        try {
            proto._compile = function () {
                calls++;
                throw new Error('ordinary loading dispatched _compile');
            };
            const loaded = req('./mixed.js') as { filename: string };
            strictEqual(loaded.filename, 'mixed.js');
            const namespace = await import(filename);
            strictEqual(namespace.value, 41);
            strictEqual(namespace.default, loaded);
        } finally {
            proto._compile = orig;
        }
        strictEqual(calls, 0);
    });
});

Deno.test('module hooks: in-body require shares module tables and source hook registration', () => {
    return withTempDir('module-hooks-inbody', (root) => {
        Deno.writeTextFileSync(
            path.join(root, 'probe.cjs'),
            `const M = require('module');
             let hookCalls = 0;
             const controller = M.registerHooks({
                 load(url, context, next) {
                     const result = next(url, context);
                     if (!url.endsWith('/sibling.cjs') && !url.endsWith('/fresh.cjs')) return result;
                     hookCalls++;
                     const source = typeof result.source === 'string'
                         ? result.source : new TextDecoder().decode(result.source);
                     return { ...result, source: source + '\\nmodule.exports.fromInBodyHook = true;' };
                 },
             });
             let sibling;
             try { sibling = require('./sibling.cjs'); } finally { controller.deregister(); }
             delete require.cache[require.resolve('./sibling.cjs')];
             const restored = require('./sibling.cjs');
             const fresh = require('./fresh.cjs');
             module.exports = {
                 sameExtensions: require.extensions === M._extensions,
                 sameCache: require.cache === M._cache,
                 hookCalls,
                 siblingHooked: sibling.fromInBodyHook === true,
                 sameIdentity: restored === sibling,
                 freshUnmodified: fresh.fromInBodyHook === undefined && fresh.sibling === true,
             };`,
        );
        Deno.writeTextFileSync(path.join(root, 'sibling.cjs'), 'module.exports = { sibling: true };');
        Deno.writeTextFileSync(path.join(root, 'fresh.cjs'), 'module.exports = { sibling: true };');
        const req = module.createRequire(path.join(root, 'entry.cjs'));
        const result = req('./probe.cjs') as {
            sameExtensions: boolean;
            sameCache: boolean;
            hookCalls: number;
            siblingHooked: boolean;
            sameIdentity: boolean;
            freshUnmodified: boolean;
        };
        strictEqual(result.sameExtensions, true);
        strictEqual(result.sameCache, true);
        strictEqual(result.hookCalls, 1);
        strictEqual(result.siblingHooked, true);
        strictEqual(result.sameIdentity, true);
        strictEqual(result.freshUnmodified, true);
    });
});
