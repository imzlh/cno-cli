import {
    basename, dirname, extname, joinPaths, normalizePath, pathRoot, toPosixPath, readText, stripJsonc, safeParse,
    errMsg, matchLatestVersion, latestVersion, compareVersions, log, findLocalBin, isWindows, hashString,
    isValidNpmPackageName, isOpaqueNpmDependencyRange, npmDepTarget,
} from '../../cts/src/utils';
import {
    inspectBinScript, JS_ENTRY_EXT, nodeCommandArgv, scanShellCommand, resolveWinBinEntry, resolveUnixBinScript,
    taskBinPaths, type CommandSegment,
} from './shell';
import { expandTaskCommand, expandRedirectTarget, parseTaskScript, type TaskCommand, type TaskPipeline } from './task-shell';
import { applyShellBuiltin, shellBuiltinNeedsShell, type ShellSession } from './shell-session';
import { findProjectRoot, PACKAGE_MANIFESTS } from '../../cts/src/config';
import { LockStore } from '../../cts/src/lock';
import { supportsOptionalPackage } from '../../cts/src/resolve/dependencies';
import { registryStoreVersions, type StoreListings } from '../../cts/src/resolve/npm-store';
import { getBinMap, getLookupBinMap, readPkgFresh, resolvePackageBinPath } from '../../cts/src/resolve/pkg';
import { readEnv } from '../../cts/src/utils/env';
import type { BunfigRunOptions } from '../bunfig';
import { tokenizeOptions } from '../cli';
import { readProjectManifest } from '../loader/project-manifest';

const os = import.meta.use('os');
const console = import.meta.use('console');
const fs = import.meta.use('fs');
const asyncfs = import.meta.use('asyncfs');
const process = import.meta.use('process');
const signals = import.meta.use('signals');
const engine = import.meta.use('engine');
const { errno } = import.meta.use('error');
import.meta.use('streams');     // prerequires

const taskTerminalSignalNames = [
    'SIGINT', 'SIGQUIT', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU',
] as const;

export enum ChildSignalMode {
    Task,
    Passthrough,
}

interface TaskPackageMetadata {
    path: string;
    name?: string;
    version?: string;
    config?: unknown;
}

// deno.json task schema

type TaskDef = string | {
    command: string;
    description?: string;
    dependencies?: string[];
    env?: Record<string, string>;
};

type TaskSource = 'package' | 'deno';

interface TaskConfigFile {
    tasks?: Record<string, TaskDef>;
    scripts?: Record<string, string>;
    name?: unknown;
    version?: unknown;
    config?: unknown;
}

interface LoadTasksOptions {
    forwardedArgs?: string[];
    configPath?: string;
    cacheDir?: string;
    runCwd?: string;
    initCwd?: string;
    bun?: BunfigRunOptions;
}

interface TaskRunnerOptions extends LoadTasksOptions {
    taskSources?: Record<string, TaskSource>;
    packageMetadata?: TaskPackageMetadata;
}

// Bin resolver — resolves command names to executable paths

export interface ResolvedBin {
    /** Absolute path to the JS entry file (runnable by cts directly) */
    entry: string;
    /** Original bin path (.cmd, shell wrapper, etc.) before resolution */
    binPath: string;
    /** True if we had to fall back to cmd.exe / sh because the wrapper couldn't be parsed */
    fallback: boolean;
    bun?: boolean;
    /** Short explanation useful for debugging resolver decisions */
    reason?: string;
}

export function binRunArgv(
    bin: ResolvedBin,
    args: string[],
    forwardedArgs: string[],
    forceBun = false,
    runOptions: string[] = [],
): string[] {
    const defaults = extname(bin.entry) === '' ? ['--ext=js'] : [];
    const bun = forceBun || bin.bun;
    const prefix = bun ? [...bunRuntimeArgs(forwardedArgs), 'bun'] : forwardedArgs;
    const options = bun ? bunRuntimeArgs(runOptions) : runOptions;
    return [os.exePath, ...defaults, ...prefix, 'run', ...options, bin.entry, ...args];
}

export class BinResolver {
    private readonly cacheDir?: string;
    private readonly bun: boolean;

    constructor(private lockStore?: LockStore, opts: { cacheDir?: string; bun?: boolean } = {}) {
        this.cacheDir = opts.cacheDir;
        this.bun = opts.bun === true;
    }

    /** Bin → JS entry; opts.global uses only ~/.cts/npm (no cwd). */
    resolve(name: string, cwd: string, opts?: { global?: boolean; literal?: boolean }): ResolvedBin | null {
        if (name.startsWith('npm:')) return this.resolveNpmSpecifierBin(name);
        if (!isSafeBinCommandName(name, this.bun && !opts?.global && opts?.literal === true)) return null;

        if (opts?.global) {
            return this.resolveNpmSpecifierBin(`npm:${name}`)
                ?? this.resolveCachedGlobalBin(name);
        }

        // 1. Local node_modules/.bin
        const local = findLocalBin(name, cwd);
        if (local) return this.resolveEntry(local);

        const project = this.bun ? findProjectRoot(cwd, PACKAGE_MANIFESTS) : undefined;
        if (project && readProjectManifest(project).storeRoot) return null;

        // 2. Lock bin index
        const lockPath = this.lockStore?.getBin(name);
        if (lockPath) return this.resolveEntry(lockPath.path);

        // 3. Cache fallback from direct project deps/devDeps when node_modules is absent.
        const cached = this.resolveCachedProjectBin(name, this.bun ? project : findProjectRoot(cwd, PACKAGE_MANIFESTS));
        if (cached) return this.resolveEntry(cached);

        return null;
    }

    explain(name: string): string | null {
        const parsed = parseNpmExecSpec(name);
        if (!parsed) return `Invalid npm executable specifier '${name}'.`;

        const cacheDir = resolveCacheDir(this.cacheDir);
        const installedDir = findCachedPackageDir(cacheDir, parsed.name, parsed.version);
        if (!installedDir) {
            return `Package '${parsed.name}@${parsed.version}' was not found in the CTS cache. ` +
                `cno exec only uses '${cacheDir}/npm'.`;
        }

        const pkg = readPkgFresh(installedDir);
        if (!pkg) return `Package '${parsed.name}' is cached, but its package.json could not be read.`;
        const binMap = getLookupBinMap(pkg);
        const bins = Object.keys(binMap);
        const version = String(pkg.version ?? parsed.version);
        if (!bins.length) {
            return `Package '${pkg.name ?? parsed.name}@${version}' has no executable entry. use cno run for a source file or add a bin entry.`;
        }
        if (parsed.binName && !binMap[parsed.binName]) {
            return `Package '${pkg.name ?? parsed.name}@${version}' does not expose bin '${parsed.binName}'. ` +
                `Available bins: ${bins.join(', ')}.`;
        }
        if (!parsed.binName && !defaultBinName(pkg.name ?? parsed.name, binMap)) {
            return `Package '${pkg.name ?? parsed.name}@${version}' exposes multiple bins: ${bins.join(', ')}. ` +
                'Specify one as npm:<package>/<bin>.';
        }
        return `Package '${pkg.name ?? parsed.name}@${version}' declares a bin, but its target file is missing from the CTS cache.`;
    }

