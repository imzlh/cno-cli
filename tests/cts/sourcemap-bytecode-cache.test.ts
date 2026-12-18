import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { ArtifactCache } from '../../cts/src/source/artifact.ts';
import { Transformer } from '../../cts/src/source/transform.ts';
import { withTempDir } from '../_helpers/temp.ts';

const engine = import.meta.use('engine');
const sourceMap = import.meta.use('sourcemap');

Deno.test('cts artifacts restore each source-map representation under its canonical identity', async () => {
    await withTempDir('artifact-source-maps', root => {
        const cache = new ArtifactCache(root);
        const map = { version: 3, sources: ['original.ts'], names: [], mappings: 'AAAA' };
        const encoded = JSON.stringify(map);
        const representations = [map, encoded, engine.encodeString(encoded)];
        for (const [index, input] of representations.entries()) {
            const identity = `artifact-map:entry-${index}`;
            const key = String(index + 1).repeat(64);
            const cold = new Transformer();
            try {
                cold.transform('export const answer = 42;', `${root}/readable.js`, 'js', identity, input);
                ok(sourceMap.has(identity));
                const captured = cold.takeSourceMap(identity);
                ok(captured !== undefined);
                strictEqual(cold.takeSourceMap(identity), undefined);
                cache.store(key, {
                    bytecode: new Uint8Array([1, 2, 3]), requests: [], openExports: true,
                    completionBinding: '__ctsModuleExportsComplete0', sourceMap: captured,
                });
                sourceMap.remove(identity);

                const artifact = cache.load(key);
                ok(artifact?.sourceMap !== undefined);
                deepStrictEqual(artifact.bytecode, new Uint8Array([1, 2, 3]));
                strictEqual(artifact.openExports, true);
                strictEqual(artifact.completionBinding, '__ctsModuleExportsComplete0');
                deepStrictEqual(artifact.sourceMap, input);
                const warm = new Transformer();
                warm.restoreSourceMap(identity, artifact.sourceMap);
                ok(sourceMap.has(identity));
                deepStrictEqual(warm.takeSourceMap(identity), input);
                strictEqual(sourceMap.has(`${root}/readable.js`), false);
            } finally {
                sourceMap.remove(identity);
                cache.invalidate(key);
            }
        }
    });
});
