import { ModuleOperation, moduleRef, type RuntimeConfig, type FileKind, type ImportRequest, type StaticImportRequest, type ResolvedImportEdge } from '../../cts/src/types';
import { ModuleResolver } from '../../cts/src/resolve/index';
import type { ScanEdge } from './linker';
import { errMsg, log, getMemoryTier, PrecacheProgress, npmPackageName, isRelative, isAbsolute, yieldEventLoop, schemeId } from '../../cts/src/utils';
import type { OxcTranspiler } from '../../cts/src/oxc';
import { ImportScanner } from '../../cts/src/import-scanner';
import { isCompileTimeOnlyImport, isScannablePath, isWasmPath } from '../../cts/src/scan';
import { isBunSpecifier } from '../../cts/src/resolve/bun-specifier';
import { err, ErrorKind } from '../../cts/src/errors';

const os = import.meta.use('os');

// Batch size / wall budget before flush+yield (UI needs macrotasks to paint).
const SCAN_BATCH_ITEMS = 32;
const SCAN_BATCH_MS = 16;
const REMOTE_SCHEMES = new Set(['http', 'https', 'jsr', 'npm', 'node', 'pack', 'ctsview']);

// Parallel BFS — full scan, no lock deps shortcut

export interface ScanResult {
    visited: number;
    downloaded: number;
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
        remote: boolean;
    }>;
    // node_modules edges (npm: child + eligible parent); see isEligibleParent().
    edges: ScanEdge[];
    /** Complete resolver edges for consumers that need an offline module graph. */
    resolutions: ResolvedImportEdge[];
    scannedParents: string[];
    scannedRequests: Array<{ parentSpecPath: string; requests: readonly ImportRequest[] }>;
}

export interface DepScannerOptions {
    /** Traverse cross-package npm imports and retain every resolved edge. */
    fullGraph?: boolean;
    /** Print the generic scan module-count summary. */
    reportSummary?: boolean;
    /** Resolve an edge but omit the matched module and its descendants. */
    excludeSpecPath?: (specPath: string) => boolean;
    /** Caller-provided kind for modules with explicit language metadata. */
    fileKindOverrides?: ReadonlyMap<string, FileKind>;
    /** Scan caller-owned source snapshots instead of reading the file again. */
    readSource?: (localPath: string) => { bytes: Uint8Array; lang?: string };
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

type ScanQueueItem = { request: StaticImportRequest; parent: string; occurrence: number };

export class DepScanner {
    private readonly seen = new Set<string>();
    private readonly errs: ScanResult['errors'] = [];
    private readonly found: ScanResult['modules'] = [];
    private readonly edges: ScanResult['edges'] = [];
    private readonly resolutions: ScanResult['resolutions'] = [];
    private readonly scannedParents = new Set<string>();
    private readonly scannedRequests = new Map<string, readonly ImportRequest[]>();
    private downloaded = 0;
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

    async scan(entrySpecPath: string, entryLocalPath: string): Promise<ScanResult> {
        this.init();
        // Seed with the entry file — resolveAsync will handle local file resolution
        return this.queueLoopInternal([{ spec: entrySpecPath, parent: `${os.cwd}/<entry>` }]);
    }

    /** BFS from an explicit specifier set (no entry file). */
    async scanFromSpecifiers(specifiers: string[], parentDir: string): Promise<ScanResult> {
        this.init();
        if (!specifiers.length) {
            return { visited: 0, downloaded: 0, errors: [], modules: [], edges: [], resolutions: [], scannedParents: [], scannedRequests: [] };
        }
        const parent = `${parentDir}/<cache>`;
        const seeds: Array<{ spec: string; parent: string }> = [];
        for (const spec of specifiers) {
            seeds.push({ spec, parent });
        }
        return this.queueLoopInternal(seeds);
    }

    /** BFS entry graph + extra specs (e.g. devDeps for `cno cache`). */
    async scanEntryAndSpecifiers(entrySpecPath: string, entryLocalPath: string, specifiers: string[], parentDir: string): Promise<ScanResult> {
        this.init();
        const seeds: Array<{ spec: string; parent: string }> = [
            { spec: entrySpecPath, parent: `${os.cwd}/<entry>` },
        ];
        const parent = `${parentDir}/<cache>`;
        for (const spec of specifiers) seeds.push({ spec, parent });
        return this.queueLoopInternal(seeds);
    }