    npmPackageSpecifier(name: string): string | null {
        const parsed = parseNpmExecCommand(name);
        if (!parsed) return null;
        return `npm:${parsed.name}@${parsed.version}`;
    }

    resolveInstalledPackageBin(spec: string, cwd: string): ResolvedBin | null {
        const parsed = parseNpmExecSpec(spec, false);
        if (!parsed) return null;
        let dir = toPosixPath(cwd);
        const root = pathRoot(dir);
        for (;;) {
            const installedDir = joinPaths(dir, 'node_modules', parsed.name);
            const pkg = readPkgFresh(installedDir);
            if (pkg) return this.resolvePackageEntry(parsed, installedDir, pkg);
            const parent = dirname(dir);
            if (dir === root || parent === dir) return null;
            dir = parent;
        }
    }

    private resolveNpmSpecifierBin(spec: string): ResolvedBin | null {
        const parsed = parseNpmExecSpec(spec);
        if (!parsed) return null;

        const installedDir = findCachedPackageDir(resolveCacheDir(this.cacheDir), parsed.name, parsed.version);
        return installedDir ? this.resolvePackageEntry(parsed, installedDir) : null;
    }

    resolvePackageEntry(parsed: NpmExecSpec, installedDir: string, pkg = readPkgFresh(installedDir)): ResolvedBin | null {
        if (!pkg) return null;
        const binMap = getLookupBinMap(pkg);
        const binName = parsed.binName ?? defaultBinName(pkg.name ?? parsed.name, binMap);
        if (!binName) return null;

        const relPath = binMap[binName];
        if (!relPath) return null;

        const absPath = resolvePackageBinPath(installedDir, relPath);
        return absPath ? this.resolveEntry(absPath) : null;
    }

    private resolveCachedProjectBin(name: string, pkgDir?: string): string | null {
        if (!pkgDir) return null;
        const pkg = readPkgFresh(pkgDir);
        if (!pkg) return null;

        const cacheDir = resolveCacheDir(this.cacheDir);
        const listings: StoreListings = new Map();
        const groups = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies];
        for (const directOnly of [true, false]) {
            for (const deps of groups) {
                if (!deps) continue;
                for (const key of directOnly ? [name] : Object.keys(deps)) {
                    if (!directOnly && key === name) continue;
                    const range = deps[key];
                    if (typeof range !== 'string' || !range) continue;
                    const target = npmDepTarget(key, range);
                    const dir = findCachedPackageDir(cacheDir, target.name, target.range, listings);
                    if (!dir) continue;
                    const manifest = readPkgFresh(dir);
                    if (!manifest || (this.bun && deps === pkg.optionalDependencies && !supportsOptionalPackage(target.name, manifest))) continue;
                    const entry = getLookupBinMap(manifest)[name];
                    const path = entry && resolvePackageBinPath(dir, entry);
                    if (path) return path;
                }
            }
        }
        return null;
    }

    resolveCachedGlobalBin(name: string): ResolvedBin | null {
        const npmDir = joinPaths(resolveCacheDir(this.cacheDir), 'npm');
        let bestVersion: string | undefined;
        let bestPath: string | undefined;
        const consider = (dir: string) => {
            const pkg = readPkgFresh(dir);
            if (!pkg?.bin) return;
            const target = getBinMap(pkg)[name];
            if (!target) return;
            const version = String(pkg.version ?? '0.0.0');
            if (bestVersion !== undefined && compareVersions(version, bestVersion) < 0) return;
            const entry = resolvePackageBinPath(dir, target);
            if (!entry) return;
            bestPath = entry;
            bestVersion = version;
        };

        let entries: string[];
        try {
            entries = fs.readdir(npmDir);
        } catch {
            return null;
        }
        for (const entry of entries) {
            const dir = joinPaths(npmDir, entry);
            if (!entry.startsWith('@')) {
                consider(dir);
                continue;
            }
            let scoped: string[];
            try {
                scoped = fs.readdir(dir);
            } catch {
                continue;
            }
            for (const child of scoped) consider(joinPaths(dir, child));
        }
        return bestPath ? this.resolveEntry(bestPath) : null;
    }

    /** Unwrap .cmd/sh bin to JS entry; else run via shell. */
    resolveEntry(binPath: string): ResolvedBin {
        // Symlinked bins (soft store / node_modules/.bin → ~/.cts/npm/…) must
        // resolve relative requires against the real package dir, not the link.
        const realBin = realpathQuiet(binPath);
        const isNodeModulesBin = toPosixPath(binPath).includes('/node_modules/.bin/');

        if (/\.(?:cmd|bat)$/i.test(realBin)) {
            const entry = resolveWinBinEntry(realBin);
            const script = entry && inspectBinScript(realpathQuiet(entry));
            if (script) return { ...script, binPath, fallback: false, reason: 'win-cmd-entry' };
            return { entry: realBin, binPath, fallback: true, reason: 'unparsed-win-cmd' };
        }
        const jsExtension = JS_ENTRY_EXT.test(realBin);
        const script = !isNodeModulesBin && jsExtension
            ? inspectBinScript(realBin) : resolveUnixBinScript(binPath, jsExtension);
        if (script) {
            const reason = isNodeModulesBin ? (isWindows ? 'win-posix-shim-entry' : 'unix-shim-entry')
                : jsExtension ? 'direct-js' : 'direct-shebang';
            return { ...script, entry: realpathQuiet(script.entry), binPath, fallback: false, reason };
        }
        if (isNodeModulesBin && !isWindows) {
            return { entry: binPath, binPath, fallback: true, reason: 'unparsed-unix-shim' };
        }

        // Unknown — run as-is, likely will fallback to cmd.exe or chmod
        return { entry: realBin, binPath, fallback: true, reason: 'unknown-non-js' };
    }
}

function realpathQuiet(path: string): string {
    try {
        return toPosixPath(fs.realpath(path));
    } catch { /* keep original */ }
    return toPosixPath(path);
}

interface NpmExecSpec {
    name: string;
    version: string;
    binName?: string;
}

export function parseNpmExecCommand(name: string): NpmExecSpec | null {
    if (!name.startsWith('npm:') && !isSafeBinCommandName(name)) return null;
    return parseNpmExecSpec(name);
}

