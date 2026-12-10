import { DepScanner, type DepScannerOptions, type ScanResult } from './dependencies';
import type { SourceLocation } from '../../cts/src/load/providers';
import type { SourceAnalysisHint } from '../../cts/src/import-scanner';
import { PayloadKind } from '../../cts/src/model/module';
import type { ModuleResolver } from '../../cts/src/resolve';
import { materializeNodeModules } from './linker';
import { isTypeDecl } from '../../cts/src/resolve/protocols/base';
import { ModuleOperation, type FileKind } from '../../cts/src/types';
import { errMsg, log, npmNameVersion, PrecacheProgress, yieldEventLoop } from '../../cts/src/utils';
import type { LoaderApplication } from './application';
import { runInstallScripts } from './lifecycle';

export type CacheWorkflowOptions = Pick<LoaderApplication, 'config' | 'resolver' | 'runtime' | 'oxc'>;

export interface CacheScanOptions extends DepScannerOptions {
    /** Pack scans can defer compilation until canonical pack identities exist. */
    readonly prepare?: boolean;
    readonly progress?: PrecacheProgress | null;
}

function payloadKind(fileKind: FileKind): PayloadKind {
    switch (fileKind) {
        case 'source': return PayloadKind.JavaScript;
        case 'json': return PayloadKind.Json;
        case 'wasm': return PayloadKind.Wasm;
        case 'text': return PayloadKind.Text;
        case 'binary': return PayloadKind.Bytes;
    }
}

function installGraphSeeds(edges: ScanResult['edges']): Array<{ name: string; version: string }> {
    const packages = new Map<string, { name: string; version: string }>();
    for (const edge of edges) {
        for (const specPath of [edge.parentSpecPath, edge.childSpecPath]) {
            if (!specPath.startsWith('npm:')) continue;
            const entry = npmNameVersion(specPath);
            if (entry) packages.set(`${entry.name}@${entry.version}`, entry);
        }
    }
    return [...packages.values()];
}

function rememberScan(resolver: ModuleResolver, result: ScanResult): void {
    const incomplete = new Set(result.errors.map(item => item.parent));
    const edges = new Map<string, ScanResult['resolutions']>();
    for (const parent of result.scannedParents) {
        if (!incomplete.has(parent)) edges.set(parent, []);
    }
    for (const edge of result.resolutions) edges.get(edge.parentSpecPath)?.push(edge);
    for (const { parentSpecPath, requests } of result.scannedRequests) {
        resolver.lockStore.setImportRequests(parentSpecPath, requests);
    }
    for (const [parent, resolved] of edges) {
        resolver.lockStore.replaceResolvedImportEdges(parent, resolved);
    }
}

/** Application-owned dependency installation and bytecode preparation. */
export class CacheWorkflow {
    constructor(private readonly options: CacheWorkflowOptions) {}

    async scan(
        specifiers: readonly string[],
        projectDir: string,
        options: CacheScanOptions = {},
    ): Promise<ScanResult> {
        const { config, resolver } = this.options;
        const progress = options.progress === undefined
            ? config.silent ? null : new PrecacheProgress(6)
            : options.progress;
        const analyses = new Map<string, SourceAnalysisHint>();
        const scanner = new DepScanner(
            resolver,
            config,
            progress,
            config.enableOxc ? this.options.oxc : null,
            options.prepare === false ? options : {
                ...options,
                onSourceAnalysis: (specPath, analysis) => {
                    analyses.set(specPath, analysis);
                    options.onSourceAnalysis?.(specPath, analysis);
                },
            },
        );
        let failed = false;
        try {
            let result = await scanner.scanFromSpecifiers([...specifiers], projectDir);
            progress?.pause();
            const changedPackages = new Set<string>();
            for (;;) {
                if (config.nodeModulesMode !== 'normal') {
                    await resolver.ensureInstallGraph(installGraphSeeds(result.edges));
                }
                if (config.ignoreScripts) break;
                const changed = await runInstallScripts(resolver, config, progress);
                if (changed.length === 0) break;
                for (const dir of changed) changedPackages.add(dir);
                resolver.clearFileResolutionCaches();
                analyses.clear();
                result = await scanner.scanFromSpecifiers([...specifiers], projectDir);
                progress?.pause();
            }
            let fatal = 0;
            for (const item of result.errors) {
                const message = `"${item.spec ?? '<runtime request>'}" from "${item.parent}": ${item.error}`;
                if (options.fullGraph === true || config.frozen === true ||
                    item.operation === ModuleOperation.StaticImport) {
                    fatal++;
                    progress?.clearForOutput();
                    log.warn('deps', () => message);
                } else {
                    log.debug('deps', () => `deferred ${message}`);
                }
            }
            if (fatal) {
                throw new Error(`Dependency scan failed with ${fatal} error(s)`);
            }
            if (config.nodeModulesMode !== 'normal') {
                progress?.setActivity(`materialize node_modules (${config.nodeModulesMode})`);
                await materializeNodeModules(
                    result.edges,
                    config.nodeModulesMode,
                    config.cacheDir,
                    projectDir,
                    (done, total) => progress?.setLinkProgress(done, total),
                    changedPackages,
                );
                progress?.pause();
            }
            rememberScan(resolver, result);
            if (options.prepare !== false) await this.prepare(result, progress, analyses);
            return result;
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            analyses.clear();
            if (options.progress === undefined) progress?.stop();
            else progress?.pause();
            resolver.clearFileResolutionCaches();
            try {
                resolver.flushLock();
            } catch (error) {
                if (!failed) throw error;
                log.warn('precache', () => `lock flush failed: ${errMsg(error)}`);
            }
        }
    }

    private async prepare(result: ScanResult, progress: PrecacheProgress | null, analyses: Map<string, SourceAnalysisHint>): Promise<void> {
        const modules = result.modules.filter(module => !isTypeDecl(module.localPath));
        progress?.setCompileProgress(0, modules.length);
        let completed = 0;
        let yielded = Date.now();
        for (const module of modules) {
            const info = this.options.resolver.getInfo(module.specPath);
            const location: SourceLocation = {
                specPath: module.specPath,
                localPath: module.localPath,
                payloadKind: payloadKind(module.fileKind ?? info.fileKind),
                ...(info.lang === undefined ? {} : { lang: info.lang }),
            };
            progress?.setActivity(module.specPath);
            const analysis = analyses.get(module.specPath);
            analyses.delete(module.specPath);
            await this.options.runtime.compiler.prepareAsync(location, analysis);
            progress?.setCompileProgress(++completed, modules.length);
            if (Date.now() - yielded >= 16) {
                await yieldEventLoop();
                yielded = Date.now();
            }
        }
    }
}
