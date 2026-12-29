import { strictEqual, rejects, throws } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConfig } from '../../cts/src/config.ts';
import { ErrorKind } from '../../cts/src/errors.ts';
import { decodePack, encodePack, findPackEdge, type PackEdge, type PackManifest, type PackModuleEntry } from '../../cts/src/pack/format.ts';
import { loadPack } from '../../cts/src/pack/reader.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { PackHandler } from '../../cts/src/resolve/protocols/pack.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { concatBytes } from '../_helpers/bytes.ts';
import { makePosixTempDir } from '../_helpers/temp.ts';

function source(): PackModuleEntry {
    return { payloadKind: PayloadKind.JavaScript, source: { offset: 0, length: 0 } };
}

function edge(occurrence: number, specifier: string, target: string, profile: {
    conditions: readonly string[];
    policyVersion: number;
}): PackEdge {
    return {
        occurrence,
        operation: 0,
        specifier,
        attributes: Object.freeze({}),
        conditions: profile.conditions,
        policyVersion: profile.policyVersion,
        target,
    };
}

Deno.test('pack edge lookup: sparse occurrences use exact metadata matching', () => {
    const parent = 'pack:/sparse-entry.ts';
    const first = 'pack:/first.ts';
    const second = 'pack:/second.ts';
    const profile = { conditions: ['default'], policyVersion: 7 };
    const manifest: PackManifest = {
        entry: parent,
        modules: {
            [parent]: source(),
            [first]: source(),
            [second]: source(),
        },
        edges: {
            [parent]: [
                edge(3, './first.ts', first, profile),
                edge(1000000, './same.ts', second, profile),
                edge(2000000, './same.ts', first, profile),
            ],
        },
    };
    const decoded = decodePack(encodePack(manifest, new Uint8Array())).manifest;
    const query = {
        specifier: './same.ts',
        operation: 0,
        attributes: Object.freeze({}),
        conditions: profile.conditions,
        policyVersion: profile.policyVersion,
    };
    strictEqual(findPackEdge(decoded, parent, query, 1000000)?.target, second);
    strictEqual(findPackEdge(decoded, parent, { ...query, specifier: './missing.ts' }, 1000000), null);
    strictEqual(findPackEdge(decoded, parent, { ...query, policyVersion: 8 }, 1000000), null);
    throws(() => (decoded.edges[parent] as PackEdge[]).reverse(), TypeError);
    throws(() => Object.assign(decoded.modules[parent]!.source, { offset: 1 }), TypeError);
    throws(() => Object.assign(decoded.modules, { 'pack:/late.ts': source() }), TypeError);
    throws(() => Object.assign(decoded, { blobLength: 1 }), TypeError);
    throws(() => findPackEdge(decoded, parent, query), /ambiguous typed edge/);
    strictEqual(decodePack(encodePack(decoded, new Uint8Array())).manifest.entry, parent);
});

Deno.test('pack edge lookup: unvalidated buckets retain safe fallback semantics', () => {
    const parent = 'pack:/unvalidated-entry.ts';
    const first = 'pack:/first.ts';
    const second = 'pack:/second.ts';
    const profile = { conditions: ['default'], policyVersion: 1 };
    const manifest: PackManifest = {
        entry: parent,
        modules: {
            [parent]: source(),
            [first]: source(),
            [second]: source(),
        },
        edges: {
            [parent]: [
                edge(10, './same.ts', first, profile),
                edge(2, './same.ts', second, profile),
            ],
        },
    };
    const query = {
        specifier: './same.ts',
        operation: 0,
        attributes: Object.freeze({}),
        conditions: profile.conditions,
        policyVersion: profile.policyVersion,
    };
    strictEqual(findPackEdge(manifest, parent, query, 2)?.target, second);
});