function parseNpmExecSpec(raw: string, allowVersion = true): NpmExecSpec | null {
    let rest = raw.startsWith('npm:') ? raw.slice(4) : raw;
    while (rest.startsWith('/')) rest = rest.slice(1);
    if (!rest) return null;

    let packageOffset = 0;
    if (rest.startsWith('@')) {
        const scopeEnd = rest.indexOf('/');
        if (scopeEnd <= 1) return null;
        packageOffset = scopeEnd + 1;
    }
    const at = rest.indexOf('@', packageOffset);
    const slash = rest.indexOf('/', packageOffset);
    let name = rest;
    let version = 'latest';
    let binName: string | undefined;
    if (at !== -1 && (slash === -1 || at < slash)) {
        if (!allowVersion) return null;
        name = rest.slice(0, at);
        const after = rest.slice(at + 1);
        const binStart = after.indexOf('/');
        version = binStart === -1 ? after : after.slice(0, binStart);
        binName = binStart === -1 ? undefined : after.slice(binStart + 1);
    } else if (slash !== -1) {
        name = rest.slice(0, slash);
        binName = rest.slice(slash + 1);
    }

    if (!name || !version || binName === '' || !isValidNpmPackageName(name) ||
        version.includes('\\') || version.includes('\0') || version.includes(':') ||
        (binName !== undefined && !isNpmSpecBinName(binName))) return null;
    return { name, version, binName };
}

function defaultBinName(pkgName: string, binMap: Record<string, string>): string | null {
    if (pkgName && binMap[pkgName]) return pkgName;
    const base = basename(pkgName);
    if (binMap[base]) return base;
    let onlyName: string | null = null;
    for (const name in binMap) {
        if (onlyName !== null) return null;
        onlyName = name;
    }
    return onlyName;
}

/**
 * A bare command name typed by the user (`cno exec foo`). It is looked up on the
 * filesystem via findLocalBin()/lock index, so path-ish characters are rejected.
 */
export function isSafeBinCommandName(name: string, literal = false): boolean {
    return !!name && !name.startsWith('-') && !name.includes('/') && !name.includes('\\') && !name.includes('\0') &&
        (literal ? name !== '.' && name !== '..' && (!isWindows || !name.includes(':'))
            : !name.startsWith('.') && !name.includes(':'));
}

/**
 * The `<bin>` half of `npm:pkg@ver/<bin>`: only a key in the package's own bin map,
 * never a path. '/' stays rejected (subpath), ':' (scheme collision).
 */
function isNpmSpecBinName(name: string): boolean {
    return !!name && name !== '.' && name !== '..' && !name.includes('/') &&
        !name.includes('\0') && !name.includes(':');
}

function resolveCacheDir(override?: string): string {
    if (override) return toPosixPath(override);
    const envDir = readEnv('CTS_CACHE_DIR');
    if (envDir) return toPosixPath(envDir);
    const home = toPosixPath(String(os.homeDir || (isWindows ? readEnv('USERPROFILE') : readEnv('HOME')) || '/root'));
    return joinPaths(home, '.cts');
}

/** Warm pin written by NpmHandler for opaque URL/github installs. */
function readUrlRangePin(npmDir: string, name: string, url: string): string | null {
    try {
        const path = joinPaths(npmDir, '.url-pins', `${hashString(`${name}\0${url}`)}.txt`);
        const text = readText(path).trim();
        return text || null;
    } catch {
        return null;
    }
}

export function findCachedPackageDir(cacheDir: string, pkgName: string, range: string, listings?: StoreListings): string | null {
    if (!isValidNpmPackageName(pkgName)) return null;
    const npmDir = joinPaths(cacheDir, 'npm');
    const opaque = isOpaqueNpmDependencyRange(range);
    const exact = opaque ? readUrlRangePin(npmDir, pkgName, range) : range;
    if (exact === null) return null;
    const prefix = joinPaths(npmDir, pkgName) + '@';
    const exactDir = prefix + exact;
    if (fs.exists(joinPaths(exactDir, 'package.json'))) return exactDir;
    if (opaque) return null;

    const versions = registryStoreVersions(npmDir, pkgName, listings ?? new Map());
    const select = !range || range === 'latest' || range === '*' ? latestVersion : matchLatestVersion;
    const best = select(versions, range);
    if (!best) return null;
    if (fs.exists(joinPaths(prefix + best, 'package.json'))) return prefix + best;

    const installed = versions.filter(version => version !== best && fs.exists(joinPaths(prefix + version, 'package.json')));
    const fallback = select(installed, range);
    return fallback ? prefix + fallback : null;
}

// All deno-specific flags that have no cts equivalent are dropped.

// Flags that consume the next token as a value (mandatory value)
const DENO_VALUE_FLAGS = new Set([
    '--config', '-c', '--import-map',
    '--cert', '--seed', '--v8-flags',
    '--location', '--log-level', '--watch-exclude',
]);

const DENO_IGNORED_FLAGS = new Set([
    '--reload', '-r', '--inspect', '--inspect-brk', '--inspect-wait',
    '--node-modules-dir', '--vendor', '--env-file', '--lock',
    '-A',
    '--no-check', '--check', '--no-lock', '--no-npm', '--no-remote',
    '--quiet', '-q', '--watch', '--lock-write',
    '--frozen',
]);

/** After `deno run`: [entry, ...args] with deno flags stripped. */
function stripDenoRunFlags(tokens: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === undefined) break;
        if (!token.startsWith('-')) {
            out.push(...tokens.slice(i));
            break;
        }
        const equals = token.indexOf('=');
        const flag = equals !== -1 ? token.slice(0, equals) : token;
        if (DENO_VALUE_FLAGS.has(flag)) {
            if (equals === -1) i++;
        } else if (!DENO_IGNORED_FLAGS.has(flag)
                && !/^--unstable(-|$)/.test(flag)
                && !/^--allow-/.test(flag)
                && !/^--deny-/.test(flag)) {
            out.push(token);
        }
    }
    return out;
}

function hasShellOnlySyntax(segments: CommandSegment[], env: Record<string, string>): boolean {
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg) continue;
        if (seg.op && seg.op !== '&&' && seg.op !== '||' && seg.op !== ';') return true;
        if (i === segments.length - 1 && seg.op && seg.op !== ';') return true;

        if (!seg.bin || seg.bin.includes('=') || shellBuiltinNeedsShell(seg.bin, seg.args, env)) return true;
    }
    return false;
}

