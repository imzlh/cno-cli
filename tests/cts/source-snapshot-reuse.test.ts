import { strictEqual } from 'node:assert';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../../cts/src/load/providers.ts';
import { ImportScanner } from '../../cts/src/import-scanner.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { V4Runtime } from '../../cts/src/runtime/v4.ts';
import { Transformer } from '../../cts/src/source/transform.ts';

Deno.test('cts unified compiler consumes one provider snapshot per module identity', async () => {
    const location: SourceLocation = {
        specPath: 'snapshot:entry', localPath: '/virtual/missing-snapshot.ts',
        payloadKind: PayloadKind.JavaScript, lang: 'ts',
    };
    let reads = 0;
    const load = () => {
        reads++;
        return {
            source: 'export const answer: number = 42; module.exports = { answer };',
            descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: 'snapshot-v1', lang: 'ts' },
            cacheMode: SourceCacheMode.Runtime,
        };
    };
    const loader: SourceLoader = {
        resolve: () => location,
        resolveAsync: async () => location,
        loadSync: load,
        load: async () => load(),
        transform: input => input,
    };
    const runtime = new V4Runtime({ loader });
    try {
        const namespace = await runtime.evaluate(location);
        strictEqual(namespace.answer, 42);
        strictEqual((runtime.requireLocation(location) as { answer: number }).answer, 42);
        strictEqual(await runtime.evaluate(location), namespace);
        strictEqual(reads, 1);
    } finally {
        runtime.dispose();
    }
});

Deno.test({ name: 'cts unified compiler links deep static graphs without recursive staging', timeout: 60000 }, async () => {
    const depth = 4000;
    const resolve = (specifier: string): SourceLocation => ({
        specPath: specifier, payloadKind: PayloadKind.JavaScript, lang: 'js',
    });
    const load = (location: SourceLocation) => {
        const index = Number(location.specPath.slice('deep:'.length));
        return {
            source: index + 1 < depth
                ? `import { value as childValue } from 'deep:${index + 1}'; export const value = childValue + 1;`
                : 'export const value = 1;',
            descriptor: { payloadKind: PayloadKind.JavaScript, sourceDigest: location.specPath, lang: 'js' },
            cacheMode: SourceCacheMode.Runtime,
        };
    };
    const loader: SourceLoader = {
        resolve, resolveAsync: async specifier => resolve(specifier),
        loadSync: load, load: async location => load(location), transform: input => input,
    };
    const runtime = new V4Runtime({
        loader, importScanner: new ImportScanner(null), transformer: new Transformer(),
    });
    try {
        await runtime.compiler.loadAsync(resolve('deep:0'));
        strictEqual(runtime.graph.records().length, depth);
    } finally {
        runtime.dispose();
    }
});
