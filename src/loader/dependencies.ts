import { ModuleOperation, moduleRef, type RuntimeConfig, type FileKind, type ImportRequest, type StaticImportRequest, type ResolvedImportEdge } from '../../cts/src/types';
import { ModuleResolver } from '../../cts/src/resolve/index';
import type { PackageSeed } from '../../cts/src/resolve/dependencies';
import type { ScanEdge } from './linker';
import { errMsg, log, getMemoryTier, PrecacheProgress, npmPackageName, isRelative, isAbsolute, joinPaths, yieldEventLoop, schemeId, readBytes, moduleExtension } from '../../cts/src/utils';
import type { OxcTranspiler } from '../../cts/src/oxc';
import { ImportScanner, type SourceAnalysisHint } from '../../cts/src/import-scanner';
import { canScanJsxAsJavaScript } from '../../cts/src/source/transform';
import { isCompileTimeOnlyImport, isScannablePath, isWasmPath } from '../../cts/src/scan';
import { isBunSpecifier } from '../../cts/src/resolve/bun-specifier';
import { isTypeDecl } from '../../cts/src/resolve/protocols/base';
import { err, ErrorKind } from '../../cts/src/errors';
import type { LoaderApplication } from './application';
import { transformJsxCapture } from './bun-loaders';

const crypto = import.meta.use('crypto');

const SCAN_BATCH_MS = 16;

// Parallel BFS — full scan, no lock deps shortcut

export interface ScanResult {
    visited: number;
    errors: Array<{
        spec: string | null;
        runtimeUnknown?: true;
        parent: string;
        operation: ModuleOperation;
        occurrence: number;
        attributes?: Readonly<Record<string, string>>;
        attributesKnown?: boolean;
        specifierStart?: number;
        specifierEnd?: number;
        error: string;
    }>;
    modules: Array<{
        specPath: string;
        baseSpecPath?: string;
        localPath: string;
        fileKind?: FileKind;
    }>;
    // node_modules edges (npm: child + eligible parent); see isEligibleParent().
    edges: ScanEdge[];
    /** Complete resolver edges for consumers that need an offline module graph. */
    resolutions: ResolvedImportEdge[];
    scannedParents: string[];
    scannedRequests: Array<{ parentSpecPath: string; requests: readonly ImportRequest[] }>;
}

export interface DepScannerOptions {
    readonly packages?: ReadonlyMap<string, PackageSeed>;
    readonly jsx?: Pick<LoaderApplication, 'loader' | 'transformer'>;
    readonly preloads?: { readonly parent: string; readonly specifiers: readonly string[] };
    /** Traverse cross-package npm imports and retain every resolved edge. */
    fullGraph?: boolean;
    /** Print the generic scan module-count summary. */
    reportSummary?: boolean;
    /** Caller-provided kind for modules with explicit language metadata. */
    fileKindOverrides?: ReadonlyMap<string, FileKind>;
    /** Scan caller-owned source snapshots instead of reading the file again. */
    readSource?: (specPath: string, localPath: string, fileKind?: FileKind) => { bytes: Uint8Array; lang?: string };
    readonly deferSyntaxValidation?: boolean;
    readonly onSourceAnalysis?: (specPath: string, analysis: SourceAnalysisHint) => void;
}

/** Parents worth recording node_modules edges for: real npm packages, and the
 *  synthetic project-root markers used to seed top-level scans. */
function isEligibleParent(parent: string): boolean {
    return parent.startsWith('npm:') || parent.endsWith('/<cache>') || parent.endsWith('/<entry>');
}

function isImportScannable(localPath: string, fileKind?: FileKind): boolean {
    return fileKind === undefined ? isWasmPath(localPath) || isScannablePath(localPath)
        : fileKind === 'source' || fileKind === 'wasm';
}

type ScanQueueItem = { request: StaticImportRequest; parent: string; occurrence: number; seed: PackageSeed | undefined };