function quoteShellArg(arg: string, force = false): string {
    if (!arg) return isWindows ? '""' : "''";
    if (!force && /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
    if (isWindows) return `"${arg.replace(/(["^%])/g, '^$1')}"`;
    return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function shellCommand(script: string, extraArgs: string[]): string {
    if (!extraArgs.length) return script;
    return `${script} ${joinQuotedArgs(extraArgs)}`;
}

export function taskShellEnv(env: Record<string, string>, cwd: string): Record<string, string> {
    const merged: Record<string, string> = Object.assign(Object.create(null), os.environ(), env);
    let pathKey = 'PATH';
    if (isWindows) {
        pathKey = 'Path';
        for (const key in merged) {
            if (key.toLowerCase() === 'path') {
                pathKey = key;
                break;
            }
        }
    }
    const sep = isWindows ? ';' : ':';
    // Project bins before inherited PATH, like npm. `node`/`deno` must not be
    // PATH links: that dir is also used for Windows DLL search.
    const pathPrefix = taskBinPaths(cwd).join(sep);
    const current = merged[pathKey] ?? '';
    merged.PWD = cwd;
    merged[pathKey] = current ? `${pathPrefix}${sep}${current}` : pathPrefix;
    return merged;
}

function bunRuntimeArgs(forwardedArgs: string[]): string[] {
    if (!forwardedArgs.some(token => token === '--config' || token.startsWith('--config='))) return forwardedArgs;
    return tokenizeOptions(forwardedArgs).flatMap(option => option.name === 'config' ? [] : option.tokens);
}

export function taskShellArgv(script: string, forwardedArgs: string[] = [], bun?: BunfigRunOptions): string[] {
    if (isWindows) return [readEnv('ComSpec') ?? readEnv('COMSPEC') ?? 'cmd.exe', '/c', script];
    // Keep the foreground shell alive until the leaf decides whether a
    // terminal signal was handled or should become exit 128 + signal.
    const signalNumbers = availableTaskSignalNumbers(taskTerminalSignalNames);
    const trapSignals = signalNumbers.length ? signalNumbers.join(' ') : 'INT QUIT TSTP';
    const invoke = joinQuotedArgs([os.exePath, ...forwardedArgs]);
    const node = bun?.bun ? 'bun' : invoke;
    return ['sh', '-c', `trap ':' ${trapSignals}\nnode() { ${node} "$@"; }\ndeno() { ${invoke} "$@"; }\n${script}`];
}

async function runSystemShell(script: string, session: ShellSession, forwardedArgs: string[], bun?: BunfigRunOptions): Promise<number> {
    const argv = taskShellArgv(script, forwardedArgs, bun);
    if (!bun || isWindows) return rawExec(argv, session.env, session.cwd);

    const dir = await asyncfs.makeTempDir(joinPaths(os.tmpDir, 'cno-bun-run-XXXXXX'));
    const names = bun.bun ? ['bun', 'bunx', 'node'] : ['bun', 'bunx'];
    try {
        const invoke = joinQuotedArgs([os.exePath, ...bunRuntimeArgs(forwardedArgs), 'bun']);
        for (const name of names) {
            const shim = `#!/bin/sh\nexec ${invoke}${name === 'bunx' ? ' x' : ''} "$@"\n`;
            fs.writeFile(joinPaths(dir, name), engine.encodeString(shim), 0o700);
        }
        const env = { ...session.env, PATH: dir + ':' + session.env.PATH };
        return await rawExec(argv, env, session.cwd);
    } finally {
        for (const name of names) {
            try { fs.unlink(joinPaths(dir, name)); } catch {}
        }
        try { fs.rmdir(dir); } catch (error) {
            log.warn('task', () => `Bun PATH cleanup failed: ${errMsg(error)}`);
        }
    }
}

interface InternalTaskCommand {
    result: number | Promise<number>;
    child?: CModuleProcess.ChildProcess;
    termSignal?: CModuleSignals.Signal | null;
    stdin?: CModuleProcess.Pipe;
    stdout?: CModuleProcess.Pipe | Uint8Array;
    upstream?: CModuleProcess.Pipe;
    exited: boolean;
}

function taskRedirectPath(cwd: string, target: string): string {
    if (target.startsWith('/') || target.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(target)) {
        return normalizePath(target);
    }
    return joinPaths(cwd, target);
}

function openTaskRedirect(command: TaskCommand, session: ShellSession): number | undefined {
    if (!command.redirect) return undefined;
    const target = expandRedirectTarget(command.redirect, session.env);
    if (target === null) throw new Error('Ambiguous redirect target');
    const flags = fs.OPEN_WRONLY | fs.OPEN_CREAT |
        (command.redirect.op === '>>' ? fs.OPEN_APPEND : fs.OPEN_TRUNC);
    return fs.open(taskRedirectPath(session.cwd, target), flags, 0o666);
}

function runtimeTaskArgv(bin: string, args: string[], forwardedArgs: string[], bun?: BunfigRunOptions): string[] | null {
    if (bin === 'node') return nodeCommandArgv(args, os.exePath, bun?.bun ? [...bunRuntimeArgs(forwardedArgs), 'bun'] : forwardedArgs);
    if (bin === 'bun') return [os.exePath, ...bunRuntimeArgs(forwardedArgs), 'bun', ...args];
    if (bin === 'bunx') return [os.exePath, ...bunRuntimeArgs(forwardedArgs), 'bun', 'x', ...args];
    if (bin === 'deno' && args[0] === 'run') {
        return [os.exePath, ...forwardedArgs, 'run', ...stripDenoRunFlags(args.slice(1))];
    }
    if (bin === 'deno' || bin === 'cno') return [os.exePath, ...forwardedArgs, ...args];
    return null;
}

function resolveInternalTaskArgv(
    argv: string[],
    resolver: BinResolver,
    session: ShellSession,
    forwardedArgs: string[],
    bun?: BunfigRunOptions,
): string[] {
    const bin = argv[0] ?? '';
    const args = argv.slice(1);
    const runtime = runtimeTaskArgv(bin, args, forwardedArgs, bun);
    if (runtime) return runtime;
    const resolved = resolver.resolve(bin, session.cwd);
    if (!resolved) return argv;
    if (resolved.fallback) {
        return isWindows
            ? [readEnv('ComSpec') ?? readEnv('COMSPEC') ?? 'cmd.exe', '/d', '/s', '/c', resolved.binPath, ...args]
            : [resolved.binPath, ...args];
    }
    return binRunArgv(resolved, args, [`--lock-dir=${session.cwd}`, ...forwardedArgs], bun?.bun);
}

function taskEchoOutput(argv: readonly string[], bun: boolean): Uint8Array {
    let start = 1;
    let newline = true;
    let escapes = false;
    if (bun) {
        for (; start < argv.length; start++) {
            const argument = argv[start]!;
            if (argument.length < 2 || argument[0] !== '-') break;
            let nextNewline: boolean = newline;
            let nextEscapes: boolean = escapes;
            let index = 1;
            for (; index < argument.length; index++) {
                const option = argument[index];
                if (option === 'n') nextNewline = false;
                else if (option === 'e' || option === 'E') nextEscapes = option === 'e';
                else break;
            }
            if (index !== argument.length) break;
            newline = nextNewline;
            escapes = nextEscapes;
        }
    } else if (argv[1] === '-n') {
        start = 2;
        newline = false;
    }
    let text = argv.slice(start).join(' ');
    const last = argv[argv.length - 1];
    if (bun && !escapes && last?.endsWith('\n')) {
        const minimum = text.length - last.length + 1;
        let end = text.length - 1;
        while (end > minimum && text.charCodeAt(end - 1) === 10) end--;
        text = text.slice(0, end);
        newline = true;
    }
    const output = engine.encodeString(text + (newline ? '\n' : ''));
    if (!escapes) return output;
    let written = output.indexOf(92);
    if (written < 0) return output;
    for (let read = written; read < output.length; read++) {
        let value = output[read]!;
        if (value === 92 && read + 1 < output.length) {
            const escaped = output[++read]!;
            switch (escaped) {
                case 97: value = 7; break;
                case 98: value = 8; break;
                case 99: return output.subarray(0, written);
                case 101:
                case 69: value = 27; break;
                case 102: value = 12; break;
                case 110: value = 10; break;
                case 114: value = 13; break;
                case 116: value = 9; break;
                case 118: value = 11; break;
                case 92: value = 92; break;
                case 48:
                case 120: {
                    const radix = escaped === 48 ? 8 : 16;
                    const limit = escaped === 48 ? 3 : 2;
                    let digits = 0;
                    value = 0;
                    for (; digits < limit && read + 1 < output.length; digits++) {
                        const next = output[read + 1]!;
                        const lower = next | 32;
                        const digit = next >= 48 && next <= 57 ? next - 48 :
                            lower >= 97 && lower <= 102 ? lower - 87 : -1;
                        if (digit < 0 || digit >= radix) break;
                        value = value * radix + digit;
                        read++;
                    }
                    if (escaped === 120 && digits === 0) {
                        output[written++] = 92;
                        value = escaped;
                    }
                    break;
                }
                default:
                    output[written++] = 92;
                    value = escaped;
            }
        }
        output[written++] = value;
    }
    return output.subarray(0, written);
}

function runInternalTaskBuiltin(
    argv: string[],
    session: ShellSession,
    bun = false,
): { code: number; output?: Uint8Array } | null {
    const bin = argv[0];
    if (bun && bin === 'export') {
        for (let index = 1; index < argv.length; index++) {
            const argument = argv[index]!;
            const equals = argument.indexOf('=');
            const name = equals < 0 ? argument : argument.slice(0, equals);
            if (name) session.env[name] = equals < 0 ? '' : argument.slice(equals + 1);
        }
        return { code: 0 };
    }
    const code = applyShellBuiltin(argv, session, { bun });
    if (code !== null) return { code };
    if (bin === 'pwd') {
        if (bun && argv.length > 1) {
            console.error('pwd: too many arguments');
            return { code: 1 };
        }
        return { code: 0, output: engine.encodeString(session.cwd + '\n') };
    }
    if (bin === 'echo') {
        return { code: 0, output: taskEchoOutput(argv, bun) };
    }
    return null;
}

function startInternalTaskCommand(
    command: TaskCommand,
    pipedInput: boolean,
    capture: boolean,
    session: ShellSession,
    resolver: BinResolver,
    forwardedArgs: string[],
    bun?: BunfigRunOptions,
    beforeSpawn?: () => void,
): InternalTaskCommand {
    const { assignments, argv, assignmentOnly } = expandTaskCommand(command, session.env, !!bun);
    const stage: InternalTaskCommand = { result: 1, exited: false };
    try {
        const redirectFd = openTaskRedirect(command, session);
        try {
            if (argv.length === 0) {
                if (assignmentOnly) Object.assign(session.env, assignments);
                stage.result = 0;
                return stage;
            }

            const captureOutput = capture && redirectFd === undefined;
            const builtin = runInternalTaskBuiltin(argv, session, !!bun);
            if (builtin) {
                if (captureOutput) stage.stdout = builtin.output;
                else if (builtin.output?.byteLength) fs.write(redirectFd ?? os.STDOUT_FILENO, builtin.output);
                stage.result = builtin.code;
                return stage;
            }

            const childEnv = { ...session.env, ...assignments };
            const concrete = resolveInternalTaskArgv(argv, resolver, session, forwardedArgs, bun);
            beforeSpawn?.();
            const child = process.spawn(concrete, {
                stdin: pipedInput ? 'pipe' : 'inherit',
                stdout: captureOutput ? 'pipe' : redirectFd ?? 'inherit',
                stderr: 'inherit',
                env: childEnv,
                cwd: session.cwd,
            });
            stage.child = child;
            if (pipedInput) stage.stdin = child.stdin;
            if (captureOutput) stage.stdout = child.stdout;
            stage.result = Promise.resolve().then(async () => {
                const info = await child.wait();
                stage.exited = true;
                stage.termSignal = info.term_signal;
                return taskExitCode(info);
            }).finally(() => {
                stage.stdin?.close();
                stage.upstream?.close();
            });
            return stage;
        } finally {
            if (redirectFd !== undefined) fs.close(redirectFd);
        }
    } catch (e) {
        const expanded = [...Object.entries(assignments).map(([name, value]) => name + '=' + value), ...argv];
        console.error(`[task] Command failed: ${expanded.join(' ') || '<redirection>'}\n  ${errMsg(e)}`);
        if (stage.child) stage.result = Promise.resolve(stage.result).then(() => 1);
        return stage;
    }
}

async function pumpTaskOutput(source: InternalTaskCommand['stdout'], target: InternalTaskCommand): Promise<void> {
    const sink = target.stdin!;
    try {
        if (source instanceof Uint8Array) {
            if (source.byteLength) await sink.write(source);
        } else if (source) {
            const buffer = new Uint8Array(64 * 1024);
            for (;;) {
                const count = await source.read(buffer);
                if (count === 0) break;
                await sink.write(buffer.subarray(0, count));
            }
        }
        if (!target.exited) await sink.shutdown();
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (!target.exited && code !== errno.EPIPE && code !== errno.ECONNRESET &&
            code !== errno.ENOTCONN && code !== errno.ESHUTDOWN) throw error;
    } finally {
        if (source && !(source instanceof Uint8Array)) source.close();
        sink.close();
    }
}

async function executeInternalTaskPipeline(
    pipeline: TaskPipeline,
    session: ShellSession,
    resolver: BinResolver,
    forwardedArgs: string[],
    bun?: BunfigRunOptions,
): Promise<number> {
    const stages: InternalTaskCommand[] = [];
    const pumps: Promise<void>[] = [];
    const reaping: Promise<unknown>[] = [];
    const isolatedStages = pipeline.commands.length > 1;
    let settled = false;
    let interrupted = false;
    let primaryExitCode: number | undefined;
    let closeSignals: ((code?: number) => void) | undefined;
    const beforeSpawn = bun ? () => {
        closeSignals ??= guardTaskSignals(['SIGINT'], () => { interrupted = true; });
    } : undefined;
    try {
        for (let i = 0; i < pipeline.commands.length; i++) {
            const capture = i + 1 < pipeline.commands.length;
            const stageSession: ShellSession = isolatedStages
                ? {
                    cwd: session.cwd,
                    env: Object.assign(Object.create(null), session.env),
                    status: session.status,
                    previousCwd: session.previousCwd,
                }
                : session;
            stages.push(startInternalTaskCommand(
                pipeline.commands[i]!, i > 0, capture, stageSession, resolver, forwardedArgs, bun, beforeSpawn,
            ));
        }
        for (let index = 1; index < stages.length; index++) {
            const source = stages[index - 1]!.stdout;
            const target = stages[index]!;
            if (source && !(source instanceof Uint8Array)) {
                if (target.stdin) target.upstream = source;
                else source.close();
            }
            if (target.stdin) pumps.push(pumpTaskOutput(source, target));
        }
        const [codes] = await Promise.all([Promise.all(stages.map(stage => stage.result)), ...pumps]);
        settled = true;
        session.status = codes[codes.length - 1] ?? 0;
        return primaryExitCode = isolatedStages ? session.status : session.exitCode ?? session.status;
    } catch (error) {
        console.error('[task] Pipeline failed: ' + errMsg(error));
        for (const stage of stages) {
            if (stage.exited) continue;
            try { stage.child?.kill(signals.signals.SIGKILL); } catch {}
            if (stage.child) reaping.push(Promise.resolve().then(() => stage.child!.wait()));
        }
        return primaryExitCode = session.status = 1;
    } finally {
        try {
            for (const stage of stages) {
                stage.stdin?.close();
                if (stage.stdout && !(stage.stdout instanceof Uint8Array)) stage.stdout.close();
            }
        } finally {
            try {
                if (!settled) await Promise.allSettled([...stages.map(stage => stage.result), ...pumps, ...reaping]);
            } finally {
                closeSignals?.(primaryExitCode);
            }
        }
        if (interrupted && stages[stages.length - 1]?.termSignal === signals.signals.SIGINT) {
            session.exitCode = 128 + signals.signals.SIGINT;
            process.kill(os.pid, signals.signals.SIGINT);
        }
    }
}

async function executeInternalTaskShell(
    pipelines: TaskPipeline[],
    envOverrides: Record<string, string>,
    cwd: string,
    resolver: BinResolver,
    forwardedArgs: string[],
    bun?: BunfigRunOptions,
): Promise<number> {
    const session: ShellSession = {
        cwd,
        env: taskShellEnv(envOverrides, cwd),
    };
    let code = 0;
    let previousOp: TaskPipeline['op'];
    for (const pipeline of pipelines) {
        const shouldRun = previousOp === undefined || previousOp === ';'
            || (previousOp === '&&' && code === 0)
            || (previousOp === '||' && code !== 0);
        if (shouldRun) code = await executeInternalTaskPipeline(pipeline, session, resolver, forwardedArgs, bun);
        if (session.exitCode !== undefined) return session.exitCode;
        previousOp = pipeline.op;
    }
    return code;
}

function availableTaskSignalNumbers(
    names: readonly string[],
): CModuleSignals.Signal[] {
    const numbers = new Set<CModuleSignals.Signal>();
    for (const name of names) {
        const signalNumber = signals.signals[name];
        if (typeof signalNumber === 'number') numbers.add(signalNumber);
    }
    return [...numbers];
}

function joinQuotedArgs(args: string[]): string {
    let out = '';
    for (let i = 0; i < args.length; i++) {
        if (i > 0) out += ' ';
        out += quoteShellArg(args[i] ?? '');
    }
    return out;
}

/** Run command string: deno run/task → cts; shell ops → shell; else BinResolver. */
async function execCommand(
    cmd: string,
    env: Record<string, string>,
    cwd: string,
    extraArgs: string[],
    resolver: BinResolver,
    forwardedArgs: string[] = [],
    bun?: BunfigRunOptions,
): Promise<number> {
    const fullScript = isWindows || bun?.shell === 'bun' ? shellCommand(cmd, extraArgs) : undefined;
    // cmd.exe expands %NAME% even inside quotes. Our internal subset supports
    // the portable $NAME syntax only, so keep percent-based task scripts on
    // the real platform shell instead of treating the marker as plain text.
    const requiresWindowsShell = isWindows && (fullScript?.includes('%') ?? false);
    if (fullScript !== undefined && !requiresWindowsShell) {
        const internal = parseTaskScript(fullScript);
        if (internal) return executeInternalTaskShell(internal, env, cwd, resolver, forwardedArgs, bun);
    }
    const { segments, needsShell } = scanShellCommand(cmd);
    const session: ShellSession = { cwd, env: taskShellEnv(env, cwd) };
    const last = segments[segments.length - 1];
    if (last) last.args.push(...extraArgs);
    if (needsShell || requiresWindowsShell || hasShellOnlySyntax(segments, session.env)) {
        return runSystemShell(fullScript ?? shellCommand(cmd, extraArgs), session, forwardedArgs, bun);
    }
    if (!segments.length) return 0;

    const executeSegment = async (seg: (typeof segments)[number]): Promise<number> => {
        const allArgs = seg.args;
        const applied = applyShellBuiltin([seg.bin, ...allArgs], session);
        if (applied !== null) return applied;
        const argv = runtimeTaskArgv(seg.bin, allArgs, forwardedArgs, bun);
        if (argv) {
            if (seg.bin === 'deno' && allArgs[0] === 'run' && argv.length === forwardedArgs.length + 2) {
                console.error('[task] `deno run` with no entry file');
                return 1;
            }
            return rawExec(argv, session.env, session.cwd);
        }

        const resolved = resolver.resolve(seg.bin, session.cwd);
        if (resolved) {
            log.debug('task', () => `exec bin: entry=${resolved.entry} binPath=${resolved.binPath} fallback=${resolved.fallback} reason=${resolved.reason ?? ''}`);
            if (resolved.fallback) {
                if (isWindows || resolved.binPath.toLowerCase().endsWith('.cmd') || resolved.binPath.toLowerCase().endsWith('.bat')) {
                    return rawExec(['cmd', '/c', resolved.binPath, ...allArgs], session.env, session.cwd);
                }
                try {
                    fs.chmod(resolved.binPath, 0o755);
                } catch {
                    // Fallback execution will surface real permission errors.
                }
                return rawExec([resolved.binPath, ...allArgs], session.env, session.cwd);
            }
            const binArgs = binRunArgv(resolved, allArgs, [`--lock-dir=${session.cwd}`, ...forwardedArgs], bun?.bun);
            return rawExec(binArgs, session.env, session.cwd);
        }

        const fallbackScript = segments.length === 1
            ? fullScript ?? shellCommand(cmd, extraArgs)
            : shellCommand(quoteShellArg(seg.bin, true), seg.args);
        return runSystemShell(fallbackScript, session, forwardedArgs, bun);
    };

    // Pipeline: && / || / ; on previous segment (unsupported ops already rejected).
    let prevCode = 0;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg) break;
        if (i > 0) {
            const previousOp = segments[i - 1]?.op;
            const shouldRun = previousOp === ';' ||
                (previousOp === '&&' && prevCode === 0) ||
                (previousOp === '||' && prevCode !== 0);
            if (!shouldRun) continue;
        }
        session.status = prevCode = await executeSegment(seg);
        if (session.exitCode !== undefined) return session.exitCode;
    }
    return prevCode;
}

