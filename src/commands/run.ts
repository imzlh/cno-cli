import { formatError } from '../../cts/src/errors';
import { PayloadKind } from '../../cts/src/model/module';
import { PackSession } from '../../cts/src/pack/reader';
import { BinResolver } from '../tasks';
import { log } from '../../cts/src/utils/log';
import { errMsg } from '../../cts/src/utils/misc';
import { extname, fileUrlToPath, isAbsolute, joinPaths, resolvePath, schemeId, toFileUrl, toHostPath } from '../../cts/src/utils/path';
import { ModuleOperation, type ConfigOptions } from '../../cts/src/types';
import { dispatchLoadEvent } from '../../cts/src/runtime/event-mux';
import { canonicalEntryAndDir, entrySourceLanguage, entryUrl, sourceExtension } from '../utils';
import { CliCommandError } from '../command-error';
import type { Args } from '../../cno/src/utils/args';
import { flagsToConfig, projectConfig } from '../config';
import { publishChannel, CHANNEL_MAIN_SCRIPT } from '../channels';
import { applyLocationFlag, effectiveRuntimeFlags, openKernelRuntime, type KernelContext, type KernelRuntime } from '../kernel';
import type { LoaderApplication } from '../loader/application';
import { CacheWorkflow } from '../loader/cache-workflow';
import { BUN_PACK_MAIN, bunPackConditions } from '../loader/pack-bun';
import { createBunEntryHandler } from './bun-entry';

const os = import.meta.use('os');
const console = import.meta.use('console');
const engine = import.meta.use('engine');
const streams = import.meta.use('streams');
const algorithm = import.meta.use('algorithm');

interface RunOpts {
    file: string;
    flags: Record<string, string | boolean>;
    rawArgs: Args;
    kernel: KernelContext;
    config?: Partial<ConfigOptions>;
    configPath?: string;
    test?: boolean;
    /** Called after the entry has evaluated, while its module namespace is live. */
    onEvaluated?: (namespace: Record<string, unknown>) => void | Promise<void>;
}

interface NpmRunSpec {
    root: string;
    hasSubpath: boolean;
}

function parseNpmRunSpec(spec: string): NpmRunSpec | null {
    if (!spec.startsWith('npm:')) return null;
    const rest = spec.slice(4).replace(/^\/+/, '');
    if (!rest) return null;

    const scopeSlash = rest.startsWith('@') ? rest.indexOf('/') : -1;
    if (rest.startsWith('@') && scopeSlash <= 1) return null;
    const subpathSlash = rest.indexOf('/', scopeSlash + 1);
    const packageSpec = subpathSlash === -1 ? rest : rest.slice(0, subpathSlash);
    return { root: `npm:${packageSpec}`, hasSubpath: subpathSlash !== -1 };
}

function resolveNpmRunEntry(application: LoaderApplication, entry: string, dir: string): { entry: string; npmBin: boolean } {
    const parsed = parseNpmRunSpec(entry);
    if (!parsed) return { entry, npmBin: false };

    try {
        application.resolver.resolve(parsed.root, `${dir}/<npm-run>`);
    } catch (e) {
        if (!parsed.hasSubpath) throw e;
        log.debug('run', () => `npm root pre-resolve failed for ${parsed.root}: ${errMsg(e)}`);
    }

    const resolved = new BinResolver(application.resolver.lockStore, { cacheDir: application.config.cacheDir }).resolve(entry, dir);
    if (resolved) return { entry: resolved.entry, npmBin: true };
    if (parsed.hasSubpath) return { entry, npmBin: false };
    throw new Error(`npm package has no bin entrypoint: ${entry}`);
}

async function readStdinSource(): Promise<string> {
    const chunks: Uint8Array[] = [];
    const buf = new Uint8Array(64 * 1024);
    for (;;) {
        const n = await streams.stdin.read(buf);
        if (n === null || n === 0) break;
        chunks.push(buf.slice(0, n));
    }
    return engine.decodeString(algorithm.bytesConcat(chunks));
}

