import { PayloadKind } from '../cts/src/model/module';
import type { ConfigOptions, FileKind } from '../cts/src/types';
import { resolveFile } from '../cts/src/utils/io';
import { cwd, joinPaths, resolvePath } from '../cts/src/utils/path';
import setArgs, { type Args } from '../cno/src/utils/args';
import { flagsFromOptions, optionValues, OPTION_REGISTRY, parseNodeOptions, type Flags, type ParsedCli } from './cli';
import { CliCommandError } from './command-error';
import { flagsToConfig, publishWorkerRuntimeConfig } from './config';
import { CHANNEL_BUN_PORT, publishChannel } from './channels';
import { setConsoleDepth } from '../cno/src/webapi/console';
import { loadEnvFiles, readEnv } from './env';
import { inspectOptions, type InspectOptions } from './inspector/options';

import type { Inspector } from './inspector';

type RuntimeModule = typeof import('./loader/application');
type BridgeModule = Pick<typeof import('./inspector/bridge'), 'installInspectorBridge'>;

type NodePreload = { kind: 'require' | 'import' | 'loader'; specifier: string };

export const PRELOAD_PARENT = '__cno_preload__.js';

export interface KernelContext {
    readonly config: Partial<ConfigOptions>;
    readonly inspect: InspectOptions | null;
    /** Prefix defaults available to commands. */
    readonly runtimeFlags: Flags;
    readonly preloads: readonly string[];
    readonly cliPreloads: readonly string[];
    readonly nodePreloads: readonly NodePreload[];
    /** Install globals before constructing the Inspector or compiler. */
    readonly initializeGlobals: () => Promise<void>;
    /** The lightweight Inspector bridge implementation. */
    readonly modules: BridgeModule;
    /** The compiler/runtime chain, loaded on first need. */
    readonly runtimeModule: () => Promise<RuntimeModule>;
}

type KernelCli = Pick<ParsedCli, 'kernelOptions' | 'commandOptions'>;

/** Prepare common runtime settings exactly once, before dispatching a command. */
export async function prepareKernel(
    cli: KernelCli,
    options: { inheritNodeOptions?: boolean; bun?: boolean; bunPreloads?: readonly string[] } = {},
): Promise<KernelContext> {
    const runtimeOptions = [...cli.kernelOptions, ...cli.commandOptions].filter(option =>
        OPTION_REGISTRY.get(option.name)?.consumer === 'runtime',
    );
    if (options.bun !== true) {
        loadEnvFiles(optionValues(runtimeOptions, ['env', 'env-file']), message => console.error(`Warning ${message}`));
    }

    // An env file can supply NODE_OPTIONS; validate it before any runtime or
    // Inspector has been started. The CLI registry owns its option grammar too.
    const nodeOptions = options.bun || options.inheritNodeOptions === false ? [] : parseNodeOptions(readEnv('NODE_OPTIONS'));
    const commandControls = new Set(cli.commandOptions.map(option => OPTION_REGISTRY.get(option.name)?.consumer));
    const prefixOptions = cli.kernelOptions.filter(option =>
        OPTION_REGISTRY.get(option.name)?.consumer === 'kernel' ||
        (commandControls.has('runtime') && OPTION_REGISTRY.get(option.name)?.prefix),
    );
    if (options.bun) {
        prefixOptions.push(...cli.commandOptions.filter(option =>
            option.name !== 'loader' && OPTION_REGISTRY.get(option.name)?.consumer === 'kernel'));
    }
    const kernelOptions = [...nodeOptions, ...prefixOptions];
    const kernelFlags = flagsFromOptions(kernelOptions);
    const nodePreloads: NodePreload[] = [];
    for (const option of kernelOptions) {
        if ((option.name === 'require' || option.name === 'import' || option.name === 'loader') && typeof option.value === 'string') {
            nodePreloads.push({ kind: option.name, specifier: option.value });
        }
    }
    const config = flagsToConfig(flagsFromOptions(prefixOptions), flagsFromOptions(nodeOptions));
    const cliPreloads = optionValues(runtimeOptions, ['preload']);
    return {
        config,
        inspect: inspectOptions(kernelFlags),
        initializeGlobals: async () => { await import('../cno/src/main'); },
        // The bridge is cheap; the inspector subtree loads on demand below.
        modules: await import('./inspector/bridge'),
        runtimeModule,
        runtimeFlags: flagsFromOptions(cli.kernelOptions.filter(option => {
            const definition = OPTION_REGISTRY.get(option.name);
            return definition?.consumer === 'runtime' || (definition?.consumer === 'command' && definition.prefix);
        })),
        preloads: options.bunPreloads?.length ? [...options.bunPreloads, ...cliPreloads] : cliPreloads,
        cliPreloads,
        nodePreloads,
    };
}

let runtimeModulePromise: Promise<RuntimeModule> | null = null;

function runtimeModule(): Promise<RuntimeModule> {
    return runtimeModulePromise ??= import('./loader/application');
}

/** Commands receive only their own controls plus prepared runtime defaults. */
export function effectiveRuntimeFlags(kernel: KernelContext, commandFlags: Flags): Flags {
    return { ...kernel.runtimeFlags, ...commandFlags };
}