export class DepScanner {
    private readonly seen = new Set<string>();
    private readonly errs: ScanResult['errors'] = [];
    private readonly found: ScanResult['modules'] = [];
    private readonly edges: ScanResult['edges'] = [];
    private readonly resolutions: ScanResult['resolutions'] = [];
    private readonly scannedParents = new Set<string>();
    private readonly scannedRequests = new Map<string, readonly ImportRequest[]>();
    private readonly importScanner: ImportScanner;
    private lastStallLogMs = 0;

    constructor(
        private readonly resolver: ModuleResolver,
        private readonly cfg: RuntimeConfig,
        private readonly prog: PrecacheProgress | null = null,
        oxc: OxcTranspiler | null = null,
        private readonly options: DepScannerOptions = {},
    ) {
        this.importScanner = new ImportScanner(cfg.enableOxc !== false ? oxc : null);
    }

    /** Concurrent BFS from an explicit specifier set, without batch barriers. */
    async scanFromSpecifiers(specifiers: readonly string[], parentDir: string, packagesOnly = false): Promise<ScanResult> {
        this.seen.clear();
        this.errs.length = 0;
        this.found.length = 0;
        this.edges.length = 0;
        this.resolutions.length = 0;
        this.scannedParents.clear();
        this.scannedRequests.clear();
        const { packages } = this.options;
        const preloads = packagesOnly ? undefined : this.options.preloads;
        if (!specifiers.length && !preloads?.specifiers.length && !packages?.size) {
            return { visited: 0, errors: [], modules: [], edges: [], resolutions: [], scannedParents: [], scannedRequests: [] };
        }
        const parent = joinPaths(parentDir, '<cache>');
        // Queue holds requests to resolve, retaining source occurrence metadata.
        const queue: Array<ScanQueueItem | undefined> = [];
        let queueHead = 0;
        let pending = 0;
        const wakeWaiters: Array<() => void> = [];

        const enqueue = (item: ScanQueueItem) => {
            if (queueHead === queue.length) {
                queue.length = 0;
                queueHead = 0;
            }
            queue.push(item);
            pending++;
            wakeWaiters.pop()?.();
        };

        let occurrence = 0;
        for (const specifier of specifiers) {
            if (packagesOnly && !specifier.startsWith('npm:')) continue;
            enqueue({ request: { specifier, operation: ModuleOperation.StaticImport }, parent, occurrence: occurrence++, seed: undefined });
            this.scannedParents.add(parent);
        }
        if (packages?.size) {
            const manifest = joinPaths(parentDir, '<package.json>');
            this.scannedParents.add(manifest);
            let index = 0;
            for (const [specifier, seed] of packages) {
                enqueue({ request: { specifier, operation: ModuleOperation.StaticImport }, parent: manifest, occurrence: index++, seed });
            }
        }
        if (preloads) {
            this.scannedParents.add(preloads.parent);
            for (const [index, specifier] of preloads.specifiers.entries()) {
                enqueue({ request: { specifier, operation: ModuleOperation.DynamicImport }, parent: preloads.parent, occurrence: index, seed: undefined });
            }
        }

        // Local scanning is synchronous; a small pool overlaps remote resolution.
        const concurrency = { low: 1, normal: 2, high: 4 }[getMemoryTier()] ?? 2;
        const prog = this.prog;
        let yielding: Promise<void> | undefined;
        let batchStartedMs = Date.now();

        const processEdge = async (item: ScanQueueItem): Promise<void> => {
            const { request } = item;
            const spec = request.specifier;
            const relative = isRelative(spec);
            const remoteParent = relative && (item.parent.startsWith('jsr:') ||
                item.parent.startsWith('https:') || item.parent.startsWith('http:') ||
                item.parent.startsWith('npm:'));
            const local = relative ? !remoteParent : isAbsolute(spec) || schemeId(spec) === 'file';
            const task = remoteParent && prog ? `${item.parent} → ${spec}` : spec;
            prog?.setActivity(task);
            const trackProgress = prog !== null && !local;
            const onProgress = trackProgress ? prog.onDownloadProgress(task) : undefined;
            const startedMs = Date.now();
            let resolvedMs = 0;
            if (trackProgress) prog.startResolve(task);

            try {
                if (request.attributesKnown === false) {
                    throw err(this.cfg.frozen ? ErrorKind.LockFrozen : ErrorKind.InvalidSpecifier,
                        `Cannot resolve dependency with non-literal import options: "${spec}" from "${item.parent}"`);
                }
                const attr = { ...request.attributes, operation: request.operation, occurrence: item.occurrence };
                const profile = this.resolver.profileForRequest(attr);
                const info = item.seed
                    ? await this.resolver.preparePackageRoot(spec, item.parent, item.seed, onProgress)
                    : local
                        ? this.resolver.resolve(spec, item.parent, attr)
                        : await this.resolver.resolveAsync(spec, item.parent, attr, onProgress);
                resolvedMs = Date.now() - startedMs;
                if (!info) return;
                const identity = moduleRef(info);
                this.resolutions.push({
                    parentSpecPath: item.parent,
                    specifier: spec,
                    operation: request.operation,
                    occurrence: item.occurrence,
                    ...(request.specifierStart === undefined ? {} : { specifierStart: request.specifierStart }),
                    ...(request.specifierEnd === undefined ? {} : { specifierEnd: request.specifierEnd }),
                    attributes: profile.attributes,
                    conditions: profile.conditions,
                    policyVersion: profile.policyVersion,
                    childSpecPath: identity,
                });
                // Bun polyfills are runtime-provided like Node builtins: keep the
                // canonical edge, but do not add their implementation to user graphs.
                if (isBunSpecifier(info.specPath) || info.specPath.startsWith('node:')) return;
                const fileKind = this.options.fileKindOverrides?.get(identity) ?? info.fileKind;

                // Always record edge (per-parent node_modules link). Use resolved npm: path.
                if (info.specPath.startsWith('npm:') && (isEligibleParent(item.parent) || item.parent === preloads?.parent)) {
                    const name = npmPackageName(info.specPath);
                    const parentName = item.parent.startsWith('npm:') ? npmPackageName(item.parent) : null;
                    // Skip self-deps (pkg → pkg/...) — soft mode would self-link forever.
                    if (name && name !== parentName) {
                        this.edges.push({
                            parentSpecPath: item.parent,
                            name,
                            childSpecPath: info.specPath,
                        });
                    }
                }

                if (!this.seen.has(identity)) {
                    this.seen.add(identity);
                    this.found.push({
                        specPath: identity,
                        ...(identity === info.specPath ? {} : { baseSpecPath: info.specPath }),
                        localPath: info.localPath,
                        fileKind,
                    });

                    const children = this.parseOne(identity, info.localPath, fileKind, info.lang);
                    for (const child of children) enqueue(child);
                }
            } catch (e) {
                this.errs.push({
                    spec,
                    parent: item.parent,
                    operation: request.operation,
                    occurrence: item.occurrence,
                    ...(request.attributes === undefined ? {} : { attributes: request.attributes }),
                    ...(request.attributesKnown === undefined ? {} : { attributesKnown: request.attributesKnown }),
                    ...(request.specifierStart === undefined ? {} : { specifierStart: request.specifierStart }),
                    ...(request.specifierEnd === undefined ? {} : { specifierEnd: request.specifierEnd }),
                    error: errMsg(e),
                });
            } finally {
                // Clear tracked row even on resolve-only (never downloaded) work.
                if (trackProgress) prog.finishTask(task);
                prog?.bumpResolved();
                const age = Date.now() - startedMs;
                if (age >= 5000) {
                    log.debug('deps', () =>
                        `slow item ${age}ms (resolve=${resolvedMs}ms, scan=${Math.max(0, age - resolvedMs)}ms): ` +
                        `"${spec}" from "${item.parent}"`);
                }
                this.maybeLogStall(pending, queue.length - queueHead);
                pending--;
                if (pending === 0) {
                    for (const wake of wakeWaiters) wake();
                    wakeWaiters.length = 0;
                }
            }
        };

        const rootedWorker = async () => {
            while (pending > 0) {
                if (queueHead >= queue.length) {
                    await new Promise<void>(resolve => { wakeWaiters.push(resolve); });
                    continue;
                }
                if (yielding || Date.now() - batchStartedMs >= SCAN_BATCH_MS) {
                    yielding ??= yieldEventLoop().then(() => {
                        batchStartedMs = Date.now();
                        yielding = undefined;
                    });
                    await yielding;
                    continue;
                }
                const item = queue[queueHead]!;
                queue[queueHead++] = undefined;
                await processEdge(item);
            }
        };

        // Full pool from the start; empty workers wait for newly enqueued imports.
        await Promise.all(Array.from({ length: concurrency }, () => rootedWorker()));
        prog?.setActivity(null);

        if (!this.cfg.silent && this.options.reportSummary !== false) {
            prog?.clearForOutput();
            const e = this.errs.length ? `, ${this.errs.length} error(s)` : '';
            log.info(`✅ ${this.seen.size} modules${e}`);
        }
        this.resolutions.sort((left, right) => left.parentSpecPath < right.parentSpecPath ? -1
            : left.parentSpecPath > right.parentSpecPath ? 1 : left.occurrence - right.occurrence);
        return {
            visited: this.seen.size,
            errors: [...this.errs],
            modules: this.found,
            edges: [...this.edges],
            resolutions: [...this.resolutions],
            scannedParents: [...this.scannedParents],
            scannedRequests: [...this.scannedRequests].map(([parentSpecPath, requests]) => ({ parentSpecPath, requests })),
        };
    }


