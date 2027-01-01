import { ModuleOperation, type FileKind } from '../../cts/src/types';
import { PayloadKind } from '../../cts/src/model/module';
import { DepScanner, type DepScannerOptions, type ScanResult } from './dependencies';
import { guessFileKind } from '../../cts/src/resolve/protocols/base';
import { isBunSpecifier } from '../../cts/src/resolve/bun-specifier';
import { relativePath, dirname, basename, moduleExtension, canonicalizePath, ensureDir, isMissingFileError, PrecacheProgress, log, schemeId } from '../../cts/src/utils';
import { err, ErrorKind } from '../../cts/src/errors';
import { encodePackHeaderAndManifest, type PackBlobSource, type PackEdge, type PackManifest, type PackModuleEntry } from '../../cts/src/pack/format';
import { writeAll, writeAtomicallyStreamed } from '../../cts/src/pack/integrity';
import type { LoaderApplication } from './application';
import { transformJsxCapture } from './bun-loaders';
import { createBunPackEntry } from './pack-bun';
import { stripSourceMappingURLBytes } from './pack-sourcemap';
import { entrySourceLanguage } from '../utils';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');

interface BlobRange { offset: number; length: number }
interface SourceSnapshot {
    bytes: Uint8Array;
    range?: BlobRange;
}

interface FileSnapshot {
    raw: SourceSnapshot;
    sources: Map<string, { snapshot: SourceSnapshot; lang?: string }>;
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
    /** offset -> chunk bytes, for serving digest reads without materializing the
     *  whole blob. Zero-length chunks are excluded: they address no bytes, so
     *  several can share an offset and none needs a lookup. */
    private readonly byOffset = new Map<number, Uint8Array>();
    private cursor = 0;

