import { createModuleRequire, installModuleLoader } from '../../cno/src/node/_internal/module-loader';
import { createModuleLoaderHost } from '../../cno/src/node/_internal/module-loader-host';
import { createConfig, findProjectRoot, PACKAGE_MANIFESTS } from '../../cts/src/config';
import { formatError } from '../../cts/src/errors';
import { LoaderExtensions } from '../../cts/src/extensions/registry';
import { ImportScanner } from '../../cts/src/import-scanner';
import { ResolverSourceLoader } from '../../cts/src/load/adapter';
import { sourceLocationUrl } from '../../cts/src/load/location';
import type { SourceLoader, SourceLocation } from '../../cts/src/load/providers';
import { LockStore } from '../../cts/src/lock';
import { registerModuleHooks } from '../../cts/src/module-hooks';
import { tryLoadOxc, type OxcTranspiler } from '../../cts/src/oxc';
import { ModuleResolver } from '../../cts/src/resolve/index';
import { builtinModuleNames } from '../../cts/src/resolve/builtins';
import { BUN_MODULES } from '../../cts/src/resolve/bun-specifier';
import { installEventReceiver, installWebApiCompatBridge, PRIORITY_DIAGNOSTICS } from '../../cts/src/runtime/event-mux';
import { installEngineHooksV4 } from '../../cts/src/runtime/hooks-v4';
import { ResourceManager } from '../../cts/src/runtime/resources';
import { V4Runtime } from '../../cts/src/runtime/v4';
import { Transformer } from '../../cts/src/source/transform';
import { createCompilerCache } from '../../cts/src/source/compiler-options';
import { ModuleOperation, type ConfigOptions, type RuntimeConfig } from '../../cts/src/types';
import { basename, dirname, isAbsolute, normalizePath, toFileUrl, toHostPath } from '../../cts/src/utils/path';
import { log } from '../../cts/src/utils/log';
import { CHANNEL_BUN_TEST_OPTIONS, CHANNEL_REQUEST_EXIT_CODE, RUNTIME_CHANNEL_NAMESPACE } from '../channels';
import { bunDefineTransform, bunTestImports } from './bun-define';
import { BunSourceLoader } from './bun-loaders';
import { PROJECT_MANIFEST, readProjectManifest } from './project-manifest';

const engine = import.meta.use('engine');
const evbus = import.meta.use('evbus');
const os = import.meta.use('os');
const worker = import.meta.use('worker');

export interface LoaderApplication {
    readonly config: RuntimeConfig;
    readonly resolver: ModuleResolver;
    readonly extensions: LoaderExtensions;
    readonly loader: SourceLoader;
    readonly transformer: Transformer;
    readonly runtime: V4Runtime;
    readonly oxc: OxcTranspiler | null;
    cleanup(): void;
}

export interface LoaderApplicationOptions {
    readonly execution?: boolean;
}

function lockTarget(config: RuntimeConfig, projectRoot?: string): { directory: string; readOnly: boolean } {
    const readOnly = config.persistLock !== true || (config.bun === true && config.frozen === true);
    if (config.disableLock) return { directory: config.cacheDir, readOnly: true };
    if (config.lockDir) return { directory: config.lockDir, readOnly };
    const directory = projectRoot && (config.persistLock || LockStore.existsAt(projectRoot))
        ? projectRoot : config.cacheDir;
    return { directory, readOnly };
}

function runtimeErrorInfo(error: unknown): { name: string; message: string; stack?: string } {
    if (error instanceof Error) {
        const stack = error.stack;
        return { name: error.name, message: error.message, stack: typeof stack === 'string' ? stack : undefined };
    }
    return { name: 'Error', message: String(error) };
}

function postWorkerError(error: unknown, dispatched: boolean): boolean {
    const data = worker.workerData;
    const pipe = worker.pipe;
    if (!worker.isWorker || !pipe || data === null || typeof data !== 'object') return false;
    const nodeWorker = '__node_workerData' in data;
    if (!nodeWorker && (dispatched || !('__cts_entry' in data) || typeof data.__cts_entry !== 'string')) return false;
    const info = runtimeErrorInfo(error);
    if (nodeWorker) {
        pipe.postMessage({ __cno_node_worker_error__: info });
        return true;
    }
    pipe.postMessage({
        __cno_role: 'error',
        message: info.message,
        error: info,
        filename: '',
        lineno: 0,
        colno: 0,
    });
    return true;
}