export function applyLocationFlag(flags: Flags): void {
    const location = flags.location;
    if (typeof location !== 'string' || location.length === 0) return;
    const os = import.meta.use('os');
    os.setenv('CNO_LOCATION', location);
    const apply = import.meta.use('evbus')?.get('cno.runtime', 'applyLocation');
    if (typeof apply === 'function') apply(location);
}

export interface KernelRuntime {
    application: ReturnType<RuntimeModule['createLoaderApplication']>;
    initialize(rawArgs?: Args): Promise<void>;
    finish(): void;
    close(): Promise<void>;
}

/** Own Inspector ordering and lifecycle for every command that executes code. */
export async function openKernelRuntime(
    kernel: KernelContext,
    entry: string,
    config: Partial<ConfigOptions>,
    dir: string,
    options: { repl?: boolean } = {},
): Promise<KernelRuntime> {
    let inspector: Inspector | null = null;
    let application: ReturnType<RuntimeModule['createLoaderApplication']> | undefined;
    let bridge: ReturnType<BridgeModule['installInspectorBridge']> | undefined;
    let finished = false;
    let closed = false;
    let closePromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
        if (closePromise) return closePromise;
        closed = true;
        closePromise = (async () => {
            const errors: unknown[] = [];
            try { await (bridge ? bridge.dispose() : inspector?.detach()); }
            catch (error) { errors.push(error); }
            try { application?.cleanup(); }
            catch (error) { errors.push(error); }
            if (errors.length) throw errors[0];
        })();
        return closePromise;
    };
    try {
        await kernel.initializeGlobals();
        const { installInspectorBridge } = kernel.modules;
        if (kernel.inspect) {
            const inspect = kernel.inspect;
            // Resolved here, before construction, so a failed load leaves no half-init.
            const { Inspector } = await import('./inspector');
            inspector = new Inspector({
                ...inspect,
                entryFile: entry,
                breakOnStart: options.repl ? false : inspect.breakOnStart,
                waitForClient: inspect.waitForClient || (options.repl === true && inspect.breakOnStart),
            });
            // Attach before CTS installs engine.onModule so script hooks compose.
            await inspector.attach();
        }
        const { createLoaderApplication } = await kernel.runtimeModule();
        application = createLoaderApplication(config, dir);
        const activeApplication = application;
        const { runtime } = activeApplication;
        bridge = installInspectorBridge({
            entryFile: entry,
            onOpen: value => { if (finished) value.allowProcessExit(); },
            getCurrentInspector: () => inspector,
            setCurrentInspector: value => { inspector = value; },
        });
        runtime.observeLinked(location => {
            if (closed || !inspector?.scriptInitHook) return;
            let fileKind: FileKind;
            switch (location.payloadKind) {
                case PayloadKind.JavaScript: fileKind = 'source'; break;
                case PayloadKind.Json: fileKind = 'json'; break;
                case PayloadKind.Wasm: fileKind = 'wasm'; break;
                case PayloadKind.Text: fileKind = 'text'; break;
                case PayloadKind.Bytes: fileKind = 'binary'; break;
            }
            inspector.scriptInitHook(location.specPath, {
                specPath: location.specPath,
                localPath: location.localPath ?? location.specPath,
                fileKind,
                lang: location.lang,
            });
        });
        return {
            application,
            async initialize(rawArgs) {
                if (closed) throw new Error('Kernel runtime is closed');
                try {
                    publishWorkerRuntimeConfig(activeApplication.config);
                    if (activeApplication.config.bun) {
                        publishChannel(CHANNEL_BUN_PORT, activeApplication.config.bunPort);
                        setConsoleDepth(activeApplication.config.consoleDepth);
                    }
                    if (rawArgs) setArgs(rawArgs);
                    const parent = joinPaths(cwd(), PRELOAD_PARENT);
                    if (activeApplication.config.polyfill) {
                        try {
                            await runtime.import(resolveFile(resolvePath(activeApplication.config.polyfill)), parent);
                        } catch (error) {
                            throw new CliCommandError(error, `loading polyfill ${activeApplication.config.polyfill}`);
                        }
                    }
                    for (const specifier of kernel.preloads) {
                        await runtime.import(specifier, parent);
                    }
                    for (const preload of kernel.nodePreloads) {
                        if (preload.kind === 'require') {
                            runtime.require(preload.specifier, parent);
                        } else if (preload.kind === 'import') {
                            await runtime.import(preload.specifier, parent);
                        } else {
                            console.error(`cno: warning: --loader=${preload.specifier} is not supported (ESM loader hooks are unimplemented); the hook will NOT run`);
                        }
                    }
                } catch (error) {
                    try { await close(); } catch { /* preserve initialization failure */ }
                    throw error;
                }
            },
            finish() {
                if (closed) return;
                finished = true;
                inspector?.allowProcessExit();
            },
            close,
        };
    } catch (error) {
        try { await close(); } catch { /* preserve runtime construction failure */ }
        throw error;
    }
}