    private filterImports(
        specPath: string,
        imports: readonly ImportRequest[],
    ): ScanQueueItem[] {
        const out: ScanQueueItem[] = [];
        for (let occurrence = 0; occurrence < imports.length; occurrence++) {
            const request = imports[occurrence];
            if (!request) continue;
            const spec = request.specifier;
            if (request.runtimeUnknown === true || spec === null) {
                if (this.options.fullGraph === true || this.cfg.frozen === true) {
                    this.errs.push({
                        spec: null,
                        runtimeUnknown: true,
                        parent: specPath,
                        operation: request.operation,
                        occurrence,
                        ...(request.specifierStart === undefined ? {} : { specifierStart: request.specifierStart }),
                        ...(request.specifierEnd === undefined ? {} : { specifierEnd: request.specifierEnd }),
                        error: 'non-literal runtime module request prevents a complete offline graph',
                    });
                }
                continue;
            }
            // bun:bundle is a compile-time intrinsic. It must disappear at the
            // graph boundary, after either scanner has produced the raw import
            // list, so cache/pack never ask the resolver for a fake builtin.
            // Keep all other bun:* names intact: they are runtime imports and
            // retain the resolver's fail-closed unknown-builtin behavior.
            if (!isCompileTimeOnlyImport(spec)) {
                out.push({ request, parent: specPath, occurrence, seed: undefined });
            }
        }
        return out;
    }