async function rawExec(argv: string[], env: Record<string, string>, cwd: string): Promise<number> {
    try {
        return await runTaskChild(argv, env, cwd);
    } catch (e) {
        console.error(`[task] Failed to spawn: ${argv.join(' ')}\n  ${errMsg(e)}`);
        return 1;
    }
}

function appendPackageConfigEnv(out: Record<string, string>, key: string, value: unknown): void {
    if (value === null || value === undefined) {
        out[key] = '';
        return;
    }
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) appendPackageConfigEnv(out, `${key}_${i}`, value[i]);
        return;
    }
    if (typeof value === 'object') {
        for (const [child, childValue] of Object.entries(value as Record<string, unknown>)) {
            appendPackageConfigEnv(out, `${key}_${child}`, childValue);
        }
        return;
    }
    out[key] = String(value);
}

function packageTaskEnv(metadata: TaskPackageMetadata, name: string, command: string): Record<string, string> {
    const out: Record<string, string> = {
        npm_command: 'run-script',
        npm_execpath: os.exePath,
        npm_node_execpath: os.exePath,
        npm_lifecycle_event: name,
        npm_lifecycle_script: command,
        npm_package_json: metadata.path,
    };
    if (metadata.name !== undefined) out.npm_package_name = metadata.name;
    if (metadata.version !== undefined) out.npm_package_version = metadata.version;
    if (metadata.config !== undefined) appendPackageConfigEnv(out, 'npm_package_config', metadata.config);
    // Deno preserves an inherited user agent; provide a stable cno marker when absent.
    const inherited = os.environ().npm_config_user_agent;
    if (inherited === undefined) {
        let platform = 'unknown';
        let machine = 'unknown';
        try {
            const info = os.uname();
            platform = String(info.sysname).toLowerCase();
            machine = String(info.machine);
        } catch { /* keep conservative fallback */ }
        out.npm_config_user_agent = `cno/? npm/? cno/? ${platform} ${machine}`;
    }
    return out;
}

