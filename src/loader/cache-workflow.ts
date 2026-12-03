import { DepScanner, type DepScannerOptions, type ScanResult } from './dependencies';
import type { SourceLocation } from '../../cts/src/load/providers';
import { PayloadKind } from '../../cts/src/model/module';
import type { OxcTranspiler } from '../../cts/src/oxc';
import type { ModuleResolver } from '../../cts/src/resolve';
import { materializeNodeModules } from './linker';
import { isTypeDecl } from '../../cts/src/resolve/protocols/base';
import type { V4Runtime } from '../../cts/src/runtime/v4';
import { ModuleOperation, type FileKind, type RuntimeConfig } from '../../cts/src/types';
import { errMsg, log, npmNameVersion, PrecacheProgress, yieldEventLoop } from '../../cts/src/utils';
import { runInstallScripts } from './lifecycle';

export interface CacheWorkflowOptions {
    readonly config: RuntimeConfig;
    readonly resolver: ModuleResolver;
    readonly runtime: V4Runtime;
    readonly getOxc?: () => OxcTranspiler | null;
}

export interface CacheScanOptions extends DepScannerOptions {
    /** Pack scans can defer compilation until canonical pack identities exist. */
    readonly prepare?: boolean;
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
        const progress = config.silent ? null : new PrecacheProgress(6);
        const scanner = new DepScanner(
            resolver,
            config,
            progress,
            config.enableOxc ? this.options.getOxc?.() ?? null : null,
            options,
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
                result = await scanner.scanFromSpecifiers([...specifiers], projectDir);
                progress?.pause();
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
            if (options.prepare !== false) await this.prepare(result, progress);
            return result;
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            progress?.stop();
            try {
                resolver.flushLock();
            } catch (error) {
                if (!failed) throw error;
                log.warn('precache', () => `lock flush failed: ${errMsg(error)}`);
            }
        }
    }

    private async prepare(result: ScanResult, progress: PrecacheProgress | null): Promise<void> {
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
            await this.options.runtime.compiler.prepareAsync(location);
            progress?.setCompileProgress(++completed, modules.length);
            if (Date.now() - yielded >= 16) {
                await yieldEventLoop();
                yielded = Date.now();
            }
        }
    }
}
