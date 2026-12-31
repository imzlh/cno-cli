import { strictEqual, throws } from 'node:assert';
import { ModuleOperation } from '../../cts/src/types.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import {
    blobSourceFromBytes,
    completePackManifest,
    decodePack,
    encodePack,
    encodePackHeaderAndManifest,
    readBlob,
    readSourceBlob,
    type PackBlobRange,
    type PackBlobSource,
    type PackContainer,
    type PackManifest,
} from '../../cts/src/pack/format.ts';
import { concatBytes } from '../_helpers/bytes.ts';

const crypto = import.meta.use('crypto');
const encoder = new TextEncoder();
const HEADER_LEN = 42;
const MAGIC = [0x4a, 0x53, 0x50, 0x4b];

const sha256hex = (bytes: Uint8Array): string => crypto.hexEncode(crypto.sha256(bytes));

function fixture() {
    const chunks = [
        encoder.encode('export const who = "SAFE";\n'),
        encoder.encode('export const helper = 1;\n'),
        encoder.encode('{"marker":"ASSET_OK"}'),
        encoder.encode('<<BYTECODE-A-SAFE-BODY>>'),
        encoder.encode('<<BYTECODE-B>>'),
    ];
    const ranges: PackBlobRange[] = [];
    let length = 0;
    for (const chunk of chunks) {
        ranges.push({ offset: length, length: chunk.byteLength });
        length += chunk.byteLength;
    }
    const blob = concatBytes(chunks);

    const sourceA = ranges[0]!;
    const sourceB = ranges[1]!;
    const asset = ranges[2]!;
    const artifactA = ranges[3]!;
    const artifactB = ranges[4]!;
    const manifest: PackManifest = {
        entry: 'pack:/a.ts',
        modules: {
            'pack:/a.ts': {
                payloadKind: PayloadKind.JavaScript,
                lang: 'ts',
                source: sourceA,
                artifact: { ...artifactA, fingerprint: 'tamper-test-abi' },
            },
            'pack:/b.ts': {
                payloadKind: PayloadKind.JavaScript,
                lang: 'ts',
                source: sourceB,
                artifact: { ...artifactB, fingerprint: 'tamper-test-abi' },
            },
            'pack:/data.json': { payloadKind: PayloadKind.Json, source: asset },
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
    };
    return { bytes: encodePack(manifest, blob), manifest, blob };
}

function loadAll(bytes: Uint8Array): PackContainer {
    const container = decodePack(bytes);
    for (const [id, entry] of Object.entries(container.manifest.modules)) {
        readSourceBlob(container, entry, id);
        if (entry.artifact) readBlob(container, entry, id);
    }
    return container;
}

function parseRaw(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const manifestLength = view.getUint32(6, true);
    const manifestBytes = bytes.subarray(HEADER_LEN, HEADER_LEN + manifestLength);
    return {
        version: view.getUint16(4, true),
        manifestLength,
        headerDigest: bytes.subarray(10, 42),
        manifestBytes,
        manifest: JSON.parse(new TextDecoder().decode(manifestBytes)) as PackManifest,
        blob: bytes.subarray(HEADER_LEN + manifestLength),
    };
}

function rawWrite(
    manifest: unknown,
    blob: Uint8Array,
    options: { version?: number; staleDigest?: Uint8Array } = {},
): Uint8Array {
    return rawWriteJson(JSON.stringify(manifest), blob, options);
}

function rawWriteJson(
    manifestText: string,
    blob: Uint8Array,
    options: { version?: number; staleDigest?: Uint8Array } = {},
): Uint8Array {
    const manifestBytes = encoder.encode(manifestText);
    const bytes = new Uint8Array(HEADER_LEN + manifestBytes.byteLength + blob.byteLength);
    const view = new DataView(bytes.buffer);
    bytes.set(MAGIC, 0);
    view.setUint16(4, options.version ?? 5, true);
    view.setUint32(6, manifestBytes.byteLength, true);
    bytes.set(options.staleDigest ?? new Uint8Array(crypto.sha256(manifestBytes)), 10);
    bytes.set(manifestBytes, HEADER_LEN);
    bytes.set(blob, HEADER_LEN + manifestBytes.byteLength);
    return bytes;
}

Deno.test('pack v5 integrity: writer emits digests for source and artifacts', () => {
    const fx = fixture();
    const raw = parseRaw(fx.bytes);
    strictEqual(raw.version, 5);
    strictEqual(crypto.hexEncode(raw.headerDigest), sha256hex(raw.manifestBytes));
    strictEqual(raw.manifest.blobLength, fx.blob.byteLength);
    const entry = raw.manifest.modules['pack:/a.ts']!;
    strictEqual(entry.source.digest, sha256hex(
        fx.blob.subarray(entry.source.offset, entry.source.offset + entry.source.length)));
    strictEqual(entry.artifact!.digest, sha256hex(
        fx.blob.subarray(entry.artifact!.offset, entry.artifact!.offset + entry.artifact!.length)));
    strictEqual(Object.keys(loadAll(fx.bytes).manifest.modules).length, 3);
});

Deno.test('pack v5 integrity: header preparation hashes each blob range once', () => {
    const fx = fixture();
    const reads: string[] = [];
    const source: PackBlobSource = {
        byteLength: fx.blob.byteLength,
        range(offset, length) {
            reads.push(`${offset}+${length}`);
            return fx.blob.subarray(offset, offset + length);
        },
    };
    const expectedReads = Object.values(fx.manifest.modules).reduce(
        (total, module) => total + 1 + (module.artifact ? 1 : 0), 0,
    );
    const prepared = encodePackHeaderAndManifest(fx.manifest, source);
    strictEqual(reads.length, expectedReads);
    strictEqual(prepared.manifest.blobLength, fx.blob.byteLength);
    strictEqual(decodePack(concatBytes([prepared.header, fx.blob])).manifest.modules['pack:/a.ts']!.artifact!.digest,
        prepared.manifest.modules['pack:/a.ts']!.artifact!.digest);
});

Deno.test('pack v5 integrity: source, artifact, and manifest tampering fail', () => {
    const fx = fixture();
    const raw = parseRaw(fx.bytes);
    const entry = raw.manifest.modules['pack:/a.ts']!;
    for (const kind of ['artifact', 'source'] as const) {
        const edited = Uint8Array.from(fx.bytes);
        const offset = HEADER_LEN + raw.manifestLength + entry[kind]!.offset;
        edited[offset] = edited[offset]! ^ 1;
        throws(() => loadAll(edited), new RegExp(`${kind} digest mismatch`));
    }

    const changedManifest = { ...raw.manifest, entry: 'pack:/b.ts' };
    throws(() => loadAll(rawWrite(changedManifest, raw.blob, { staleDigest: raw.headerDigest })),
        /manifest digest mismatch/);
});

Deno.test('pack v5 integrity: truncation and trailing bytes are rejected', () => {
    const bytes = fixture().bytes;
    throws(() => loadAll(bytes.subarray(0, bytes.byteLength - 1)), /blob length mismatch/);
    const extended = new Uint8Array(bytes.byteLength + 1);
    extended.set(bytes);
    throws(() => loadAll(extended), /blob length mismatch/);
    throws(() => loadAll(bytes.subarray(0, 8)), /too short/);
});

Deno.test('pack v5 integrity: old versions and missing integrity fields fail closed', () => {
    const fx = fixture();
    const raw = parseRaw(fx.bytes);
    throws(() => loadAll(rawWrite(raw.manifest, raw.blob, { version: 4 })), /Unsupported \.jspack version: 4/);

    const missingArtifactDigest = structuredClone(raw.manifest) as any;
    delete missingArtifactDigest.modules['pack:/a.ts'].artifact.digest;
    throws(() => loadAll(rawWrite(missingArtifactDigest, raw.blob)), /missing its digest/);

    const missingSourceDigest = structuredClone(raw.manifest) as any;
    delete missingSourceDigest.modules['pack:/a.ts'].source.digest;
    throws(() => loadAll(rawWrite(missingSourceDigest, raw.blob)), /missing its source digest/);

    const missingBlobLength = structuredClone(raw.manifest) as any;
    delete missingBlobLength.blobLength;
    throws(() => loadAll(rawWrite(missingBlobLength, raw.blob)), /missing or invalid blob length/);
});

Deno.test('pack v5 integrity: writer verifies supplied digests', () => {
    const fx = fixture();
    const lying = structuredClone(fx.manifest) as any;
    lying.modules['pack:/a.ts'].source.digest = sha256hex(encoder.encode('not the source'));
    throws(() => encodePack(lying, fx.blob), /does not match its blob bytes/);

    const completed = completePackManifest(fx.manifest, blobSourceFromBytes(fx.blob));
    strictEqual(JSON.stringify(completePackManifest(completed, blobSourceFromBytes(fx.blob))),
        JSON.stringify(completed));
});

Deno.test('pack v5 integrity: duplicate manifest keys are rejected', () => {
    const { manifest, blob } = parseRaw(fixture().bytes);
    const json = JSON.stringify(manifest);
    const duplicate = json.replace('"pack:/b.ts":{', '"pack:/b.ts":{},"pack:/b.ts":{');
    throws(() => decodePack(rawWriteJson(duplicate, blob)), /repeats the key "pack:\/b\.ts"/);
    const escaped = json.replace('"attributes":{}', String.raw`"attributes":{"type":"\"}\\", "\u0074ype" : "text"}`);
    throws(() => decodePack(rawWriteJson(escaped, blob)), /repeats the key "type"/);
});

Deno.test('pack v5 integrity: recomputed digests do not establish authenticity', () => {
    const fx = fixture();
    const raw = parseRaw(fx.bytes);
    const manifest = structuredClone(raw.manifest);
    const entry = manifest.modules['pack:/a.ts']!;
    const artifact = entry.artifact!;
    const forgedArtifact = encoder.encode('X'.repeat(artifact.length));
    const forgedBlob = Uint8Array.from(raw.blob);
    forgedBlob.set(forgedArtifact, artifact.offset);
    artifact.digest = sha256hex(forgedArtifact);

    const forged = loadAll(rawWrite(manifest, forgedBlob));
    strictEqual(new TextDecoder().decode(readBlob(forged, entry)), new TextDecoder().decode(forgedArtifact));
    strictEqual(new TextDecoder().decode(readSourceBlob(forged, entry)), 'export const who = "SAFE";\n');
});
