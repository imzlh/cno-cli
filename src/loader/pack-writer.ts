import type { FileKind, RuntimeConfig } from '../../cts/src/types';
import type { ModuleResolver } from '../../cts/src/resolve/index';
import type { OxcTranspiler } from '../../cts/src/oxc';
import { PayloadKind } from '../../cts/src/model/module';
import { DepScanner } from './dependencies';
import { guessFileKind } from '../../cts/src/resolve/protocols/base';
import { isBunSpecifier } from '../../cts/src/resolve/bun-specifier';
import { relativePath, dirname, basename, extname, canonicalizePath, ensureDir, PrecacheProgress, log, schemeId } from '../../cts/src/utils';
import { err, ErrorKind } from '../../cts/src/errors';
import { encodePackHeader, completePackManifest, type PackBlobSource, type PackManifest, type PackModuleEntry } from '../../cts/src/pack/format';
import { writeAll, writeAtomicallyStreamed } from '../../cts/src/pack/integrity';
import { stripSourceMappingURL } from './pack-sourcemap';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

interface BlobChunk {
    bytes: Uint8Array;
    offset: number;
}

interface BlobRange { offset: number; length: number }
interface SourceSnapshot {
    bytes: Uint8Array;
    range?: BlobRange;
}

interface FileSnapshot {
    raw: SourceSnapshot;
    source?: SourceSnapshot;
    /** Digest of the ON-DISK bytes, for the pack-time change check. */
    onDiskDigest: string;
}

function payloadKind(fileKind: FileKind): PayloadKind {
    if (fileKind === 'source') return PayloadKind.JavaScript;
    if (fileKind === 'json') return PayloadKind.Json;
    if (fileKind === 'wasm') return PayloadKind.Wasm;
    if (fileKind === 'text') return PayloadKind.Text;
    return PayloadKind.Bytes;
}

class BlobBuilder implements PackBlobSource {
    private readonly chunks: BlobChunk[] = [];
    /** offset -> chunk bytes, for serving digest reads without materializing the
     *  whole blob. Zero-length chunks are excluded: they address no bytes, so
     *  several can share an offset and none needs a lookup. */
    private readonly byOffset = new Map<number, Uint8Array>();
    private cursor = 0;

    push(bytes: Uint8Array): { offset: number; length: number } {
        const offset = this.cursor;
        const next = offset + bytes.byteLength;
        if (!Number.isSafeInteger(next)) throw new Error('pack blob is too large');
        this.chunks.push({ bytes, offset });
        if (bytes.byteLength > 0) this.byOffset.set(offset, bytes);
        this.cursor = next;
        return { offset, length: bytes.byteLength };
    }

    get byteLength(): number { return this.cursor; }

    /** Exact bytes of one appended chunk; a partial or straddling range means the
     *  manifest desynced from the builder, so refuse rather than hash the wrong bytes. */
    range(offset: number, length: number): Uint8Array {
        if (length === 0) return new Uint8Array(0);
        const chunk = this.byOffset.get(offset);
        if (chunk === undefined || chunk.byteLength !== length) {
            throw new Error(
                `pack blob range ${offset}+${length} does not match an appended chunk ` +
                `(manifest and blob builder disagree)`);
        }
        return chunk;
    }

    writeTo(fd: number): void {
        let offset = 0;
        for (const chunk of this.chunks) {
            if (chunk.offset !== offset) throw new Error('pack blob chunks are not contiguous');
            writeAll(fd, chunk.bytes);
            offset += chunk.bytes.byteLength;
        }
        if (offset !== this.cursor) throw new Error('pack blob size changed while writing');
    }
}

function contentDigest(bytes: Uint8Array): string {
    return crypto.hexEncode(crypto.sha256(bytes));
}

function externalLocalId(m: ScanModule): string {
    const hash = crypto.hexEncode(crypto.sha256(engine.encodeString(m.specPath)));
    const name = encodeURIComponent(basename(m.localPath) || 'module');
    return `pack:local/${hash}/${name}${localSpecifierSuffix(m)}`;
}

function localSpecifierSuffix(m: ScanModule): string {
    if (!m.specPath.startsWith(m.localPath)) return '';
    const suffix = m.specPath.slice(m.localPath.length);
    return suffix.startsWith('?') || suffix.startsWith('#') ? suffix : '';
}