    push(bytes: Uint8Array): { offset: number; length: number } {
        const offset = this.cursor;
        const next = offset + bytes.byteLength;
        if (!Number.isSafeInteger(next)) throw new Error('pack blob is too large');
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
        for (const [chunkOffset, bytes] of this.byOffset) {
            if (chunkOffset !== offset) throw new Error('pack blob chunks are not contiguous');
            writeAll(fd, bytes);
            offset += bytes.byteLength;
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
    if (schemeId(m.specPath) === 'file') {
        const start = m.specPath.search(/[?#]/);
        return start === -1 ? '' : m.specPath.slice(start);
    }
    if (!m.specPath.startsWith(m.localPath)) return '';
    const suffix = m.specPath.slice(m.localPath.length);
    return suffix.startsWith('?') || suffix.startsWith('#') ? suffix : '';
}

type ScanModule = ScanResult['modules'][number];

interface ClassifiedModule {
    m: ScanModule;
    id: string;
}

function rejectUnknownPackRequests(
    requests: ScanResult['scannedRequests'],
): void {
    for (const group of requests) {
        for (const request of group.requests) {
            if (request.runtimeUnknown === true || request.specifier === null) {
                throw err(ErrorKind.InvalidSpecifier,
                    `pack: cannot include non-literal runtime module request from "${group.parentSpecPath}"`);
            }
        }
    }
}

export interface WritePackOptions {
    /** Language override for an extensionless entry. */
    entryLang?: string;
    preloads?: DepScannerOptions['preloads'];
}

export type PackBuildContext = Pick<LoaderApplication, 'config' | 'resolver' | 'loader' | 'transformer' | 'oxc'>;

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
                    id = `pack:/${rel.split('/').map(encodeURIComponent).join('/')}${localSpecifierSuffix(m)}`;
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
    const oxc = context.config.enableOxc === false ? null : context.oxc;
    const prog = context.config.silent ? null : new PrecacheProgress(5, 'Packing');
    log.debug('pack', () =>
        `pipeline: scan=${oxc ? 'oxc-main' : 'sucrase-main'} source-only`);

    try {
        const entryInfo = context.resolver.resolve(entrySpecifier, `${projectDir}/<pack>`);
        const entryLang = entrySourceLanguage({ ...entryInfo, payloadKind: payloadKind(entryInfo.fileKind) },
            context.config, options.entryLang);
        const blob = new BlobBuilder();
        const fileSnapshots = new Map<string, FileSnapshot>();
        const captureFile = (localPath: string): FileSnapshot => {
            const cached = fileSnapshots.get(localPath);
            if (cached) return cached;
            const onDisk = new Uint8Array(fs.readFile(localPath));
            const snapshot = {
                raw: { bytes: onDisk },
                sources: new Map<string, { snapshot: SourceSnapshot; lang?: string }>(),
                onDiskDigest: contentDigest(onDisk),
            };
            fileSnapshots.set(localPath, snapshot);
            return snapshot;
        };
        const sourceLanguage = (specPath: string, localPath: string): string | undefined => {
            const lang = (specPath === entryInfo.specPath ? entryLang : undefined)
                ?? context.resolver.getInfo(specPath).lang
                ?? (moduleExtension(localPath).slice(1) || undefined);
            return lang?.toLowerCase();
        };
        const captureSource = (specPath: string, localPath: string) => {
            const file = captureFile(localPath);
            let lang = sourceLanguage(specPath, localPath);
            const jsxSource = lang === 'tsx' || lang === 'jsx';
            const localSource = specPath.startsWith('file:') || specPath.startsWith('npm:');
            const jsxConfigured = context.config.bun || context.config.jsx !== undefined ||
                context.config.jsxImportSource !== undefined || context.config.jsxPragma !== undefined ||
                context.config.jsxFragmentPragma !== undefined;
            const jsx = jsxSource && (context.config.bun
                ? localSource
                : jsxConfigured || context.config.defines !== undefined);
            const generated = jsx || localSource && (lang === 'toml' || lang === 'file');
            const transform = generated || context.config.defines !== undefined;
            const key = transform ? specPath : lang ?? '';
            const cached = file.sources.get(key);
            if (cached) return cached;
            let bytes = file.raw.bytes;
            if (transform) {
                const source = jsx && (lang === 'tsx' || lang === 'jsx')
                    ? transformJsxCapture(context, bytes.slice(), specPath, localPath, lang)
                    : context.loader.transform({ source: lang === 'file' ? bytes : bytes.slice() }, {
                        specPath, localPath, payloadKind: PayloadKind.JavaScript, lang,
                    }).source;
                bytes = typeof source === 'string' ? engine.encodeString(source) : source;
                if (generated) lang = 'js';
            }
            const stripped = stripSourceMappingURLBytes(bytes, lang ?? '', localPath);
            if (stripped.removed > 0) {
                log.debug('pack', () => `stripped ${stripped.removed} sourceMappingURL annotation(s) from ${localPath}`);
            }
            const captured = { snapshot: stripped.bytes === file.raw.bytes ? file.raw : { bytes: stripped.bytes }, lang };
            file.sources.set(key, captured);
            return captured;
        };
        const blobRange = (snapshot: SourceSnapshot): BlobRange => {
            snapshot.range ??= blob.push(snapshot.bytes);
            return snapshot.range;
        };
        // Scan the exact bytes embedded in the pack. This keeps typed edge
        // occurrences aligned with sanitized source snapshots.
        const readSource = (specPath: string, localPath: string, resolvedKind?: FileKind): { bytes: Uint8Array; lang?: string } => {
            const fileKind = resolvedKind ?? guessFileKind(localPath);
            if (fileKind !== 'source') return captureFile(localPath).raw;
            const { snapshot, lang } = captureSource(specPath, localPath);
            return { bytes: snapshot.bytes, lang };
        };
        const scanner = new DepScanner(context.resolver, context.config, prog, oxc, {
            jsx: context,
            readSource,
            preloads: options.preloads,
            fullGraph: true,
            reportSummary: false,
            fileKindOverrides: entryLang
                ? new Map<string, FileKind>([[entryInfo.specPath, 'source']])
                : undefined,
        });
        const scanResult = await scanner.scanFromSpecifiers([entrySpecifier], projectDir);

        // A pack is an executable offline graph. Unknown dynamic/require requests
        // cannot be represented by a typed PackEdge and must never be omitted.
        rejectUnknownPackRequests(scanResult.scannedRequests);

        if (scanResult.errors.length > 0) {
            const lines = scanResult.errors
                .map(e => `  - "${e.spec}" from "${e.parent}": ${e.error}`)
                .join('\n');
            throw err(ErrorKind.ModuleNotFound,
                `pack: ${scanResult.errors.length} dependency error(s) prevented a complete bundle:\n${lines}`);
        }

        const entryDir = dirname(entryInfo.localPath);
        const workspaceRoots = entryDir === projectDir ? [projectDir] : [projectDir, entryDir];
        const classified = classifyModules(scanResult.modules, workspaceRoots);
        classified.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

        const realToSynthetic = new Map<string, string>();
        for (const c of classified) realToSynthetic.set(c.m.specPath, c.id);

        const entryId = realToSynthetic.get(entryInfo.specPath);
        if (!entryId) throw new Error(`Pack entry "${entryInfo.specPath}" was not found by the scan`);

        // Edges = scan resolutions only; never re-parse (would drop non-source).
        const edges: Record<string, PackEdge[]> = Object.create(null);
        const preloadTargets: string[] = [];
        const bunProfile = context.config.bun
            ? context.resolver.profileForRequest({ operation: ModuleOperation.DynamicImport }, true) : undefined;
        for (const edge of scanResult.resolutions) {
            // Synthetic BFS parents are not packed modules.
            if (edge.parentSpecPath.endsWith('/<cache>') ||
                edge.parentSpecPath.endsWith('/<pack>') ||
                edge.parentSpecPath.endsWith('/<entry>')) {
                continue;
            }
            const parentId = realToSynthetic.get(edge.parentSpecPath);
            const preload = edge.parentSpecPath === options.preloads?.parent;
            if (!parentId && !preload) continue;
            const childId = realToSynthetic.get(edge.childSpecPath) ?? edge.childSpecPath;
            if (!realToSynthetic.has(edge.childSpecPath) && !childId.startsWith('node:') && !isBunSpecifier(childId)) {
                throw err(ErrorKind.Generic,
                    `pack: resolved edge target was not included: "${edge.specifier}" from "${edge.parentSpecPath}" -> "${edge.childSpecPath}"`);
            }
            if (preload) {
                preloadTargets.push(childId);
            } else if (parentId) {
                const bucket = edges[parentId] ??= [];
                bucket.push({
                    occurrence: edge.occurrence,
                    operation: edge.operation,
                    specifier: edge.specifier,
                    attributes: edge.attributes,
                    conditions: edge.conditions,
                    policyVersion: bunProfile?.policyVersion ?? edge.policyVersion,
                    target: childId,
                    ...(edge.specifierStart === undefined ? {} : { specifierStart: edge.specifierStart }),
                    ...(edge.specifierEnd === undefined ? {} : { specifierEnd: edge.specifierEnd }),
                });
            }
        }

        const modules: Record<string, PackModuleEntry> = Object.create(null);

        for (const { m, id } of classified) {
            const fileKind = m.specPath === entryInfo.specPath && entryLang
                ? 'source'
                : m.fileKind ?? guessFileKind(m.localPath);
            const { snapshot, lang } = fileKind === 'source'
                ? captureSource(m.specPath, m.localPath)
                : { snapshot: captureFile(m.localPath).raw, lang: undefined };
            modules[id] = {
                payloadKind: payloadKind(fileKind),
                source: blobRange(snapshot),
                ...(lang === undefined ? {} : { lang }),
            };
        }

        let outputRealPath: string | undefined;
        try {
            outputRealPath = fs.realpath(outPath);
        } catch (error) {
            if (!isMissingFileError(error)) throw error;
        }
        for (const [localPath, snapshot] of fileSnapshots) {
            if (outputRealPath !== undefined && relativePath(outputRealPath, fs.realpath(localPath)) === '') {
                throw err(ErrorKind.Generic, `pack: output path must not overwrite a source file: ${localPath}`);
            }
            const current = new Uint8Array(fs.readFile(localPath));
            if (contentDigest(current) !== snapshot.onDiskDigest) {
                throw err(ErrorKind.Generic, `pack: source changed while packing: ${localPath}`);
            }
        }

        // Modules already follow classified order; give edge buckets the same stable order.
        const orderedEdges: Record<string, PackEdge[]> = Object.create(null);
        for (const { id } of classified) {
            const bucket = edges[id];
            if (bucket) orderedEdges[id] = bucket;
        }

        const manifest: PackManifest = {
            entry: entryId,
            modules,
            edges: orderedEdges,
        };
        if (bunProfile) {
            const wrapper = createBunPackEntry(preloadTargets, entryId, bunProfile, context.config.conditions);
            if (modules[wrapper.entry]) throw err(ErrorKind.Generic, `pack: id collision for "${wrapper.entry}"`);
            manifest.entry = wrapper.entry;
            modules[wrapper.entry] = {
                payloadKind: PayloadKind.JavaScript,
                source: blob.push(engine.encodeString(wrapper.source)),
                lang: 'js',
            };
            orderedEdges[wrapper.entry] = wrapper.edges;
        }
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
    const { header, manifest: completed } = encodePackHeaderAndManifest(manifest, blob);
    writeAtomicallyStreamed(outPath, (fd) => {
        writeAll(fd, header);
        blob.writeTo(fd);
    }, ensureDir);
    return completed;
}