Deno.test('pack resolver: manifest edges precede import maps and external protocols', async () => {
    const root = makePosixTempDir('pack-resolver-authority');
    try {
        const cacheDir = join(root, 'cache');
        for (const directory of ['_internal', 'fs', 'sqlite']) {
            mkdirSync(join(cacheDir, 'node', directory), { recursive: true });
        }
        writeFileSync(join(root, 'outside.ts'), 'export const marker = "outside";\n');
        writeFileSync(join(cacheDir, 'node', '_internal', 'pack-probe.ts'), 'export const marker = "internal";\n');
        writeFileSync(join(cacheDir, 'node', 'fs', 'promises.ts'), 'export { marker } from "../_internal/pack-probe";\n');
        writeFileSync(join(cacheDir, 'node', 'sqlite', 'index.ts'), 'export class Database {}\n');

        const entry = 'pack:/entry.ts';
        const bare = 'pack:npm/inside@1.0.0/index.js';
        const direct = 'pack:npm/direct@1.0.0/index.js';
        const first = 'pack:/first.ts';
        const second = 'pack:/second.ts';
        const resolver = new ModuleResolver(createConfig({
            cacheDir,
            cachedOnly: true,
            silent: true,
            importMap: { inside: 'npm:escape@9.9.9/index.js' },
        }), root, true);
        const profile = resolver.profileForRequest({ operation: 0 });
        const edges = [
            edge(0, 'inside', bare, profile),
            edge(1, 'npm:direct@1.0.0/index.js', direct, profile),
            edge(2, './same.ts', first, profile),
            edge(3, './same.ts', second, profile),
            edge(4, './escape', 'node:../../outside', profile),
            edge(5, './private', 'node:_internal/pack-probe', profile),
            edge(6, './promises', 'node:fs/promises', profile),
            edge(7, './sqlite', 'node:sqlite', profile),
        ];
        const manifest: PackManifest = {
            entry,
            modules: {
                [entry]: source(),
                [bare]: source(),
                [direct]: source(),
                [first]: source(),
                [second]: source(),
            },
            edges: {
                [entry]: edges,
            },
        };
        const handler = new PackHandler(manifest, attr => resolver.profileForRequest(attr));
        resolver.registerPackHandler(handler);
        resolver.registerPackHandler(handler);
        throws(() => resolver.registerPackHandler(new PackHandler(manifest)), /already has a pack container/);

        strictEqual(resolver.resolve('inside', entry, { occurrence: 0 }).specPath, bare);
        strictEqual((await resolver.resolveAsync('inside', entry, { occurrence: 0 })).specPath, bare);
        strictEqual(resolver.resolve('npm:direct@1.0.0/index.js', entry, { occurrence: 1 }).specPath, direct);
        strictEqual((await resolver.resolveAsync('npm:direct@1.0.0/index.js', entry, { occurrence: 1 })).specPath, direct);
        strictEqual(resolver.resolve('./same.ts', entry, { occurrence: 2 }).specPath, first);
        strictEqual((await resolver.resolveAsync('./same.ts', entry, { occurrence: 3 })).specPath, second);
        throws(
            () => resolver.resolve('./same.ts', entry),
            (e: unknown) => e instanceof Error && e.message.includes('ambiguous typed edge'),
        );

        throws(
            () => resolver.resolve('not-packed', entry, { occurrence: 2 }),
            (e: unknown) => e instanceof Error && e.kind === ErrorKind.ModuleNotFound,
        );
        await rejects(
            () => resolver.resolveAsync('npm:not-packed@1.0.0/index.js', entry, { occurrence: 2 }),
            (e: unknown) => e instanceof Error && e.kind === ErrorKind.ModuleNotFound,
        );
        for (const specifier of ['./escape', './private']) {
            throws(() => resolver.resolve(specifier, entry),
                (error: unknown) => error instanceof Error && error.kind === ErrorKind.ModuleNotFound);
            await rejects(() => resolver.resolveAsync(specifier, entry),
                (error: unknown) => error instanceof Error && error.kind === ErrorKind.ModuleNotFound);
        }
        strictEqual(resolver.resolve('./promises', entry).specPath, 'node:fs/promises');
        strictEqual((await resolver.resolveAsync('./sqlite', entry)).specPath, 'node:sqlite');
        strictEqual(resolver.resolve('../_internal/pack-probe', 'node:fs/promises').localPath,
            joinPaths(cacheDir, 'node', '_internal', 'pack-probe.ts'));
        resolver.lockStore.close();
    } finally {
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('pack resolver: repeated static imports retain their edge occurrence', async () => {
    const root = makePosixTempDir('pack-resolver-occurrence');
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const application = createLoaderApplication({ cacheDir, disableLock: true, enableOxc: false, silent: true }, root, {
        execution: false,
    });
    const entry = 'pack:/occurrence-entry.ts';
    const originalResolveEdge = PackHandler.prototype.resolveEdge;
    const occurrences: number[] = [];
    PackHandler.prototype.resolveEdge = function(spec, parent, attributes) {
        if (parent === entry && spec === './same.ts') {
            if (typeof attributes?.occurrence === 'number') occurrences.push(attributes.occurrence);
        }
        return originalResolveEdge.call(this, spec, parent, attributes);
    };
    try {
        const first = 'pack:/first.ts';
        const second = 'pack:/second.ts';
        const sources = [
            `import { Shape } from './unused.ts';\ntype Alias = Shape;\nimport { value as first } from './same.ts';\nimport { value as second } from './same.ts';\nexport const result = first + ':' + second;\n`,
            `export const value = 'first';\n`,
            `export const value = 'second';\n`,
        ].map(source => new TextEncoder().encode(source));
        const ranges = new Map<string, { offset: number; length: number }>();
        let offset = 0;
        for (const [id, source] of [[entry, sources[0]!], [first, sources[1]!], [second, sources[2]!]] as const) {
            ranges.set(id, { offset, length: source.byteLength });
            offset += source.byteLength;
        }
        const blob = concatBytes(sources);
        const profile = application.resolver.profileForRequest({ operation: 0 });
        const manifest: PackManifest = {
            entry,
            modules: Object.fromEntries([entry, first, second].map(id => [id, {
                payloadKind: PayloadKind.JavaScript,
                lang: 'ts' as const,
                source: ranges.get(id)!,
            }])),
            edges: {
                [entry]: [first, second].map((target, occurrence) => ({
                    occurrence: occurrence + 1,
                    operation: 0,
                    specifier: './same.ts',
                    attributes: Object.freeze({}),
                    conditions: profile.conditions,
                    policyVersion: profile.policyVersion,
                    target,
                })),
            },
        };
        const packPath = join(root, 'fixture.jspack');
        writeFileSync(packPath, encodePack(manifest, blob));
        loadPack(packPath, application.resolver);

        const namespace = await application.runtime.evaluateEntry(entry, join(root, '<entry>'));
        strictEqual(namespace.result, 'first:second');
        strictEqual(occurrences.sort().join(','), '1,2');
    } finally {
        PackHandler.prototype.resolveEdge = originalResolveEdge;
        application.cleanup();
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('pack resolver: erased TS imports keep later pack-edge occurrences', async () => {
    const root = makePosixTempDir('pack-resolver-erased-import');
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const application = createLoaderApplication({ cacheDir, disableLock: true, enableOxc: false, silent: true }, root, {
        execution: false,
    });
    try {
        const entry = 'pack:/erased-import-entry.ts';
        const types = 'pack:/types.ts';
        const live = 'pack:/live.ts';
        const sourceBytes = [
            `import { Shape } from './types.ts';\nimport { value } from './live.ts';\ntype Alias = Shape;\nexport { value };\n`,
            'export interface Shape {}\n',
            `export const value = 'loaded';\n`,
        ].map(source => new TextEncoder().encode(source));
        const modules: Record<string, PackModuleEntry> = {};
        let offset = 0;
        sourceBytes.forEach((bytes, index) => {
            const id = [entry, types, live][index]!;
            modules[id] = {
                payloadKind: PayloadKind.JavaScript,
                source: { offset, length: bytes.byteLength },
                lang: 'ts',
            };
            offset += bytes.byteLength;
        });
        const blob = concatBytes(sourceBytes);
        const profile = application.resolver.profileForRequest({ operation: 0 });
        const manifest: PackManifest = {
            entry,
            modules,
            edges: {
                [entry]: [
                    edge(0, './types.ts', types, profile),
                    edge(1, './live.ts', live, profile),
                ],
            },
        };
        const packPath = join(root, 'erased-import.jspack');
        writeFileSync(packPath, encodePack(manifest, blob));
        loadPack(packPath, application.resolver);

        const namespace = await application.runtime.evaluateEntry(entry, join(root, '<entry>'));
        strictEqual(namespace.value, 'loaded');
    } finally {
        application.cleanup();
        Deno.removeSync(root, { recursive: true });
    }
});