export async function runFile(opts: RunOpts): Promise<void> {
    const isStdin = opts.file === '-';
    const flags = effectiveRuntimeFlags(opts.kernel, opts.flags);
    const explicitExt = sourceExtension(flags.ext);
    const sourceLang = explicitExt ?? (opts.config?.bun ? 'tsx' : 'ts');
    applyLocationFlag(flags);
    const { entry, dir } = isStdin
        ? { entry: joinPaths(os.cwd, opts.config?.bun ? '[stdin]' : `$deno$stdin.${sourceLang}`), dir: os.cwd }
        : canonicalEntryAndDir(opts.file);
    const entryPath = schemeId(entry) === 'file' ? fileUrlToPath(entry) : entry;
    const isPack = !isStdin && extname(entryPath).toLowerCase() === '.jspack';
    // Packs contain their own graph and must not inherit project settings.
    const configPath = opts.configPath ?? (typeof flags.config === 'string' ? resolvePath(flags.config) : undefined);
    const fileCfg = isPack ? opts.config : projectConfig(dir, flags, opts.config, configPath);
    const cliCfg  = flagsToConfig(flags);
    cliCfg.ignoreScripts = true;

    const cfg: Partial<ConfigOptions> = {
        ...fileCfg,
        ...opts.kernel.config,
        ...cliCfg,
    };
    // Packs have no project lockfile to update.
    if (isPack) cfg.disableLock = true;

    let session: KernelRuntime | undefined;
    try {
        const pack = isPack ? PackSession.open(entryPath) : undefined;
        const packedConditions = pack && bunPackConditions(pack.manifest.entry);
        if (packedConditions) {
            cfg.bun = true;
            cfg.conditions ??= packedConditions;
        }
        const kernel = packedConditions ? { ...opts.kernel, preloads: opts.kernel.cliPreloads } : opts.kernel;
        session = await openKernelRuntime(kernel, entry, cfg, dir);
        const { application } = session;
        const { runtime, resolver } = application;
        const asMain = !opts.test || !!opts.config?.bun;
        const handleEntry = opts.onEvaluated ?? (cfg.bun && !opts.test ? createBunEntryHandler() : undefined);
        const parent = `${os.cwd}/<entry>`;
        pack?.install(resolver);
        const main = pack && packedConditions ? await runtime.resolveAsync(BUN_PACK_MAIN, pack.manifest.entry, {
            operation: ModuleOperation.DynamicImport,
        }) : undefined;
        publishChannel(CHANNEL_MAIN_SCRIPT, entryUrl(main?.specPath ?? pack?.manifest.entry ?? entry));
        if (main && asMain) runtime.setEntry(main);
        const rawArgs = cfg.bun && !isStdin && isAbsolute(entryPath)
            ? { ...opts.rawArgs, entry: toHostPath(entryPath) } : opts.rawArgs;
        await session.initialize(rawArgs);
        if (!isPack && (flags['precache'] || flags['reload'])) {
            try {
                await new CacheWorkflow(application).scan([entry], dir);
            } catch (e) {
                console.error(formatError(e, 'pre-caching'));
            }
        }

        let namespace: Record<string, unknown>;
        if (pack) {
            const preparedAt = Date.now();
            const start = await runtime.resolveAsync(pack.manifest.entry, parent);
            if (asMain && !main) runtime.setEntry(start);
            namespace = await runtime.evaluate(start);
            if (main) namespace = await runtime.evaluate(main);
            log.debug('pack', () => `prepare=${pack.stats.totalMs}ms evaluate=${Date.now() - preparedAt}ms`);
        } else {
            const resolved = isStdin ? { entry, npmBin: false } : resolveNpmRunEntry(application, entry, dir);
            const runEntry = resolved.entry;
            const npmBinSourceEntry = resolved.npmBin && extname(runEntry) === '';
            if (isStdin) {
                const source = await readStdinSource();
                const options = { lang: sourceLang, localPath: runEntry };
                namespace = asMain
                    ? await runtime.evaluateSourceEntry(source, toFileUrl(runEntry), options)
                    : await runtime.evaluateSource(source, toFileUrl(runEntry), options);
            } else {
                let location = await runtime.resolveAsync(runEntry, parent, resolved.npmBin ? undefined : {
                    mapDefaultLocation(location) {
                        const lang = entrySourceLanguage(location, application.config);
                        return lang === undefined ? location : { ...location, payloadKind: PayloadKind.JavaScript, lang };
                    },
                });
                const lang = resolved.npmBin ? npmBinSourceEntry ? 'js' : undefined : explicitExt;
                if (lang !== undefined) location = { ...location, payloadKind: PayloadKind.JavaScript, lang };
                if (asMain) runtime.setEntry(location);
                namespace = await runtime.evaluate(location);
            }
        }
        // Native EV_LOAD covers the C bootstrap rather than the user entry.
        // Dispatch after successful evaluation; this is idempotent for cno test.
        await handleEntry?.(namespace);
        dispatchLoadEvent();
        resolver.flushLock();
    } catch (e) {
        if (e instanceof CliCommandError) throw e;
        throw new CliCommandError(e, entry);
    } finally {
        // Once the entry has settled, the inspector alone must not pin the loop.
        session?.finish();
    }
}