interface ScanModule {
    specPath: string;
    baseSpecPath?: string;
    localPath: string;
    fileKind?: FileKind;
}

interface ClassifiedModule {
    m: ScanModule;
    id: string;
}

function rejectUnknownPackRequests(
    requests: readonly { parentSpecPath: string; requests: readonly unknown[] }[],
    resolutions: readonly unknown[],
): void {
    for (const group of requests) {
        for (const request of group.requests) {
            if (!request || typeof request !== 'object') continue;
            const value = request as { specifier?: unknown; runtimeUnknown?: unknown };
            if (value.runtimeUnknown === true || value.specifier === null) {
                throw err(ErrorKind.InvalidSpecifier,
                    `pack: cannot include non-literal runtime module request from "${group.parentSpecPath}"`);
            }
        }
    }
    for (const resolution of resolutions) {
        if (!resolution || typeof resolution !== 'object') continue;
        const value = resolution as { specifier?: unknown; runtimeUnknown?: unknown; parentSpecPath?: unknown };
        if (value.runtimeUnknown === true || value.specifier === null) {
            throw err(ErrorKind.InvalidSpecifier,
                `pack: cannot serialize a non-literal runtime module request from "${String(value.parentSpecPath ?? '<unknown>')}"`);
        }
    }
}

export interface WritePackOptions {
    /** Language override for an extensionless entry. */
    entryLang?: string;
}

export interface PackBuildContext {
    readonly config: RuntimeConfig;
    readonly resolver: ModuleResolver;
    getOxc?(): OxcTranspiler | null;
}

/** Stable pack id: pack:/rel, pack:<scheme>/…, or pack:local/<hash>/base. */
function classifyModules(modules: ScanModule[], workspaceRoots: string[]): ClassifiedModule[] {
    const syntheticToReal = new Map<string, string>();
    const out: ClassifiedModule[] = [];

    for (const m of modules) {
        let id: string | null = null;
        if (m.baseSpecPath !== undefined) {
            // Attribute views share localPath with their base module. They must
            // not inherit the workspace-relative id, or a source and its
            // text/json/bytes view would alias one manifest entry.
            const kind = m.fileKind ?? guessFileKind(m.localPath);
            const viewKey = `${m.baseSpecPath}\0${m.specPath}\0${kind}`;
            const hash = crypto.hexEncode(crypto.sha256(engine.encodeString(viewKey)));
            const name = encodeURIComponent(basename(m.localPath) || 'module');
            id = `pack:view/${kind}/${hash}/${name}`;
        } else {
            for (const root of workspaceRoots) {
                const rel = relativePath(root, m.localPath);
                if (rel !== null) {
                    id = `pack:/${rel}${localSpecifierSuffix(m)}`;
                    break;
                }
            }
        }
        if (id === null) {
            const scheme = schemeId(m.specPath);
            id = scheme && scheme !== 'file'
                ? `pack:${scheme}/${m.specPath.slice(scheme.length + 1)}`
                : externalLocalId(m);
        }
        // Must be canonical: ModuleResolver canonicalizes specifiers before the
        // manifest lookup, so a non-canonical id yields unreachable modules.
        id = canonicalizePath(id);

        const existing = syntheticToReal.get(id);
        if (existing !== undefined && existing !== m.specPath) {
            throw err(ErrorKind.Generic,
                `pack: id collision for "${id}" — both "${existing}" and "${m.specPath}" map to it. ` +
                `This is a bug in the pack module-id scheme; please report it.`);
        }
        syntheticToReal.set(id, m.specPath);
        out.push({ m, id });
    }
    return out;
}

