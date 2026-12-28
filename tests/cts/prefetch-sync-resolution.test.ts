import { deepStrictEqual, rejects } from 'node:assert';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../../cts/src/load/providers.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { V4Runtime } from '../../cts/src/runtime/v4.ts';

Deno.test('cts prefetch preserves synchronous resolver throws and visits remaining static requests', async () => {
    const entry: SourceLocation = {
        specPath: 'prefetch-sync:entry', localPath: '/virtual/prefetch-entry.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const child: SourceLocation = {
        specPath: 'prefetch-sync:child', localPath: '/virtual/prefetch-child.js',
        payloadKind: PayloadKind.JavaScript, lang: 'js',
    };
    const failure = new Error('synchronous static resolution failure');
    const resolved: string[] = [];
    const source = `import './first.js'; import './second.js'; export const ready = true;`;
    const loader: SourceLoader = {
        resolve() { throw new Error('sync resolve is not used during prefetch'); },
        resolveAsync(specifier) {
            resolved.push(specifier);
            if (specifier === './first.js') throw failure;
            return Promise.resolve(child);
        },
        loadSync() {
            return {
                source,
                descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'prefetch-sync-throw', lang: 'js' },
                cacheMode: SourceCacheMode.Runtime,
            };
        },
        async load(location) {
            return {
                source: location.specPath === entry.specPath ? source : 'export const child = true;',
                descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'prefetch-sync-throw', lang: 'js' },
                cacheMode: SourceCacheMode.Runtime,
            };
        },
        transform: input => input,
    };
    const runtime = new V4Runtime({ loader });
    try {
        await rejects(runtime.evaluate(entry), error => error === failure);
        deepStrictEqual(resolved, ['./first.js', './second.js']);
    } finally {
        runtime.dispose();
    }
});
