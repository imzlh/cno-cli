import { createModuleRequire, installModuleLoader } from '../../cno/src/node/_internal/module-loader';
import { createModuleLoaderHost } from '../../cno/src/node/_internal/module-loader-host';
import { createConfig, findProjectRoot } from '../../cts/src/config';
import { formatError } from '../../cts/src/errors';
import { LoaderExtensions } from '../../cts/src/extensions/registry';
import { ImportScanner } from '../../cts/src/import-scanner';
import { ResolverSourceLoader } from '../../cts/src/load/adapter';
import { sourceLocationUrl } from '../../cts/src/load/location';
import type { SourceLocation } from '../../cts/src/load/providers';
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
import { dirname, isAbsolute, normalizePath, toFileUrl } from '../../cts/src/utils/path';
import { log } from '../../cts/src/utils/log';
import { CHANNEL_REQUEST_EXIT_CODE, RUNTIME_CHANNEL_NAMESPACE } from '../channels';

const engine = import.meta.use('engine');
const evbus = import.meta.use('evbus');
const os = import.meta.use('os');
const worker = import.meta.use('worker');

export interface LoaderApplication {
    readonly config: RuntimeConfig;
    readonly resolver: ModuleResolver;
    readonly extensions: LoaderExtensions;
    readonly runtime: V4Runtime;
    readonly oxc: OxcTranspiler | null;
    cleanup(): void;
}

export interface LoaderApplicationOptions {
    readonly execution?: boolean;
}

function lockTarget(config: RuntimeConfig, entryDir: string): { directory: string; readOnly: boolean } {
    const readOnly = config.persistLock !== true;
    if (config.disableLock) return { directory: config.cacheDir, readOnly: true };
    if (config.lockDir) return { directory: config.lockDir, readOnly };
    const projectRoot = findProjectRoot(entryDir);
    const directory = projectRoot && (!readOnly || LockStore.existsAt(projectRoot))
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
    const config = createConfig({
        ...partial,
        npmConfigDir: partial.npmConfigDir ?? findProjectRoot(entryDir) ?? entryDir,
    });
    const resources = new ResourceManager();
    try {
        const target = lockTarget(config, entryDir);
        const resolver = new ModuleResolver(config, target.directory, target.readOnly);
        resources.register(() => resolver.close());
        resources.register(() => resolver.clearHandlerCaches());
        resources.register(() => resolver.clearRuntimeCaches());

        const extensions = new LoaderExtensions();
        resources.register(() => extensions.dispose());
        const loader = new ResolverSourceLoader(resolver, extensions);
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
                requireSource: (source, filename, inlineOptions) => {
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
            runtime,
            oxc,
            cleanup: () => resources.release(),
        };
    } catch (error) {
        resources.release();
        throw error;
    }
}