function taskExitCode(info: CModuleProcess.ExitInfo): number {
    if (info.term_signal === null) return info.exit_status;
    return 128 + info.term_signal;
}

function guardTaskSignals(
    names: readonly string[],
    onSignal: (signal: CModuleSignals.Signal) => void,
): (code?: number) => void {
    const guards: CModuleSignals.SignalHandler[] = [];
    for (const signalNumber of availableTaskSignalNumbers(names)) {
        try {
            guards.push(signals.signal(signalNumber, () => onSignal(signalNumber)));
        } catch {}
    }
    return code => {
        const errors: unknown[] = [];
        for (const guard of guards) {
            try { guard.close(); } catch (error) { errors.push(error); }
        }
        if (code === 0 && errors.length > 0) throw errors[0];
    };
}

export async function runTaskChild(
    argv: string[],
    env: Record<string, string>,
    cwd: string,
    signalMode = ChildSignalMode.Task,
): Promise<number> {
    const passthrough = signalMode === ChildSignalMode.Passthrough;
    const termSignal = signals.signals.SIGTERM;
    let primaryExitCode: number | undefined;
    let info: CModuleProcess.ExitInfo;
    let child: CModuleProcess.ChildProcess | undefined;
    const closeSignals = guardTaskSignals(
        passthrough ? ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'] : ['SIGTERM', ...taskTerminalSignalNames],
        signal => {
            if (passthrough || signal === termSignal) child?.kill(signal);
        },
    );

    try {
        child = process.spawn(argv, {
            stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
            env, cwd,
        });
        info = await child.wait();
        primaryExitCode = taskExitCode(info);
    } finally {
        closeSignals(primaryExitCode);
    }
    if (passthrough && !isWindows && info.term_signal !== null &&
        Object.values(signals.signals).includes(info.term_signal)) {
        process.kill(os.pid, info.term_signal);
    }
    return primaryExitCode;
}