    private init(): void {
        this.seen.clear();
        this.errs.length = 0;
        this.found.length = 0;
        this.edges.length = 0;
        this.resolutions.length = 0;
        this.scannedParents.clear();
        this.scannedRequests.clear();
        this.downloaded = 0;
    }

    /** Concurrent BFS: pull/resolve/enqueue without batch barriers. */
    private async queueLoopInternal(
        seeds: Array<{ spec: string; parent: string }>,
    ): Promise<ScanResult> {
        // Queue holds requests to resolve, retaining source occurrence metadata.
        const queue: Array<ScanQueueItem | undefined> = [];
        let queueHead = 0;
        let pending = 0;
        const wakeWaiters: Array<() => void> = [];

        const wake = () => {
            const waiters = wakeWaiters.splice(0);
            for (const fn of waiters) fn();
        };

        const enqueue = (request: StaticImportRequest, parent: string, occurrence: number) => {
            queue.push({ request, parent, occurrence });
            pending++;
            wake();
        };

        for (const [occurrence, seed] of seeds.entries()) {
            enqueue({ specifier: seed.spec, operation: ModuleOperation.StaticImport }, seed.parent, occurrence);
            this.scannedParents.add(seed.parent);
        }

        if (pending === 0) {
            return { visited: 0, downloaded: 0, errors: [], modules: [], edges: [], resolutions: [], scannedParents: [], scannedRequests: [] };
        }

        // Local scanning is synchronous; a small pool overlaps remote resolution.
        const concurrency = { low: 1, normal: 2, high: 4 }[getMemoryTier()] ?? 2;
        const nextItem = async (): Promise<ScanQueueItem | null> => {
            while (queueHead >= queue.length) {
                if (pending === 0) return null;
                await new Promise<void>(resolve => { wakeWaiters.push(resolve); });
            }
            const item = queue[queueHead];
            queue[queueHead++] = undefined;
            return item ?? null;
        };

        // Yield the event loop so timers (progress paint, etc.) can run.
        // Progress only receives state updates — never paint calls from here.
        const prog = this.prog;
        let batchItems = 0;
        let batchStartedMs = Date.now();
        const maybeYieldBatch = (): Promise<void> | undefined => {
            batchItems++;
            if (batchItems < SCAN_BATCH_ITEMS && Date.now() - batchStartedMs < SCAN_BATCH_MS) {
                return undefined;
            }
            batchItems = 0;
            batchStartedMs = Date.now();
            return yieldEventLoop();
        };

        const processEdge = async (item: ScanQueueItem): Promise<void> => {
            const { request } = item;
            const spec = request.specifier;
            let didDownload = false;
            // Always update the light activity label (incl. relatives). Only bare
            // / remote specs use the heavier startResolve Map for download rows.
            prog?.setActivity(spec);
            const trackProgress = prog !== null && !isRelative(spec);
            const baseProgress = trackProgress ? prog.onDownloadProgress(spec) : undefined;
            const onProgress = baseProgress
                ? (now: number, total: number) => { didDownload = true; baseProgress(now, total); }
                : undefined;
            const startedMs = Date.now();
            let resolvedMs = 0;
            if (trackProgress) prog.startResolve(spec);

            try {
                if (request.attributesKnown === false) {
                    throw err(this.cfg.frozen ? ErrorKind.LockFrozen : ErrorKind.InvalidSpecifier,
                        `Cannot resolve dependency with non-literal import options: "${spec}" from "${item.parent}"`);
                }
                // Relative/absolute local edges never download — keep them sync.
                const attr = { ...request.attributes, operation: request.operation, occurrence: item.occurrence };
                const profile = this.resolver.profileForRequest(attr);
                const info = (isRelative(spec) || isAbsolute(spec) || schemeId(spec) === 'file')
                    ? this.resolver.resolve(spec, item.parent, attr)
                    : await this.resolver.resolveAsync(spec, item.parent, attr, onProgress);
                const identity = moduleRef(info);
                resolvedMs = Date.now() - startedMs;
                if (didDownload) this.downloaded++;
                prog?.bumpResolved();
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
                if (this.options.excludeSpecPath?.(info.specPath) === true) return;
                // Bun polyfills are runtime-provided like Node builtins: keep the
                // canonical edge, but do not add their implementation to user graphs.
                if (isBunSpecifier(info.specPath) || info.specPath.startsWith('node:')) return;
                const fileKind = this.options.fileKindOverrides?.get(identity) ?? info.fileKind;

                // Always record edge (per-parent node_modules link). Use resolved npm: path.
                if (info.specPath.startsWith('npm:') && isEligibleParent(item.parent)) {
                    const name = npmPackageName(info.specPath);
                    const parentName = item.parent.startsWith('npm:') ? npmPackageName(item.parent) : null;
                    // Skip self-deps (pkg → pkg/...) — soft mode would self-link forever.
                    if (name && name !== parentName) {
                        this.edges.push({
                            parentSpecPath: item.parent,
                            name,
                            childSpecPath: info.specPath,
                            childLocalPath: info.localPath,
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
                        remote: REMOTE_SCHEMES.has(schemeId(info.specPath) ?? ''),
                    });

                    const children = this.parseOne(identity, info.localPath, fileKind);
                    for (const child of children) enqueue(child.request, child.parent, child.occurrence);
                }
            } catch (e) {
                prog?.bumpResolved();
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
                if (trackProgress) prog.finishDownload(spec);
                const age = Date.now() - startedMs;
                if (age >= 5000) {
                    log.debug('deps', () =>
                        `slow item ${age}ms (resolve=${resolvedMs}ms, scan=${Math.max(0, age - resolvedMs)}ms): ` +
                        `"${spec}" from "${item.parent}"`);
                }
                this.maybeLogStall(pending, queue.length - queueHead);
                pending--;
                // Wake only when pending===0; enqueue() already wakes new work.
                if (pending === 0) wake();
            }
        };

        const rootedWorker = async () => {
            while (true) {
                const item = await nextItem();
                if (!item) return;
                await processEdge(item);
                const yieldP = maybeYieldBatch();
                if (yieldP) await yieldP;
            }
        };

        // Full pool from the start; empty workers wait for newly enqueued imports.
        await Promise.all(Array.from({ length: concurrency }, () => rootedWorker()));
        prog?.setActivity(null);

        if (!this.cfg.silent && this.options.reportSummary !== false) {
            const e = this.errs.length ? `, ${this.errs.length} error(s)` : '';
            log.info(`✅ ${this.seen.size} modules${e}`);
        }
        this.resolutions.sort((left, right) => left.parentSpecPath < right.parentSpecPath ? -1
            : left.parentSpecPath > right.parentSpecPath ? 1 : left.occurrence - right.occurrence);
        return {
            visited: this.seen.size,
            downloaded: this.downloaded,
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
                out.push({ request, parent: specPath, occurrence });
            }
        }
        return out;
    }

    private loadImports(
        specPath: string,
        localPath: string,
        fileKind?: FileKind,
    ): readonly ImportRequest[] {
        const fullGraph = this.options.fullGraph === true;
        const strict = fullGraph || this.cfg.frozen === true || this.cfg.persistLock === true;
        if (!isImportScannable(localPath, fileKind)) {
            this.scannedRequests.set(specPath, Object.freeze([]));
            return [];
        }
        // Warm precache may reuse structured lock requests; pack/fullGraph always rescans.
        if (!fullGraph || this.cfg.frozen) {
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
        const source = this.options.readSource?.(localPath);
        const imports = source
            ? this.importScanner.scanRequestsBytes(source.bytes, localPath, source.lang, strict)
            : this.importScanner.scanRequestsFileResult(localPath, undefined, strict);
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
    ): ScanQueueItem[] {
        try {
            const imports = this.loadImports(specPath, localPath, fileKind);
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
