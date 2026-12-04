import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import {
    hasModuleLoadHooks,
    hasModuleResolveHooks,
    registerModuleHooks,
    runModuleLoadHooks,
    runModuleResolveHooks,
} from '../../cts/src/module-hooks.ts';
import { createConfig } from '../../cts/src/config.ts';
import { ResolverSourceLoader } from '../../cts/src/load/adapter.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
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

Deno.test('module hooks: returning an earlier nextResolve result preserves its location', async () => {
    await withTempDir('module-hook-location', root => {
        const directory = root.replaceAll('\\', '/');
        const parent = joinPaths(directory, 'entry.js');
        const first = joinPaths(directory, 'first.js');
        const second = joinPaths(directory, 'second.js');
        for (const filename of [parent, first, second]) Deno.writeTextFileSync(filename, 'export {};');
        const resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(directory, '.cache'), disableLock: true, silent: true,
        }), directory, true);
        const loader = new ResolverSourceLoader(resolver);
        const controller = registerModuleHooks({
            resolve(_specifier, context, nextResolve) {
                const firstResult = nextResolve('./first.js', context);
                nextResolve('./second.js', context);
                return { ...firstResult };
            },
        });
        try {
            const resolved = loader.resolve('probe', parent);
            strictEqual(resolved.specPath, first);
            strictEqual(resolved.localPath, first);
        } finally {
            controller.deregister();
            loader.extensions.dispose();
            resolver.close();
        }
    });
});