// Entry + static graph → .jspack under synthetic pack: ids (externals must resolve at pack time).
export async function writePack(
    context: PackBuildContext,
    entrySpecifier: string,
    projectDir: string,
    outPath: string,
    options: WritePackOptions = {},
): Promise<PackManifest> {
    const oxc = context.config.enableOxc === false ? null : context.getOxc?.() ?? null;
    const prog = context.config.silent ? null : new PrecacheProgress(5, 'Packing');
    log.debug('pack', () =>
        `pipeline: scan=${oxc ? 'oxc-main' : 'sucrase-main'} source-only`);

    try {
        const entryInfo = context.resolver.resolve(entrySpecifier, `${projectDir}/<pack>`);
        const blob = new BlobBuilder();
        const fileSnapshots = new Map<string, FileSnapshot>();
        const captureFile = (localPath: string): FileSnapshot => {
            const cached = fileSnapshots.get(localPath);
            if (cached) return cached;
            const onDisk = new Uint8Array(fs.readFile(localPath));
            const snapshot = { raw: { bytes: onDisk }, onDiskDigest: contentDigest(onDisk) };
            fileSnapshots.set(localPath, snapshot);
            return snapshot;
        };
        const captureSource = (localPath: string): SourceSnapshot => {
            const file = captureFile(localPath);
            if (file.source) return file.source;
            const stripped = stripSourceMappingURL(engine.decodeString(file.raw.bytes));
            if (stripped.removed > 0) {
                log.debug('pack', () => `stripped ${stripped.removed} sourceMappingURL annotation(s) from ${localPath}`);
            }
            file.source = stripped.removed > 0 ? { bytes: engine.encodeString(stripped.text) } : file.raw;
            return file.source;
        };
        const blobRange = (snapshot: SourceSnapshot): BlobRange => {
            snapshot.range ??= blob.push(snapshot.bytes);
            return snapshot.range;
        };
        // Scan the exact bytes embedded in the pack. This keeps typed edge
        // occurrences aligned with sanitized source snapshots.
        const readSource = (localPath: string): { bytes: Uint8Array; lang?: string } => {
            const lang = localPath === entryInfo.localPath ? options.entryLang : undefined;
            const fileKind = lang !== undefined ? 'source' : guessFileKind(localPath);
            const snapshot = fileKind === 'source' ? captureSource(localPath) : captureFile(localPath).raw;
            return { bytes: snapshot.bytes, lang };
        };
        const scanner = new DepScanner(context.resolver, context.config, prog, oxc, {
            readSource,
            fullGraph: true,
            reportSummary: false,
            excludeSpecPath: specPath => specPath.startsWith('node:') || isBunSpecifier(specPath),
            fileKindOverrides: options.entryLang
                ? new Map<string, FileKind>([[entryInfo.specPath, 'source']])
                : undefined,
        });
        const scanResult = await scanner.scanFromSpecifiers([entrySpecifier], projectDir);

        // A pack is an executable offline graph. Unknown dynamic/require requests
        // cannot be represented by a typed PackEdge and must never be omitted.
        rejectUnknownPackRequests(scanResult.scannedRequests, scanResult.resolutions);

        if (scanResult.errors.length > 0) {
            const lines = scanResult.errors
                .map(e => `  - "${e.spec}" from "${e.parent}": ${e.error}`)
                .join('\n');
            throw err(ErrorKind.ModuleNotFound,
                `pack: ${scanResult.errors.length} dependency error(s) prevented a complete bundle:\n${lines}`);
        }

        const entryDir = dirname(entryInfo.localPath);
        const workspaceRoots = entryDir === projectDir ? [projectDir] : [projectDir, entryDir];
        // Drop node builtins (runtime-provided; packing polyfills is dead weight).
        // Bun builtins are setup-managed sources, resolved at run time like node:.
        const packableModules = scanResult.modules.filter(m =>
            schemeId(m.specPath) !== 'node' && !isBunSpecifier(m.specPath));
        const classified = classifyModules(packableModules, workspaceRoots);
        classified.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

        const realToSynthetic = new Map<string, string>();
        for (const c of classified) realToSynthetic.set(c.m.specPath, c.id);

        const entryId = realToSynthetic.get(entryInfo.specPath);
        if (!entryId) throw new Error(`Pack entry "${entryInfo.specPath}" was not found by the scan`);

        // Edges = scan resolutions only; never re-parse (would drop non-source).
        const edges: Record<string, import('../../cts/src/pack/format').PackEdge[]> = Object.create(null);
        for (const edge of scanResult.resolutions) {
            // Synthetic BFS parents are not packed modules.
            if (edge.parentSpecPath.endsWith('/<cache>') ||
                edge.parentSpecPath.endsWith('/<pack>') ||
                edge.parentSpecPath.endsWith('/<entry>')) {
                continue;
            }
            const parentId = realToSynthetic.get(edge.parentSpecPath);
            if (!parentId) continue;
            const childId = realToSynthetic.get(edge.childSpecPath) ?? edge.childSpecPath;
            if (childId && (realToSynthetic.has(edge.childSpecPath) || edge.childSpecPath.startsWith('node:') || isBunSpecifier(edge.childSpecPath))) {
                let bucket = edges[parentId];
                if (!bucket) edges[parentId] = bucket = [];
                bucket.push({
                    occurrence: edge.occurrence,
                    operation: edge.operation,
                    specifier: edge.specifier,
                    attributes: edge.attributes,
                    conditions: edge.conditions,
                    policyVersion: edge.policyVersion,
                    target: childId,
                    ...(edge.specifierStart === undefined ? {} : { specifierStart: edge.specifierStart }),
                    ...(edge.specifierEnd === undefined ? {} : { specifierEnd: edge.specifierEnd }),
                });
            } else if (!edge.childSpecPath.startsWith('node:') && !isBunSpecifier(edge.childSpecPath)) {
                throw err(ErrorKind.Generic,
                    `pack: resolved edge target was not included: "${edge.specifier}" from "${edge.parentSpecPath}" -> "${edge.childSpecPath}"`);
            }
        }
        // Stable occurrence order inside each parent bucket.
        for (const parentId of Object.keys(edges)) {
            const bucket = edges[parentId]!;
            bucket.sort((a, b) => a.occurrence - b.occurrence);
        }

        const fileKindById = new Map(classified.map(c => [
            c.id,
            c.m.specPath === entryInfo.specPath && options.entryLang
                ? 'source'
                : c.m.fileKind ?? guessFileKind(c.m.localPath),
        ] as const));
        const modules: Record<string, PackModuleEntry> = Object.create(null);

        for (const { m, id } of classified) {
            const fileKind = fileKindById.get(id) ?? guessFileKind(m.localPath);
            const snapshot = fileKind === 'source' ? captureSource(m.localPath) : captureFile(m.localPath).raw;
            const lang = fileKind === 'source'
                ? (m.specPath === entryInfo.specPath ? options.entryLang : undefined)
                    ?? context.resolver.getInfo(m.specPath).lang
                    ?? (extname(m.localPath).slice(1) || undefined)
                : undefined;
            modules[id] = {
                payloadKind: payloadKind(fileKind),
                source: blobRange(snapshot),
                ...(lang === undefined ? {} : { lang }),
            };
        }

        for (const [localPath, snapshot] of fileSnapshots) {
            const current = new Uint8Array(fs.readFile(localPath));
            if (contentDigest(current) !== snapshot.onDiskDigest) {
                throw err(ErrorKind.Generic, `pack: source changed while packing: ${localPath}`);
            }
        }

        const missing = classified.filter(c => modules[c.id] === undefined).map(c => c.id);
        if (missing.length > 0) {
            throw err(ErrorKind.TransformError,
                `pack: ${missing.length} module(s) produced no output:\n${missing.map(id => `  - ${id}`).join('\n')}`);
        }

        // Stable key order for modules and edges so identical graphs encode
        // byte-identical JSON regardless of Map/Object insertion quirks.
        const orderedModules: Record<string, PackModuleEntry> = Object.create(null);
        const orderedEdges: Record<string, import('../../cts/src/pack/format').PackEdge[]> = Object.create(null);
        for (const { id } of classified) {
            orderedModules[id] = modules[id]!;
            const bucket = edges[id];
            if (bucket) orderedEdges[id] = bucket;
        }

        const manifest: PackManifest = {
            entry: entryId,
            modules: orderedModules,
            edges: orderedEdges,
        };
        // Return what actually went on disk, digests included, rather than the
        // pre-digest draft: callers report on this object (the `cno pack` size
        // table) and it should not disagree with the artifact.
        const written = writeAtomically(outPath, manifest, blob);
        return written;
    } finally {
        prog?.stop();
    }
}

/** Write the container; returns the serialized manifest with digests filled in.
 *  All blob digests must exist before the first byte is written (the header carries
 *  the manifest digest); the pre-pass hashes buffers already held, so no extra I/O. */
function writeAtomically(outPath: string, manifest: PackManifest, blob: BlobBuilder): PackManifest {
    const completed = completePackManifest(manifest, blob);
    const header = encodePackHeader(completed, blob);
    writeAtomicallyStreamed(outPath, (fd) => {
        writeAll(fd, header);
        blob.writeTo(fd);
    }, ensureDir);
    return completed;
}