function requestFailureExitCode(): void {
    const handler = evbus.get(RUNTIME_CHANNEL_NAMESPACE, CHANNEL_REQUEST_EXIT_CODE);
    try {
        if (typeof handler === 'function') handler(1);
    } catch {
        // Host reporting must not interrupt error delivery.
    }
}

function installDiagnostics(resources: ResourceManager): void {
    if (evbus.get(RUNTIME_CHANNEL_NAMESPACE, 'webapiEventReceiver') !== true) {
        resources.register(installWebApiCompatBridge());
    }
    const reported = new Set<unknown>();
    resources.register(installEventReceiver('cts-diagnostics', (name, data, context) => {
        if (name === engine.EventType.UNHANDLED_REJECTION) {
            const reason = Array.isArray(data) ? data[1] : data;
            if (postWorkerError(reason, context.dispatched) || context.handled) return false;
            if (reported.size > 20) reported.clear();
            if (reported.has(reason)) return false;
            reported.add(reason);
            log.warn('runtime', formatError(reason, 'unhandled promise rejection'));
            requestFailureExitCode();
            return false;
        }
        if (name === engine.EventType.JOB_EXCEPTION) {
            if (postWorkerError(data, context.dispatched) || context.handled) return true;
            log.warn('runtime', formatError(data, 'unhandled job exception'));
            requestFailureExitCode();
            return true;
        }
        return undefined;
    }, PRIORITY_DIAGNOSTICS));
}