export class TaskRunner {
    private readonly tasks: Record<string, TaskDef>;
    private readonly cwd: string;
    private readonly initCwd: string;
    private readonly resolver: BinResolver;
    private readonly forwardedArgs: string[];
    private readonly taskSources: Record<string, TaskSource>;
    private readonly packageMetadata?: TaskPackageMetadata;
    private readonly bun?: BunfigRunOptions;
    private readonly done = new Set<string>();
    private readonly running = new Set<string>();  // cycle detection

    constructor(tasks: Record<string, TaskDef>, cwd: string, lockStore: LockStore, options?: TaskRunnerOptions) {
        this.tasks = tasks;
        this.cwd   = cwd;
        this.initCwd = options?.initCwd ?? cwd;
        this.resolver = new BinResolver(lockStore, { cacheDir: options?.cacheDir, bun: !!options?.bun });
        this.forwardedArgs = options?.forwardedArgs?.slice() ?? [];
        if (options?.cacheDir) this.forwardedArgs.push(`--cache-dir=${options.cacheDir}`);
        this.bun = options?.bun;
        if (options?.configPath && !this.bun) this.forwardedArgs.push(`--config=${options.configPath}`);
        this.taskSources = options?.taskSources ?? {};
        this.packageMetadata = options?.packageMetadata;
    }

    list(): void {
        const names = Object.keys(this.tasks);
        if (this.bun) {
            console.log(`package.json scripts (${names.length} found):`);
            for (const name of names) console.log(`  $ bun run ${name}\n    ${this.tasks[name]}\n`);
            return;
        }
        if (!names.length) {
            console.log('  \x1b[2mNo tasks defined in this config.\x1b[0m');
            return;
        }
        // Deno-style: name, optional // description lines, then indented command.
        console.log('Available tasks:');
        for (const name of names) {
            const def = this.tasks[name];
            if (!def) continue;
            const cmd = typeof def === 'string' ? def : def.command;
            const desc = typeof def === 'string' ? undefined : def.description;
            console.log(`- ${name}`);
            if (desc) {
                for (const line of String(desc).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
                    if (line.length === 0) continue;
                    console.log(`    // ${line}`);
                }
            }
            console.log(`    ${cmd}`);
        }
    }

