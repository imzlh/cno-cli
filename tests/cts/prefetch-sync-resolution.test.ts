import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../../cts/src/load/providers.ts';
import { ImportScanner } from '../../cts/src/import-scanner.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { V4Runtime } from '../../cts/src/runtime/v4.ts';
import { Transformer } from '../../cts/src/source/transform.ts';
import { ModuleOperation } from '../../cts/src/types.ts';

Deno.test('cts prefetch retains static occurrences and submits every resolution before reporting failure', async () => {
    const entry: SourceLocation = {
        specPath: 'prefetch-sync:entry', localPath: '/virtual/prefetch-entry.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    const source = `
        import { Shape } from './third.js';
        type Alias = Shape;
        export const required = () => require('./same.js');
        import { value as first } from './same.js';
        export const dynamic = () => import('./same.js');
        import { value as second } from './same.js';
        export const later = () => require('./later.js');
        import { value as third } from './third.js';
        import { value as fourth } from './third.js' with { type: 'text' };
        export const ready = first + second + third + fourth;
    `;
    for (const mode of ['success', 'throw', 'reject'] as const) {
        const failure = new Error('first static resolution failure');
        const laterFailure = new Error('later static resolution failure');
        const resolved: Array<[string, number | undefined]> = [];
        const completed: number[] = [];
        const loaded: string[] = [];
        const loader: SourceLoader = {
            resolve() { throw new Error('sync resolve is not used during prefetch'); },
            resolveAsync(specifier, _parent, options) {
                const occurrence = options?.occurrence;
                resolved.push([specifier, occurrence]);
                strictEqual(options?.operation, ModuleOperation.StaticImport);
                if (occurrence === 2 && mode === 'throw') throw failure;
                if (occurrence === 2 && mode === 'reject') {
                    return Promise.resolve().then(() => { completed.push(2); throw failure; });
                }
                if (occurrence === 4 && mode !== 'success') {
                    completed.push(4);
                    return Promise.reject(laterFailure);
                }
                return Promise.resolve({
                    specPath: `prefetch-sync:child-${occurrence ?? 0}`,
                    payloadKind: PayloadKind.JavaScript, lang: 'js',
                });
            },
            loadSync() { throw new Error('prefetched modules must reuse their snapshots'); },
            async load(location) {
                loaded.push(location.specPath);
                return {
                    source: location.specPath === entry.specPath ? source
                        : `export const value = ${location.specPath.slice(-1)};`,
                    descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: location.specPath, lang: location.lang },
                    cacheMode: SourceCacheMode.Runtime,
                };
            },
            transform: input => input,
        };
        const runtime = new V4Runtime({ loader, importScanner: new ImportScanner(null), transformer: new Transformer() });
        try {
            if (mode === 'success') {
                const namespace = await runtime.evaluate(entry);
                strictEqual(namespace.ready, 13);
                deepStrictEqual(loaded, [entry.specPath, 'prefetch-sync:child-2', 'prefetch-sync:child-4',
                    'prefetch-sync:child-0', 'prefetch-sync:child-7']);
                deepStrictEqual(runtime.graph.get(entry.specPath)?.edges.map(edge => [edge.request.ordinal, edge.deferred, edge.target?.specPath]), [
                    [0, true, undefined], [1, undefined, 'prefetch-sync:child-2'],
                    [2, true, undefined], [3, undefined, 'prefetch-sync:child-4'],
                    [4, true, undefined], [5, undefined, 'prefetch-sync:child-0'],
                    [6, undefined, 'prefetch-sync:child-7'],
                ]);
            } else {
                await rejects(runtime.evaluate(entry), error => error === failure);
                deepStrictEqual(loaded, [entry.specPath]);
                if (mode === 'reject') deepStrictEqual(completed, [4, 2]);
            }
            deepStrictEqual(resolved, [['./same.js', 2], ['./same.js', 4], ['./third.js', undefined], ['./third.js', 7]]);
        } finally {
            runtime.dispose();
        }
    }
});
