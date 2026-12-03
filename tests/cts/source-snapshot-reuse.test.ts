import { strictEqual } from 'node:assert';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../../cts/src/load/providers.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { V4Runtime } from '../../cts/src/runtime/v4.ts';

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