    /** Exact name or Deno-style task globs (`*` → `.*`, anchored). */
    matchNames(pattern: string): string[] {
        if (this.bun || !pattern.includes('*')) {
            return Object.hasOwn(this.tasks, pattern) ? [pattern] : [];
        }
        const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, character => character === '*' ? '.*' : `\\${character}`);
        const re = new RegExp(`^${escaped}$`);
        const matched: string[] = [];
        for (const name of Object.keys(this.tasks)) {
            if (re.test(name)) matched.push(name);
        }
        return matched;
    }

    async run(name: string, extraArgs: string[] = [], includeLifecycle = true): Promise<number> {
        const def = Object.hasOwn(this.tasks, name) ? this.tasks[name] : undefined;
        if (!def) {
            const names = Object.keys(this.tasks);
            console.error(`\x1b[31m✖ Unknown task:\x1b[0m ${name}`);
            if (names.length) {
                console.error(`  Available: ${names.map(n => `\x1b[36m${n}\x1b[0m`).join(', ')}`);
            } else {
                console.error(`  \x1b[2mNo tasks defined. Add a "tasks" field to deno.json.\x1b[0m`);
            }
            return 1;
        }

        // Cycle detection
        if (this.running.has(name)) {
            console.error(`\x1b[31m✖ Circular dependency detected:\x1b[0m ${name}`);
            return 1;
        }

        const command = typeof def === 'string' ? def : def.command;
        const deps    = typeof def === 'string' ? [] : (def.dependencies ?? []);
        const isPackageTask = Object.hasOwn(this.taskSources, name) && this.taskSources[name] === 'package';
        const env     = {
            ...(this.bun ? { npm_config_local_prefix: os.cwd } : { INIT_CWD: readEnv('INIT_CWD') ?? this.initCwd }),
            ...(isPackageTask && this.packageMetadata
                ? packageTaskEnv(this.packageMetadata, name, command)
                : {}),
            ...(typeof def === 'string' ? {} : (def.env ?? {})),
        };

        // Validate: empty command string
        if (!command || (!this.bun && !command.trim())) {
            console.error(`\x1b[31m✖ Task \x1b[36m${name}\x1b[0m\x1b[31m has an empty command\x1b[0m`);
            return 1;
        }

        // Run dependencies first (DFS, skip already-done)
        this.running.add(name);
        try {
            for (const dep of deps) {
                if (this.done.has(dep)) continue;
                const code = await this.run(dep);
                if (code !== 0) {
                    console.error(`\x1b[31m✖ Dependency task \x1b[36m${dep}\x1b[0m\x1b[31m failed (exit ${code})\x1b[0m`);
                    return code;
                }
            }
        } finally {
            this.running.delete(name);
        }

        if (this.done.has(name)) return 0;

        if (includeLifecycle && isPackageTask) {
            const preName = `pre${name}`;
            if (Object.hasOwn(this.tasks, preName)) {
                const preCode = await this.run(preName, [], false);
                if (preCode !== 0) return preCode;
            }
        }

        if (!this.bun) log.debug('task', () => `\n\x1b[32m$ ${command}\x1b[0m`);
        else if (!this.bun.silent) console.error(`$ ${shellCommand(command, extraArgs)}`);
        // Only pass extra args to the leaf task, not to dependencies
        const code = await execCommand(command, env, this.cwd, extraArgs, this.resolver, this.forwardedArgs, this.bun);
        if (code === 0) this.done.add(name);
        if (code !== 0) {
            if (!this.bun) console.error(`\x1b[31m✖ Task \x1b[36m${name}\x1b[0m\x1b[31m exited with code ${code}\x1b[0m`);
            else if (!this.bun.silent) console.error(`error: script "${name}" exited with code ${code}`);
            return code;
        }

        if (includeLifecycle && isPackageTask) {
            const postName = `post${name}`;
            if (Object.hasOwn(this.tasks, postName)) {
                let postCode: number | undefined;
                try {
                    postCode = await this.run(postName, [], false);
                    return postCode;
                } finally {
                    if (postCode !== 0) this.done.delete(name);
                }
            }
        }

        return 0;
    }

    /** Ad-hoc shell for `cno task --eval <script>` (specs/task/eval). */
    async runEval(script: string, extraArgs: string[] = [], cwd = this.cwd): Promise<number> {
        if (this.bun) return execCommand(script, {}, cwd, extraArgs, this.resolver, this.forwardedArgs, this.bun);
        if (!script || !String(script).trim()) {
            console.error('error: [TASK] must be specified when using --eval');
            return 1;
        }
        const inheritedInitCwd = os.environ().INIT_CWD;
        const env = { INIT_CWD: inheritedInitCwd ?? this.initCwd };
        console.log(`Task  ${script}`);
        return execCommand(script, env, cwd, extraArgs, this.resolver, this.forwardedArgs);
    }
}

interface TaskConfig {
    tasks: Record<string, TaskDef>;
    taskSources: Record<string, TaskSource>;
    packageMetadata?: TaskPackageMetadata;
}

function mergeTaskConfig(configPath: string, merged: TaskConfig, explicit: boolean, bun?: BunfigRunOptions): boolean {
    if (!fs.exists(configPath)) return false;
    try {
        const source: TaskSource = basename(configPath) === 'package.json' ? 'package' : 'deno';
        const text = readText(configPath);
        const config = safeParse<TaskConfigFile>(source === 'package' ? text : stripJsonc(text));
        if (source === 'package' && config) {
            merged.packageMetadata = {
                path: toPosixPath(configPath),
                name: config.name === undefined ? undefined : String(config.name),
                version: config.version === undefined ? undefined : String(config.version),
                config: config.config,
            };
        }
        const tasks = source === 'package' ? config?.scripts : config.tasks;
        if (bun && (!tasks || typeof tasks !== 'object' || Array.isArray(tasks))) return false;
        // Discovery stops at an object field, including an empty one. An explicit
        // config retains Object.entries coercion and must produce tasks below.
        if (!explicit && (!tasks || typeof tasks !== 'object')) return false;
        for (const [name, command] of Object.entries(tasks ?? {})) {
            if (bun && (typeof command !== 'string' || !command)) continue;
            merged.tasks[name] = source === 'package' ? String(command) : command;
            merged.taskSources[name] = source;
        }
        return true;
    } catch (e) {
        log.warn('task', () => `Failed to parse ${configPath}: ${errMsg(e)}`);
        return false;
    }
}

function taskRunnerForConfigs(
    configPaths: string[],
    startDir: string,
    lockStore: LockStore,
    options: LoadTasksOptions,
): { runner: TaskRunner; configPath: string } | null {
    const merged: TaskConfig = { tasks: Object.create(null), taskSources: Object.create(null) };
    let configPath = '';
    for (const path of configPaths) {
        if (mergeTaskConfig(path, merged, !!options.configPath, options.bun)) configPath = path;
    }
    if (!configPath || (options.configPath && !Object.keys(merged.tasks).length)) return null;
    const runCwd = options.runCwd ?? dirname(configPath);
    const initCwd = options.initCwd ?? toPosixPath(startDir);
    const runtimeConfigPath = options.configPath ??
        configPaths.find(path => /^deno\.jsonc?$/.test(basename(path)) && fs.exists(path)) ??
        configPaths.find(path => basename(path) === 'package.json' && fs.exists(path));
    return {
        runner: new TaskRunner(merged.tasks, runCwd, lockStore, {
            ...options, configPath: runtimeConfigPath, initCwd, taskSources: merged.taskSources, packageMetadata: merged.packageMetadata,
        }),
        configPath,
    };
}

/** Find and load the nearest deno.json/deno.jsonc or package.json containing tasks. */
export function loadTasks(startDir: string, lockStore: LockStore, options: LoadTasksOptions = {}): { runner: TaskRunner; configPath: string } | null {
    if (options.configPath) {
        return taskRunnerForConfigs([toPosixPath(options.configPath)], startDir, lockStore, options);
    }
    let dir = toPosixPath(startDir);
    while (true) {
        // Later configs override earlier tasks, while keeping package metadata.
        const loaded = taskRunnerForConfigs(
            ['package.json', 'deno.json', 'deno.jsonc'].map(name => joinPaths(dir, name)),
            startDir, lockStore, { ...options, runCwd: options.runCwd ?? dir },
        );
        if (loaded) return loaded;

        const up = dirname(dir);
        if (up === dir) break;
        // Windows: stop at drive root (e.g. "C:/")
        if (isWindows && /^[A-Za-z]:\/?$/.test(dir) && up.length < dir.length) break;
        dir = up;
    }
    return null;
}