export function createLoaderApplication(
    partial: Partial<ConfigOptions> = {},
    entryDir = os.cwd,
    options: LoaderApplicationOptions = {},
): LoaderApplication {
    const projectRoot = findProjectRoot(entryDir, partial.bun ? PACKAGE_MANIFESTS : undefined);
    const config = createConfig({
        ...partial,
        npmConfigDir: partial.npmConfigDir ?? projectRoot ?? entryDir,
    });
    const resources = new ResourceManager();
    try {
        const target = lockTarget(config, projectRoot);
        if (config.bun && !config.disableLock) {
            const root = projectRoot ?? findProjectRoot(entryDir, [PROJECT_MANIFEST]);
            const manifest = root && readProjectManifest(root);
            if (manifest && manifest.links && manifest.layout === undefined) {
                const retry = !manifest.install && config.persistLock && !config.frozen && config.nodeModulesMode !== 'normal';
                if (!retry) {
                    const command = manifest.install ? 'cno bun install' : 'cno cache --bun --npm-mode=soft';
                    throw new Error('Incomplete node_modules layout. Retry ' + command + ' before using the project lock.');
                }
            }
            if (manifest) config.npmInstallLayout = manifest.layout;
        }
        const resolver = new ModuleResolver(config, target.directory, target.readOnly);
        resources.register(() => resolver.close());
        resources.register(() => resolver.clearHandlerCaches());
        resources.register(() => resolver.clearRuntimeCaches());

        const extensions = new LoaderExtensions();
        resources.register(() => extensions.dispose());
        if (config.bun && evbus.get<{ globals: boolean }>(RUNTIME_CHANNEL_NAMESPACE, CHANNEL_BUN_TEST_OPTIONS)?.globals) {
            const registration = extensions.registerTransformer(bunTestImports);
            resources.register(() => registration.dispose());
        }
        if (config.defines !== undefined && Object.keys(config.defines).length > 0) {
            const defineRegistration = extensions.registerTransformer(bunDefineTransform(config.defines));
            resources.register(() => defineRegistration.dispose());
        }
        const loader = config.loaders === undefined
            ? new ResolverSourceLoader(resolver, extensions)
            : new BunSourceLoader(resolver, extensions);
        const transformer = new Transformer({
            sourceMaps: true,
            inlineSourceMaps: config.enableInlineSourceMap,
            jsx: config.jsx,
            jsxImportSource: config.jsxImportSource,
            jsxPragma: config.jsxPragma,
            jsxFragmentPragma: config.jsxFragmentPragma,
        });
        const oxc = config.enableOxc ? tryLoadOxc() : null;
        if (config.enableOxc && !oxc) log.debug('oxc', () => 'extension unavailable; using Sucrase');
        if (oxc) transformer.setOxc(oxc);
        const runtime: V4Runtime = new V4Runtime({
            ...createCompilerCache(config, oxc),
            loader,
            transformer,
            importScanner: new ImportScanner(oxc),
            conditions: config.conditions,
            moduleId: (location): string | undefined => location.specPath === runtime.entry ? '.'
                : location.specPath.startsWith('file:') && !location.specPath.includes('?') && !location.specPath.includes('#')
                    ? location.localPath : undefined,
            createRequire: createModuleRequire,
            hiddenNamespaceExports: location => location.specPath === 'bun' ? ['default'] : [],
            initializeImportMeta: config.bun ? (location, meta, require) => {
                meta.path = meta.filename;
                meta.dir = meta.dirname;
                meta.file = basename(location.localPath ?? location.specPath);
                meta.require = require;
                Object.defineProperty(meta, 'env', { configurable: true, get: () => process.env });
                meta.resolveSync = (specifier: string, parent = location.specPath) => {
                    runtime.assertOpen();
                    const child = loader.resolveForInspection(specifier, parent, {
                        operation: ModuleOperation.StaticImport,
                        parentLocation: parent === location.specPath ? location : undefined,
                        conditions: config.conditions,
                    });
                    const { specPath, localPath } = child;
                    return !localPath || specPath.startsWith('node:') || specPath === 'bun' || specPath.startsWith('bun:')
                        ? specPath : toHostPath(localPath);
                };
            } : undefined,
        });
        resources.register(() => runtime.dispose());
        if (options.execution !== false) {
            const nodeParentRef = (parent: string): string => {
                if (!isAbsolute(parent)) return parent;
                try { return runtime.location(parent).specPath; } catch {}
                return toFileUrl(normalizePath(parent));
            };
            const disposeBridge = installModuleLoader({
                get entry() { return runtime.entry; },
                resolve: (specifier, parent) => runtime.resolve(specifier, nodeParentRef(parent), { operation: ModuleOperation.Require }),
                resolveFinalTarget: (specifier, parent) => {
                    const location = loader.resolveFinalTarget(specifier, nodeParentRef(parent), {
                        operation: ModuleOperation.Require,
                    });
                    const remembered = runtime.location(location);
                    return {
                        specPath: remembered.specPath,
                        ...(remembered.localPath === undefined ? {} : { localPath: remembered.localPath }),
                    };
                },
                require: (specifier, parent) => runtime.require(specifier, nodeParentRef(parent)),
                requireLocation: location => runtime.requireLocation(runtime.location(location.specPath)),
                requireSource: (source, filename, inlineOptions?: { readonly moduleId?: string }) => {
                    const localPath = normalizePath(filename);
                    const sourceUrl = toFileUrl(localPath);
                    return runtime.requireSource(source, sourceUrl, {
                        localPath,
                        ...inlineOptions,
                        ...(inlineOptions?.moduleId === undefined ? {} : { sourceUrl }),
                    });
                },
                getModule: specifier => runtime.getModule(specifier),
            }, {
                builtinModules: [...builtinModuleNames(), ...BUN_MODULES],
                preferNamespaceExports: config.bun,
                host: createModuleLoaderHost(),
                moduleHooks: { registerModuleHooks },
                resolveForInspection: (specifier, parent, inspectOptions) => {
                    runtime.assertOpen();
                    parent = nodeParentRef(parent);
                    let parentLocation: SourceLocation | undefined;
                    try { parentLocation = runtime.location(parent); } catch {}
                    return loader.resolveForInspection(specifier, parent, {
                        parentURL: parentLocation === undefined ? undefined : sourceLocationUrl(parentLocation),
                        parentLocation,
                        operation: inspectOptions?.esm === true ? ModuleOperation.StaticImport : ModuleOperation.Require,
                        conditions: config.conditions,
                    });
                },
            });
            resources.register(() => { disposeBridge(); });
            const hooks = installEngineHooksV4(runtime);
            resources.register(() => { hooks.dispose(); });
            installDiagnostics(resources);
        }
        return {
            config,
            resolver,
            extensions,
            loader,
            transformer,
            runtime,
            oxc,
            cleanup: () => resources.release(),
        };
    } catch (error) {
        resources.release();
        throw error;
    }
}