    private loadImports(
        specPath: string,
        localPath: string,
        fileKind?: FileKind,
        language?: string,
    ): readonly ImportRequest[] {
        const fullGraph = this.options.fullGraph === true;
        const strict = fullGraph || this.cfg.frozen === true || this.cfg.persistLock === true;
        if (!isImportScannable(localPath, fileKind) || (!this.options.readSource && (language === 'toml' || language === 'file'))) {
            this.scannedRequests.set(specPath, Object.freeze([]));
            return [];
        }
        // Warm precache may reuse structured lock requests; pack/fullGraph always rescans.
        if (this.cfg.frozen || (!fullGraph && !this.cfg.persistLock)) {
            const cached = this.resolver.lockStore.getImportRequests(specPath);
            if (cached === undefined && this.cfg.frozen) {
                throw err(ErrorKind.LockFrozen,
                    `Frozen lock has no structured dependency requests for "${specPath}"; regenerate it with cno cache`);
            }
            if (!fullGraph && !this.cfg.persistLock && cached !== undefined) {
                this.scannedRequests.set(specPath, cached);
                return cached;
            }
        }
        const source = this.options.readSource?.(specPath, localPath, fileKind);
        const lang = fileKind === 'wasm' ? 'wasm' : source?.lang ?? language;
        const onSourceAnalysis = this.options.onSourceAnalysis;
        let imports: readonly ImportRequest[] | null;
        let bytes = source?.bytes;
        let scanLang = lang;
        const jsx = this.options.jsx;
        const languageHint = jsx ? lang ?? moduleExtension(localPath).slice(1) : undefined;
        const localJsxSource = specPath.startsWith('file:') || specPath.startsWith('npm:');
        if (jsx && (languageHint === 'tsx' || languageHint === 'jsx') &&
            (!this.cfg.bun || localJsxSource)) {
            bytes ??= readBytes(localPath);
            if (languageHint === 'jsx' && canScanJsxAsJavaScript(bytes, localPath)) {
                scanLang = 'js';
            } else {
                const original = this.importScanner.scanRequestsBytes(bytes, localPath, languageHint, strict);
                const output = transformJsxCapture(jsx, bytes, specPath, localPath, languageHint);
                const generated = typeof output === 'string'
                    ? this.importScanner.scanRequests(output, localPath, 'js', strict)
                    : this.importScanner.scanRequestsBytes(output, localPath, 'js', strict);
                const staticSpecifiers = new Set<string>();
                for (const request of original) {
                    if (request.operation === ModuleOperation.StaticImport && request.specifier !== null) {
                        staticSpecifiers.add(request.specifier);
                    }
                }
                const additional: StaticImportRequest[] = [];
                for (const { operation, specifier } of generated) {
                    if (operation === ModuleOperation.StaticImport && specifier !== null &&
                        !staticSpecifiers.has(specifier)) {
                        additional.push({ specifier, operation });
                    }
                }
                imports = additional.length ? [...original, ...additional] : original;
                this.scannedRequests.set(specPath, imports);
                return imports;
            }
        }
        if (onSourceAnalysis) {
            bytes ??= readBytes(localPath);
            const deferValidation = this.options.deferSyntaxValidation === true && !isTypeDecl(localPath);
            const analysis = this.importScanner.analyzeRequestsBytes(bytes, localPath, scanLang, strict, deferValidation);
            imports = analysis.requests;
            if (analysis.featureFlags === 0) {
                onSourceAnalysis(specPath, {
                    ...analysis, lang, sourceDigest: crypto.hexEncode(crypto.sha256(bytes)),
                });
            }
        } else {
            imports = bytes
                ? this.importScanner.scanRequestsBytes(bytes, localPath, scanLang, strict)
                : this.importScanner.scanRequestsFileResult(localPath, scanLang, strict);
        }
        if (imports === null) {
            if (strict) throw new Error(`Could not read source for full dependency scan: ${localPath}`);
            return [];
        }
        this.scannedRequests.set(specPath, imports);
        return imports;
    }

    private parseOne(
        specPath: string,
        localPath: string,
        fileKind?: FileKind,
        language?: string,
    ): ScanQueueItem[] {
        try {
            const imports = this.loadImports(specPath, localPath, fileKind, language);
            this.scannedParents.add(specPath);
            return this.filterImports(specPath, imports);
        } catch (e) {
            if (this.options.fullGraph === true || this.cfg.frozen || this.cfg.persistLock) throw e;
            return [];
        }
    }

    /** DEBUG: if work stays in-flight a long time, log once per 10s (not a kill). */
    private maybeLogStall(pending: number, queued: number): void {
        const now = Date.now();
        if (now - this.lastStallLogMs < 10_000 || pending <= 0) return;
        this.lastStallLogMs = now;
        log.debug('deps', () => `in-flight pending=${pending} queued=${queued} visited=${this.seen.size}`);
    }
}
