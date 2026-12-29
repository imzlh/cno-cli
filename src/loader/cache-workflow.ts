import { DepScanner, type DepScannerOptions, type ScanResult } from './dependencies';
import type { SourceLocation } from '../../cts/src/load/providers';
import type { SourceAnalysisHint } from '../../cts/src/import-scanner';
import { PayloadKind } from '../../cts/src/model/module';
import type { ModuleResolver } from '../../cts/src/resolve';
import { bunCacheProjection, materializeNodeModules } from './linker';
import { isTypeDecl } from '../../cts/src/resolve/protocols/base';
import { ModuleOperation, type FileKind } from '../../cts/src/types';
import { errMsg, log, npmNameVersion, PrecacheProgress, yieldEventLoop } from '../../cts/src/utils';
import type { LoaderApplication } from './application';
import { runInstallScripts } from './lifecycle';

export type CacheWorkflowOptions = Pick<LoaderApplication, 'config' | 'resolver' | 'runtime' | 'loader' | 'transformer' | 'oxc'>;

export interface CacheScanOptions extends DepScannerOptions {
    /** Pack scans can defer compilation until canonical pack identities exist. */
    readonly prepare?: boolean;
    readonly progress?: PrecacheProgress | null;
}

function scansGeneratedJsx(config: CacheWorkflowOptions['config']): boolean {
    return config.bun === true || config.jsx === 'react-jsx' || config.jsx === 'react-jsxdev' ||
        (config.jsx === undefined && config.jsxImportSource !== undefined);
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
            {
                ...options,
                deferSyntaxValidation: options.prepare !== false && !options.readSource && !options.fullGraph,
                jsx: scansGeneratedJsx(config) ? this.options : undefined,
                onSourceAnalysis: options.prepare === false ? options.onSourceAnalysis : (specPath, analysis) => {
                    analyses.set(specPath, analysis);
                    options.onSourceAnalysis?.(specPath, analysis);
                },
            },
        );
        let failed = false;
        try {
            const changedPackages = new Set<string>();
            let mode = config.bun && (!config.persistLock || config.frozen) ? 'normal' : config.nodeModulesMode;
            let result: ScanResult;
            for (;;) {
                analyses.clear();
                const packagesOnly = mode !== 'normal' && !!options.packages?.size;
                result = await scanner.scanFromSpecifiers(specifiers, projectDir, packagesOnly);
                progress?.pause();
                let projection: ReturnType<typeof bunCacheProjection> | undefined;
                if (mode !== 'normal') {
                    progress?.setActivity('resolve install dependencies');
                    if (config.bun) {
                        projection = bunCacheProjection(config.cacheDir, projectDir, options.packages, result);
                    }
                    await resolver.ensureInstallGraph(installGraphSeeds(projection?.roots ?? result.edges));
                }
                if (!config.ignoreScripts) {
                    const changed = await runInstallScripts(resolver, config, progress);
                    if (changed.length) {
                        for (const dir of changed) changedPackages.add(dir);
                        resolver.clearFileResolutionCaches();
                        continue;
                    }
                }
                let fatal = 0;
                for (const item of result.errors) {
                    const message = `"${item.spec ?? '<runtime request>'}" from "${item.parent}": ${item.error}`;
                    if (options.fullGraph === true || config.frozen === true || item.parent === options.preloads?.parent ||
                        item.operation === ModuleOperation.StaticImport) {
                        fatal++;
                        progress?.clearForOutput();
                        log.warn('deps', () => message);
                    } else {
                        log.debug('deps', () => `deferred ${message}`);
                    }
                }
                if (fatal) throw new Error(`Dependency scan failed with ${fatal} error(s)`);
                if (mode === 'normal') break;
                progress?.setActivity(`materialize node_modules (${mode})`);
                const layout = await materializeNodeModules(
                    projection ?? result.edges,
                    mode,
                    config.cacheDir,
                    projectDir,
                    (done, total) => progress?.setLinkProgress(done, total),
                    changedPackages,
                );
                progress?.pause();
                if (!projection || (layout === undefined && !packagesOnly)) break;
                config.npmInstallLayout = layout;
                mode = 'normal';
                resolver.clearRuntimeCaches();
                resolver.clearFileResolutionCaches();
            }
            if (options.prepare !== false) await this.prepare(result, progress, analyses);
            if (resolver.lockStore.writable) rememberScan(resolver, result);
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
