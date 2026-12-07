import { strictEqual, throws } from 'node:assert';
import { ModuleOperation } from '../../cts/src/types.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import {
    blobSourceFromBytes,
    completePackManifest,
    decodePack,
    encodePack,
    type PackBlobRange,
    type PackManifest,
    type PackModuleEntry,
} from '../../cts/src/pack/format.ts';

const crypto = import.meta.use('crypto');
const encoder = new TextEncoder();
const HEADER_LEN = 42;
const MAGIC = [0x4a, 0x53, 0x50, 0x4b];

function rawPack(manifest: unknown, blob: Uint8Array): Uint8Array {
    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    const bytes = new Uint8Array(HEADER_LEN + manifestBytes.byteLength + blob.byteLength);
    const view = new DataView(bytes.buffer);
    bytes.set(MAGIC, 0);
    view.setUint16(4, 5, true);
    view.setUint32(6, manifestBytes.byteLength, true);
    bytes.set(new Uint8Array(crypto.sha256(manifestBytes)), 10);
    bytes.set(manifestBytes, HEADER_LEN);
    bytes.set(blob, HEADER_LEN + manifestBytes.byteLength);
    return bytes;
}

function sourceModule(source: PackBlobRange, artifact: PackBlobRange): PackModuleEntry {
    return {
        payloadKind: PayloadKind.JavaScript,
        lang: 'ts',
        source,
        artifact: { ...artifact, fingerprint: 'layout-test-abi' },
    };
}

function twoModulePack(): { manifest: PackManifest; blob: Uint8Array } {
    const blob = new Uint8Array(40);
    return {
        blob,
        manifest: {
            entry: 'pack:/a.ts',
            modules: {
                'pack:/a.ts': sourceModule({ offset: 0, length: 10 }, { offset: 20, length: 10 }),
                'pack:/b.ts': sourceModule({ offset: 10, length: 10 }, { offset: 30, length: 10 }),
            },
            edges: {
                'pack:/a.ts': [{
                    occurrence: 0,
                    operation: ModuleOperation.StaticImport,
                    specifier: './b.ts',
                    attributes: {},
                    conditions: ['default', 'import', 'module-sync', 'node', 'node-addons'],
                    policyVersion: 1,
                    target: 'pack:/b.ts',
                }],
            },
        },
    };
}

Deno.test('pack v5 layout: typed graph and disjoint payloads round-trip', () => {
    const { manifest, blob } = twoModulePack();
    const decoded = decodePack(encodePack(manifest, blob));
    strictEqual(decoded.manifest.entry, 'pack:/a.ts');
    strictEqual(decoded.manifest.blobLength, 40);
    strictEqual(decoded.manifest.modules['pack:/b.ts']!.artifact!.offset, 30);
    strictEqual(decoded.manifest.edges['pack:/a.ts']![0]!.target, 'pack:/b.ts');
    strictEqual(decoded.manifest.edges['pack:/a.ts']![0]!.operation, ModuleOperation.StaticImport);

    const targetEdge = manifest.edges[manifest.entry]![0]!;
    for (const target of ['node:fs', 'node:fs/promises', 'node:sqlite', 'node:test', 'node:ffi']) {
        targetEdge.target = target;
        strictEqual(decodePack(encodePack(manifest, blob)).manifest.edges[manifest.entry]![0]!.target, target);
    }
    for (const target of ['node:../../outside', 'node:_internal/pack-probe', 'node:not-a-builtin']) {
        targetEdge.target = target;
        throws(() => encodePack(manifest, blob), /edge target is not packed/);
        throws(() => decodePack(rawPack(
            completePackManifest(manifest, blobSourceFromBytes(blob)), blob,
        )), /edge target is not packed/);
    }
});

Deno.test('pack v5 layout: artifact aliasing and overlapping ranges are rejected', () => {
    for (const [moduleId, offset, expected] of [
        ['pack:/a.ts', 30, /same compiler artifact range/],
        ['pack:/a.ts', 10, /points its compiler artifact at embedded source bytes/],
        ['pack:/b.ts', 25, /overlaps/],
    ] as const) {
        const { manifest, blob } = twoModulePack();
        manifest.modules[moduleId]!.artifact!.offset = offset;
        throws(() => decodePack(rawPack(
            completePackManifest(manifest, blobSourceFromBytes(blob)), blob,
        )), expected);
    }
});

Deno.test('pack v5 layout: every module needs a valid source range', () => {
    const { manifest, blob } = twoModulePack();
    const missing = completePackManifest(manifest, blobSourceFromBytes(blob)) as unknown as {
        modules: Record<string, Record<string, unknown>>;
    };
    delete missing.modules['pack:/b.ts']!.source;
    throws(() => decodePack(rawPack(missing, blob)), /source range is out of bounds/);
    throws(() => encodePack(missing as PackManifest, blob), /source range is out of bounds/);
});

Deno.test('pack v5 layout: shared sources and empty sources remain valid', () => {
    const shared = twoModulePack();
    shared.manifest.modules['pack:/b.ts']!.source = { offset: 0, length: 10 };
    shared.manifest.modules['pack:/empty.ts'] = {
        payloadKind: PayloadKind.JavaScript,
        source: { offset: 20, length: 0 },
    };
    shared.manifest.edges = {};

    const decoded = decodePack(encodePack(shared.manifest, shared.blob));
    strictEqual(decoded.manifest.modules['pack:/a.ts']!.source.offset,
        decoded.manifest.modules['pack:/b.ts']!.source.offset);
    strictEqual(decoded.manifest.modules['pack:/empty.ts']!.source.length, 0);
});
