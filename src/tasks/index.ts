import { basename, dirname, joinPaths, normalizePath, pathRoot, toPosixPath, readText, stripJsonc, safeParse, errMsg, matchLatestVersion, latestVersion, compareVersions, log, findLocalBin, WIN_BIN_EXTS, isWindows, hashString, isValidNpmPackageName, isOpaqueNpmDependencyRange } from '../../cts/src/utils';
import { nodeCommandArgv, parseShellCommand, requiresShellEvaluation, resolveWinBinEntry, resolveUnixBinEntry } from './shell';
import { expandArgv, expandRedirectTarget, parseTaskScript, type TaskCommand, type TaskPipeline } from './task-shell';
import { LockStore } from '../../cts/src/lock';
import { getBinMap, getLookupBinMap, readPkgFresh, resolvePackageBinPath } from '../../cts/src/resolve/pkg';
import { readEnv } from '../../cts/src/utils/env';

const os = import.meta.use('os');
const console = import.meta.use('console');
const fs = import.meta.use('fs');
const process = import.meta.use('process');
const signals = import.meta.use('signals');
const engine = import.meta.use('engine');
import.meta.use('streams');     // prerequires

const taskTerminalSignalNames = [
    'SIGINT', 'SIGQUIT', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU',
] as const;
const JS_ENTRY_EXT = /\.(?:m|c)?js$/i;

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
    runCwd?: string;
    initCwd?: string;
}

// Bin resolver — resolves command names to executable paths

export interface ResolvedBin {
    /** Absolute path to the JS entry file (runnable by cts directly) */
    entry: string;
    /** Original bin path (.cmd, shell wrapper, etc.) before resolution */
    binPath: string;
    /** True if we had to fall back to cmd.exe / sh because the wrapper couldn't be parsed */
    fallback: boolean;
    /** Short explanation useful for debugging resolver decisions */
    reason?: string;
}

export class BinResolver {
    private readonly cacheDir?: string;

    constructor(private lockStore: LockStore, opts: { cacheDir?: string } = {}) {
        this.cacheDir = opts.cacheDir;
    }

    /** Bin → JS entry; opts.global uses only ~/.cts/npm (no cwd). */
    resolve(name: string, cwd: string, opts?: { global?: boolean }): ResolvedBin | null {
        if (name.startsWith('npm:')) return this.resolveNpmSpecifierBin(name);
        if (!isSafeBinCommandName(name)) return null;

        if (opts?.global) {
            return this.resolveNpmSpecifierBin(`npm:${name}`)
                ?? this.resolveCachedGlobalBin(name);
        }

        // 1. Local node_modules/.bin
        const local = findLocalBin(name, cwd);
        if (local) return this.resolveEntry(local);

        // 2. Lock bin index
        const lockPath = this.lockStore.getBin(name);
        if (lockPath) return this.resolveEntry(lockPath.path);

        // 3. Cache fallback from direct project deps/devDeps when node_modules is absent.
        const cached = this.resolveCachedProjectBin(name, cwd);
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
        if (!name.startsWith('npm:') && !isSafeBinCommandName(name)) {
            return null;
        }
        const parsed = parseNpmExecSpec(name);
        if (!parsed) return null;
        return `npm:${parsed.name}@${parsed.version}`;
    }

    private resolveNpmSpecifierBin(spec: string): ResolvedBin | null {
        const parsed = parseNpmExecSpec(spec);
        if (!parsed) return null;

        const installedDir = findCachedPackageDir(resolveCacheDir(this.cacheDir), parsed.name, parsed.version);
        if (!installedDir) return null;

        const pkg = readPkgFresh(installedDir);
        if (!pkg) return null;

        const binMap = getLookupBinMap(pkg);
        const binName = parsed.binName ?? defaultBinName(pkg.name ?? parsed.name, binMap);
        if (!binName) return null;

        const relPath = binMap[binName];
        if (!relPath) return null;

        const absPath = resolvePackageBinPath(installedDir, relPath);
        return absPath ? this.resolveEntry(absPath) : null;
    }

    private resolveCachedProjectBin(name: string, cwd: string): string | null {
        const pkgDir = findNearestPackageDir(cwd);
        if (!pkgDir) return null;
        const pkg = readPkgFresh(pkgDir);
        if (!pkg) return null;

        // Prefer a direct package-name match first, then scan the rest for custom bin names.
        const cacheDir = resolveCacheDir(this.cacheDir);
        for (const directOnly of [true, false]) {
            for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
                const bin = findCachedBinInDeps(name, cacheDir, deps, directOnly);
                if (bin) return bin;
            }
        }
        return null;
    }

    private resolveCachedGlobalBin(name: string): ResolvedBin | null {
        const npmDir = joinPaths(resolveCacheDir(this.cacheDir), 'npm');
        let entries: string[] = [];
        try {
            entries = fs.readdir(npmDir);
        } catch {
            return null;
        }

        const matches: Array<{ version: string; path: string }> = [];
        for (const entry of entries) {
            if (entry.startsWith('@')) {
                let scoped: string[] = [];
                try {
                    scoped = fs.readdir(joinPaths(npmDir, entry));
                } catch {
                    continue;
                }
                for (const child of scoped) this.collectCachedBinMatch(name, joinPaths(npmDir, entry, child), matches);
            } else {
                this.collectCachedBinMatch(name, joinPaths(npmDir, entry), matches);
            }
        }
        if (!matches.length) return null;
        matches.sort((a, b) => compareVersions(a.version, b.version));
        return this.resolveEntry(matches[matches.length - 1]!.path);
    }

    private collectCachedBinMatch(name: string, dir: string, matches: Array<{ version: string; path: string }>): void {
        const pkg = readPkgFresh(dir);
        if (!pkg) return;
        const relPath = getBinMap(pkg)[name];
        if (!relPath) return;
        const absPath = resolvePackageBinPath(dir, relPath);
        if (absPath) matches.push({ version: String(pkg.version ?? '0.0.0'), path: absPath });
    }

    /** Unwrap .cmd/sh bin to JS entry; else run via shell. */
    private resolveEntry(binPath: string): ResolvedBin {
        // Symlinked bins (soft store / node_modules/.bin → ~/.cts/npm/…) must
        // resolve relative requires against the real package dir, not the link.
        const realBin = realpathQuiet(binPath);
        const isNodeModulesBin = toPosixPath(binPath).includes('/node_modules/.bin/');

        if (isNodeModulesBin) {
            if (isWindows) {
                // Find the .cmd/.bat file
                let cmdPath: string | null = null;
                if (realBin.toLowerCase().endsWith('.cmd') || realBin.toLowerCase().endsWith('.bat')) {
                    cmdPath = binPath;
                } else {
                    for (const ext of WIN_BIN_EXTS) {
                        const c = binPath + ext;
                        if (fs.exists(c)) { cmdPath = c; break; }
                    }
                }
                if (cmdPath) {
                    const entry = resolveWinBinEntry(cmdPath);
                    if (entry) return { entry: realpathQuiet(entry), binPath: cmdPath, fallback: false, reason: 'win-cmd-entry' };
                    // Can't parse the .cmd — fall back to cmd.exe
                    return { entry: cmdPath, binPath: cmdPath, fallback: true, reason: 'unparsed-win-cmd' };
                }
                // No .cmd/.bat found for this node_modules/.bin entry —
                // the extensionless file might be a raw JS script with a shebang
                const entry = resolveUnixBinEntry(binPath);
                if (entry) return { entry: realpathQuiet(entry), binPath, fallback: false, reason: 'win-posix-shim-entry' };
            } else {
                // Unix: parse shebang / wrapper for real JS entry
                const entry = resolveUnixBinEntry(binPath);
                if (entry) return { entry: realpathQuiet(entry), binPath, fallback: false, reason: 'unix-shim-entry' };
                // Direct symlink to package bin (no wrapper text) — use realpath.
                if (JS_ENTRY_EXT.test(realBin)) {
                    return { entry: realBin, binPath, fallback: false, reason: 'unix-symlink-js' };
                }
                // Wrapper couldn't be parsed — mark as fallback
                return { entry: binPath, binPath, fallback: true, reason: 'unparsed-unix-shim' };
            }
        }

        // Lock/cache bin path (not in node_modules/.bin) — try to resolve JS entry
        // from the path itself (it might be a direct JS file or node shebang).
        if (JS_ENTRY_EXT.test(realBin)) {
            return { entry: realBin, binPath, fallback: false, reason: 'direct-js' };
        }
        // Shebang parsing is pure text work; run it on every platform — Windows
        // cannot exec these and the cmd /c fallback reports "not recognized".
        const entry = resolveUnixBinEntry(binPath);
        if (entry) return { entry: realpathQuiet(entry), binPath, fallback: false, reason: 'direct-node-shebang' };

        // Unknown — run as-is, likely will fallback to cmd.exe or chmod
        return { entry: realBin, binPath, fallback: true, reason: 'unknown-non-js' };
    }
}

function realpathQuiet(path: string): string {
    try {
        if (fs.exists(path)) return toPosixPath(fs.realpath(path));
    } catch { /* keep original */ }
    return toPosixPath(path);
}

interface NpmExecSpec {
    name: string;
    version: string;
    binName?: string;
}

function parseNpmExecSpec(raw: string): NpmExecSpec | null {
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
function isSafeBinCommandName(name: string): boolean {
    return !!name && !name.startsWith('.') && !name.startsWith('-') && !name.includes('/') &&
        !name.includes('\\') && !name.includes('\0') && !name.includes(':');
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

function findNearestPackageDir(start: string): string | null {
    let dir = toPosixPath(start);
    const root = pathRoot(dir);
    while (true) {
        const pkgPath = joinPaths(dir, 'package.json');
        if (fs.exists(pkgPath)) return dir;
        if (dir === root) break;
        const up = dirname(dir);
        if (up === dir) break;
        dir = up;
    }
    return null;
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

function findCachedPackageDir(cacheDir: string, pkgName: string, range: string): string | null {
    const npmDir = joinPaths(cacheDir, 'npm');
    const slash = pkgName.indexOf('/');
    const scoped = pkgName.startsWith('@') && slash !== -1;
    const baseDir = scoped ? joinPaths(npmDir, pkgName.slice(0, slash)) : npmDir;
    const leaf = scoped ? pkgName.slice(slash + 1) : pkgName;
    // Opaque: only pin / exact store tag — never semver against a URL string.
    if (isOpaqueNpmDependencyRange(range)) {
        const pinned = readUrlRangePin(npmDir, pkgName, range);
        if (pinned) {
            const pinnedDir = joinPaths(baseDir, `${leaf}@${pinned}`);
            if (fs.exists(joinPaths(pinnedDir, 'package.json'))) return pinnedDir;
        }
        return null;
    }

    const exactDir = joinPaths(baseDir, `${leaf}@${range}`);
    if (fs.exists(joinPaths(exactDir, 'package.json'))) return exactDir;

    let entries: string[] = [];
    try {
        entries = fs.readdir(baseDir);
    } catch {
        return null;
    }
    const prefix = `${leaf}@`;
    const versions: string[] = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry !== undefined &&
            entry.startsWith(prefix) &&
            fs.exists(joinPaths(baseDir, entry, 'package.json'))) {
            versions.push(entry.slice(prefix.length));
        }
    }
    if (!versions.length) return null;

    const resolved = (!range || range === 'latest' || range === '*')
        ? latestVersion(versions)
        : matchLatestVersion(versions, range) ?? (versions.includes(range) ? range : null);
    if (!resolved) return null;

    const resolvedDir = joinPaths(baseDir, `${leaf}@${resolved}`);
    return fs.exists(joinPaths(resolvedDir, 'package.json')) ? resolvedDir : null;
}

function findCachedBinInDeps(
    binName: string,
    cacheDir: string,
    deps: Record<string, string> | undefined,
    directOnly: boolean,
): string | null {
    if (!deps) return null;
    for (const pkgName in deps) {
        if (directOnly !== (pkgName === binName)) continue;
        const range = deps[pkgName];
        if (typeof range !== 'string' || !range) continue;
        const installedDir = findCachedPackageDir(cacheDir, pkgName, range);
        if (!installedDir) continue;
        const cachedPkg = readPkgFresh(installedDir);
        if (!cachedPkg) continue;
        const relPath = getLookupBinMap(cachedPkg)[binName];
        if (!relPath) continue;
        const absPath = resolvePackageBinPath(installedDir, relPath);
        if (absPath) return absPath;
    }
    return null;
}

// All deno-specific flags that have no cts equivalent are dropped.

// Flags that consume the next token as a value (mandatory value)
const DENO_VALUE_FLAGS = new Set([
    '--config', '-c', '--import-map',
    '--cert', '--seed', '--v8-flags',
    '--location', '--log-level', '--watch-exclude',
]);

// Optional-value flags: only strip the inline `=value`, never a following token.
const DENO_OPTIONAL_VALUE_FLAGS = new Set([
    '--reload', '-r', '--inspect', '--inspect-brk', '--inspect-wait',
    '--node-modules-dir', '--vendor', '--env-file', '--lock',
]);

// Boolean flags to drop silently
const DENO_BOOL_FLAGS = new Set([
    '-A',
    '--no-check', '--check', '--no-lock', '--no-npm', '--no-remote',
    '--quiet', '-q', '--watch', '--lock-write',
    '--frozen',
]);

/** After `deno run`: [entry, ...args] with deno flags stripped. */
function stripDenoRunFlags(tokens: string[]): string[] {
    const out: string[] = [];
    let i = 0;
    while (i < tokens.length) {
        const t = tokens[i];
        if (t === undefined) break;
        if (!t.startsWith('-')) {
            // First non-flag = the entry file; everything after goes through unchanged
            out.push(...tokens.slice(i));
            break;
        }
        // Handle --flag=value form
        const eq = t.indexOf('=');
        const flag = eq !== -1 ? t.slice(0, eq) : t;
        if (DENO_VALUE_FLAGS.has(flag)) {
            // Skip flag + value (unless already attached with =)
            if (eq === -1) i++;
        } else if (DENO_OPTIONAL_VALUE_FLAGS.has(flag)) {
            // Optional value — only strip inline `=value`; never consume next token.
        } else if (DENO_BOOL_FLAGS.has(flag)
                || /^--unstable(-|$)/.test(flag)   // all --unstable-* variants
                || /^--allow-/.test(flag)           // --allow-X not in the static list
                || /^--deny-/.test(flag)) {         // --deny-X not in the static list
            // Known deno-only flag — drop silently
        } else {
            // Unknown flag — pass through (might be cts flags like --silent)
            out.push(t);
        }
        i++;
    }
    return out;
}

function hasShellOnlySyntax(segments: ReturnType<typeof parseShellCommand>): boolean {
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg) continue;
        if (seg.op && seg.op !== '&&' && seg.op !== '||' && seg.op !== ';') return true;
        if (i === segments.length - 1 && seg.op && seg.op !== ';') return true;

        const tokens = [seg.bin, ...seg.args];
        if (seg.bin.includes('=')) return true;
        if (tokens.some((token) => token.includes('<') || token.includes('>'))) return true;
    }
    return false;
}

function quoteShellArg(arg: string): string {
    if (!arg) return isWindows ? '""' : "''";
    if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
    if (isWindows) return `"${arg.replace(/(["^%])/g, '^$1')}"`;
    return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function shellCommand(script: string, extraArgs: string[]): string {
    if (!extraArgs.length) return script;
    return `${script} ${joinQuotedArgs(extraArgs)}`;
}

export function taskShellEnv(env: Record<string, string>, cwd: string): Record<string, string> {
    const merged = { ...os.environ(), ...env };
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
    let pathPrefix = '';
    let dir = toPosixPath(cwd);
    const root = pathRoot(dir);
    while (true) {
        const bin = joinPaths(dir, 'node_modules', '.bin');
        pathPrefix = pathPrefix ? `${pathPrefix}${sep}${bin}` : bin;
        if (dir === root) break;
        const up = dirname(dir);
        if (up === dir) break;
        dir = up;
    }
    const current = merged[pathKey] ?? '';
    return { ...env, PWD: cwd, [pathKey]: current ? `${pathPrefix}${sep}${current}` : pathPrefix };
}

/**
 * Shell fallback argv. The POSIX wrappers keep `node`/`deno` task commands on this
 * cno executable, so `forwardedArgs` apply to grandchildren too.
 */
export function taskShellArgv(script: string, forwardedArgs: string[] = []): string[] {
    if (isWindows) return [readEnv('ComSpec') ?? readEnv('COMSPEC') ?? 'cmd.exe', '/c', script];
    // Keep the foreground shell alive until the leaf decides whether a
    // terminal signal was handled or should become exit 128 + signal.
    const signalNumbers = availableTaskSignalNumbers(taskTerminalSignalNames);
    const trapSignals = signalNumbers.length ? signalNumbers.join(' ') : 'INT QUIT TSTP';
    const runtime = quoteShellArg(os.exePath);
    const runtimeArgs = joinQuotedArgs(forwardedArgs);
    const invoke = runtimeArgs.length > 0 ? `${runtime} ${runtimeArgs}` : runtime;
    return ['sh', '-c', `trap ':' ${trapSignals}\nnode() { ${invoke} "$@"; }\ndeno() { ${invoke} "$@"; }\n${script}`];
}

interface InternalTaskSession {
    cwd: string;
    env: Record<string, string>;
}

interface InternalCommandResult {
    code: number;
    stdout?: Uint8Array;
}

function taskRedirectPath(cwd: string, target: string): string {
    if (target.startsWith('/') || target.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(target)) {
        return normalizePath(target);
    }
    return joinPaths(cwd, target);
}

function openTaskRedirect(command: TaskCommand, session: InternalTaskSession): number | undefined | null {
    if (!command.redirect) return undefined;
    const target = expandRedirectTarget(command.redirect, session.env);
    if (target === null) return null;
    const flags = fs.OPEN_WRONLY | fs.OPEN_CREAT |
        (command.redirect.op === '>>' ? fs.OPEN_APPEND : fs.OPEN_TRUNC);
    return fs.open(taskRedirectPath(session.cwd, target), flags, 0o666);
}

function splitTaskAssignments(argv: string[]): { assignments: Record<string, string>; argv: string[] } {
    const assignments: Record<string, string> = {};
    let index = 0;
    while (index < argv.length) {
        const word = argv[index] ?? '';
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
        if (!match) break;
        assignments[match[1] ?? ''] = match[2] ?? '';
        index++;
    }
    return { assignments, argv: argv.slice(index) };
}

function resolveInternalTaskArgv(
    argv: string[],
    resolver: BinResolver,
    session: InternalTaskSession,
    forwardedArgs: string[],
): string[] {
    const bin = argv[0] ?? '';
    const args = argv.slice(1);
    if (bin === 'node') return nodeCommandArgv(args, os.exePath, forwardedArgs);
    if (bin === 'deno' && args[0] === 'run') {
        const stripped = stripDenoRunFlags(args.slice(1));
        return [os.exePath, ...forwardedArgs, 'run', ...stripped];
    }
    if (bin === 'deno' && args[0] === 'task') {
        return [os.exePath, ...forwardedArgs, 'task', ...args.slice(1)];
    }
    // Other Deno subcommands (for example `deno serve`) are runtime CLI
    // commands too. Resolve the command name directly instead of letting the
    // child search PATH, where it could select a host Deno or a shim.
    if (bin === 'deno') return [os.exePath, ...forwardedArgs, ...args];
    const resolved = resolver.resolve(bin, session.cwd);
    if (!resolved) return argv;
    if (resolved.fallback) {
        return isWindows
            ? [readEnv('ComSpec') ?? readEnv('COMSPEC') ?? 'cmd.exe', '/d', '/s', '/c', resolved.binPath, ...args]
            : [resolved.binPath, ...args];
    }
    // Keep the resolver's default lock directory before invocation options so
    // an explicit prefix `--lock-dir` retains normal last-one-wins behavior.
    return [os.exePath, `--lock-dir=${session.cwd}`, ...forwardedArgs, 'run', resolved.entry, ...args];
}

function concatTaskChunks(chunks: Uint8Array[], total: number): Uint8Array {
    if (chunks.length === 1) return chunks[0] ?? new Uint8Array(0);
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

async function readTaskPipe(pipe: CModuleProcess.Pipe): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    const buffer = new Uint8Array(64 * 1024);
    let total = 0;
    for (;;) {
        const count = await pipe.read(buffer);
        if (count === 0) break;
        const chunk = buffer.slice(0, count);
        chunks.push(chunk);
        total += chunk.byteLength;
    }
    return concatTaskChunks(chunks, total);
}

function runInternalTaskBuiltin(
    argv: string[],
    session: InternalTaskSession,
): { code: number; output: Uint8Array } | null {
    const bin = argv[0];
    if (bin === 'true') return { code: 0, output: new Uint8Array(0) };
    if (bin === 'false') return { code: 1, output: new Uint8Array(0) };
    if (bin === 'exit') {
        const code = argv[1] === undefined ? 0 : Number(argv[1]);
        return { code: Number.isInteger(code) ? code & 0xff : 2, output: new Uint8Array(0) };
    }
    if (bin === 'pwd') return { code: 0, output: engine.encodeString(session.cwd + '\n') };
    if (bin === 'echo') {
        const noNewline = argv[1] === '-n';
        const start = noNewline ? 2 : 1;
        return { code: 0, output: engine.encodeString(argv.slice(start).join(' ') + (noNewline ? '' : '\n')) };
    }
    if (bin === 'cd') {
        const target = argv[1] ?? readEnv('USERPROFILE') ?? readEnv('HOMEPATH') ?? session.cwd;
        const next = taskRedirectPath(session.cwd, target);
        try {
            if (!fs.stat(next).isDirectory) return { code: 1, output: new Uint8Array(0) };
            session.cwd = next;
            session.env.PWD = next;
            return { code: 0, output: new Uint8Array(0) };
        } catch {
            return { code: 1, output: new Uint8Array(0) };
        }
    }
    if (bin === 'export') {
        for (const assignment of argv.slice(1)) {
            const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/.exec(assignment);
            if (!match) return { code: 1, output: new Uint8Array(0) };
            session.env[match[1] ?? ''] = match[2] ?? session.env[match[1] ?? ''] ?? '';
        }
        return { code: 0, output: new Uint8Array(0) };
    }
    if (bin === 'unset') {
        for (const name of argv.slice(1)) delete session.env[name];
        return { code: 0, output: new Uint8Array(0) };
    }
    return null;
}

async function executeInternalTaskCommand(
    command: TaskCommand,
    input: Uint8Array | undefined,
    capture: boolean,
    session: InternalTaskSession,
    resolver: BinResolver,
    forwardedArgs: string[],
): Promise<InternalCommandResult> {
    const expanded = expandArgv(command, session.env);
    const { assignments, argv } = splitTaskAssignments(expanded);
    if (argv.length === 0) {
        Object.assign(session.env, assignments);
        return { code: 0, stdout: capture ? new Uint8Array(0) : undefined };
    }

    const redirectFd = openTaskRedirect(command, session);
    if (redirectFd === null) return { code: 1 };
    // A redirect consumes this command's stdout even when the command is an
    // intermediate pipeline stage.  In that case the next stage receives EOF;
    // there is no pipe-backed child.stdout to read.
    const captureOutput = capture && redirectFd === undefined;
    const builtin = runInternalTaskBuiltin(argv, session);
    if (builtin) {
        try {
            if (captureOutput) return { code: builtin.code, stdout: builtin.output };
            if (builtin.output.byteLength > 0) fs.write(redirectFd ?? os.STDOUT_FILENO, builtin.output);
            return { code: builtin.code, stdout: capture ? new Uint8Array(0) : undefined };
        } finally {
            if (redirectFd !== undefined) fs.close(redirectFd);
        }
    }

    const childEnv = { ...session.env, ...assignments };
    const concrete = resolveInternalTaskArgv(argv, resolver, session, forwardedArgs);
    try {
        const child = process.spawn(concrete, {
            stdin: input === undefined ? 'inherit' : 'pipe',
            stdout: captureOutput ? 'pipe' : redirectFd ?? 'inherit',
            stderr: 'inherit',
            env: childEnv,
            cwd: session.cwd,
        });
        const inputDone = input === undefined
            ? Promise.resolve()
            : child.stdin.write(input).then(() => child.stdin.shutdown());
        const output = captureOutput
            ? readTaskPipe(child.stdout)
            : Promise.resolve(capture ? new Uint8Array(0) : undefined);
        const [info, stdout] = await Promise.all([child.wait(), output, inputDone]);
        return { code: taskExitCode(info), stdout };
    } catch (e) {
        console.error(`[task] Failed to spawn: ${concrete.join(' ')}\n  ${errMsg(e)}`);
        return { code: 1 };
    } finally {
        if (redirectFd !== undefined) fs.close(redirectFd);
    }
}

async function executeInternalTaskPipeline(
    pipeline: TaskPipeline,
    session: InternalTaskSession,
    resolver: BinResolver,
    forwardedArgs: string[],
): Promise<number> {
    let input: Uint8Array | undefined;
    let code = 0;
    for (let i = 0; i < pipeline.commands.length; i++) {
        const capture = i + 1 < pipeline.commands.length;
        const result = await executeInternalTaskCommand(
            pipeline.commands[i]!, input, capture, session, resolver, forwardedArgs,
        );
        code = result.code;
        input = result.stdout;
    }
    return code;
}

async function executeInternalTaskShell(
    pipelines: TaskPipeline[],
    envOverrides: Record<string, string>,
    cwd: string,
    resolver: BinResolver,
    forwardedArgs: string[],
): Promise<number> {
    const session: InternalTaskSession = {
        cwd,
        env: { ...os.environ(), ...taskShellEnv(envOverrides, cwd), PWD: cwd },
    };
    let code = 0;
    let previousOp: TaskPipeline['op'];
    for (const pipeline of pipelines) {
        const shouldRun = previousOp === undefined || previousOp === ';'
            || (previousOp === '&&' && code === 0)
            || (previousOp === '||' && code !== 0);
        if (shouldRun) code = await executeInternalTaskPipeline(pipeline, session, resolver, forwardedArgs);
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
): Promise<number> {
    const fullScript = shellCommand(cmd, extraArgs);
    if (isWindows) {
        const internal = parseTaskScript(fullScript);
        if (internal) return executeInternalTaskShell(internal, env, cwd, resolver, forwardedArgs);
    }
    const segments = parseShellCommand(cmd);
    if (!segments.length) return 0;
    if (requiresShellEvaluation(cmd) || hasShellOnlySyntax(segments)) {
        return rawExec(taskShellArgv(fullScript, forwardedArgs), taskShellEnv(env, cwd), cwd);
    }

    const executeSegment = async (
        seg: (typeof segments)[number],
        trailingArgs: string[],
        fallbackScript: string,
    ): Promise<number> => {
        const allArgs = [...seg.args, ...trailingArgs];
        if (seg.bin === 'deno') {
            const command = seg.args[0];
            if (command === 'run' || command === 'task') {
                const args = command === 'run' ? stripDenoRunFlags(seg.args.slice(1)) : seg.args.slice(1);
                if (command === 'run' && !args.length) {
                    console.error('[task] `deno run` with no entry file');
                    return 1;
                }
                const mergedEnv = { ...os.environ(), ...taskShellEnv(env, cwd), PWD: cwd };
                return runTaskChild([os.exePath, ...forwardedArgs, command, ...args, ...trailingArgs], mergedEnv, cwd);
            }
            return rawExec([os.exePath, ...forwardedArgs, ...allArgs], taskShellEnv(env, cwd), cwd);
        }

        if (seg.bin === 'node') {
            const argv = nodeCommandArgv(allArgs, os.exePath, forwardedArgs);
            return rawExec(argv, taskShellEnv(env, cwd), cwd);
        }

        const resolved = resolver.resolve(seg.bin, cwd);
        if (resolved) {
            return execBinary(resolved, allArgs, env, cwd, forwardedArgs);
        }

        return rawExec(taskShellArgv(fallbackScript, forwardedArgs), taskShellEnv(env, cwd), cwd);
    };

    if (segments.length === 1) {
        const seg = segments[0];
        if (!seg?.bin) return 0;
        // Preserve the original quoting/expansion when the whole script falls back.
        return executeSegment(seg, extraArgs, fullScript);
    }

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
        const isLast = i === segments.length - 1;
        const trailingArgs = isLast ? extraArgs : [];
        const args = [...seg.args, ...trailingArgs];
        const fallbackScript = shellCommand(quoteShellArg(seg.bin), args);
        prevCode = await executeSegment(seg, trailingArgs, fallbackScript);
    }
    return prevCode;
}

function chmodExecutableQuietly(path: string): void {
    try {
        fs.chmod(path, 0o755);
    } catch {
        // Fallback execution will surface real permission errors.
    }
}

async function execBinary(
    resolved: ResolvedBin,
    args: string[],
    env: Record<string, string>,
    cwd: string,
    forwardedArgs: string[] = [],
): Promise<number> {
    // Nested tools (npm-run-all → vue-tsc) resolve via PATH; keep .bin first.
    const pathEnv = taskShellEnv(env, cwd);

    log.debug('task', () => `exec bin: entry=${resolved.entry} binPath=${resolved.binPath} fallback=${resolved.fallback} reason=${resolved.reason ?? ''}`);

    if (resolved.fallback) {
        // Couldn't parse the wrapper script — fall back to cmd.exe / sh
        if (isWindows || resolved.binPath.toLowerCase().endsWith('.cmd') || resolved.binPath.toLowerCase().endsWith('.bat')) {
            return rawExec(['cmd', '/c', resolved.binPath, ...args], pathEnv, cwd);
        }
        // Unix fallback: make executable
        chmodExecutableQuietly(resolved.binPath);
        return rawExec([resolved.binPath, ...args], pathEnv, cwd);
    }

    // Run the JS entry through the same CLI path as user files.
    return rawExec([os.exePath, `--lock-dir=${cwd}`, ...forwardedArgs, 'run', resolved.entry, ...args], pathEnv, cwd);
}

async function rawExec(argv: string[], env: Record<string, string>, cwd: string): Promise<number> {
    try {
        const mergedEnv = { ...os.environ(), ...env, PWD: cwd };
        return await runTaskChild(argv, mergedEnv, cwd);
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

export async function runTaskChild(
    argv: string[],
    env: Record<string, string>,
    cwd: string,
): Promise<number> {
    const signalGuards: CModuleSignals.SignalHandler[] = [];
    let primaryExitCode: number | undefined;
    for (const signalNumber of availableTaskSignalNumbers(taskTerminalSignalNames)) {
        try {
            signalGuards.push(signals.signal(signalNumber, () => {}));
        } catch {
            // A platform may reject an individual terminal signal.
        }
    }

    try {
        const child = process.spawn(argv, {
            stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
            env, cwd,
        });
        primaryExitCode = taskExitCode(await child.wait());
        return primaryExitCode;
    } finally {
        const closeErrors: unknown[] = [];
        for (const guard of signalGuards) {
            try {
                guard.close();
            } catch (error) {
                closeErrors.push(error);
            }
        }
        // Preserve the child/spawn failure. A cleanup failure is actionable
        // only when the task itself completed successfully; in particular,
        // do not turn a real non-zero child status into a thrown cleanup error.
        if (primaryExitCode === 0 && closeErrors.length > 0) throw closeErrors[0];
    }
}

export class TaskRunner {
    private readonly tasks: Record<string, TaskDef>;
    private readonly cwd: string;
    private readonly initCwd: string;
    private readonly resolver: BinResolver;
    private readonly forwardedArgs: string[];
    private readonly taskSources: Record<string, TaskSource>;
    private readonly packageMetadata?: TaskPackageMetadata;
    private readonly done = new Set<string>();
    private readonly running = new Set<string>();  // cycle detection

    constructor(tasks: Record<string, TaskDef>, cwd: string, lockStore: LockStore, options?: { forwardedArgs?: string[]; taskSources?: Record<string, TaskSource>; initCwd?: string; packageMetadata?: TaskPackageMetadata }) {
        this.tasks = tasks;
        this.cwd   = cwd;
        this.initCwd = options?.initCwd ?? cwd;
        this.resolver = new BinResolver(lockStore);
        this.forwardedArgs = options?.forwardedArgs ?? [];
        this.taskSources = options?.taskSources ?? {};
        this.packageMetadata = options?.packageMetadata;
    }

    list(): void {
        const names = Object.keys(this.tasks);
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

    has(name: string): boolean {
        return this.tasks[name] !== undefined;
    }

    /** Exact name or Deno-style task globs (`*` → `.*`, anchored). */
    matchNames(pattern: string): string[] {
        if (!pattern.includes('*')) {
            return this.tasks[pattern] !== undefined ? [pattern] : [];
        }
        let escaped = '';
        for (let i = 0; i < pattern.length; i++) {
            const ch = pattern[i]!;
            if (ch === '*') escaped += '.*';
            else if (/[.+?^${}()|[\]\\]/.test(ch)) escaped += `\\${ch}`;
            else escaped += ch;
        }
        const re = new RegExp(`^${escaped}$`);
        const matched: string[] = [];
        for (const name of Object.keys(this.tasks)) {
            if (re.test(name)) matched.push(name);
        }
        return matched;
    }

    async run(name: string, extraArgs: string[] = [], includeLifecycle = true): Promise<number> {
        const def = this.tasks[name];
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
        const inheritedInitCwd = os.environ().INIT_CWD;
        const env     = {
            INIT_CWD: inheritedInitCwd ?? this.initCwd,
            ...(this.taskSources[name] === 'package' && this.packageMetadata
                ? packageTaskEnv(this.packageMetadata, name, command)
                : {}),
            ...(typeof def === 'string' ? {} : (def.env ?? {})),
        };

        // Validate: empty command string
        if (!command || !command.trim()) {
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

        if (includeLifecycle && this.taskSources[name] === 'package') {
            const preName = `pre${name}`;
            if (this.tasks[preName] !== undefined) {
                const preCode = await this.run(preName, [], false);
                if (preCode !== 0) return preCode;
            }
        }

        log.debug('task', () => `\n\x1b[32m$ ${command}\x1b[0m`);
        // Only pass extra args to the leaf task, not to dependencies
        const code = await execCommand(command, env, this.cwd, extraArgs, this.resolver, this.forwardedArgs);
        if (code === 0) this.done.add(name);
        if (code !== 0) console.error(`\x1b[31m✖ Task \x1b[36m${name}\x1b[0m\x1b[31m exited with code ${code}\x1b[0m`);
        if (code !== 0) return code;

        if (includeLifecycle && this.taskSources[name] === 'package') {
            const postName = `post${name}`;
            if (this.tasks[postName] !== undefined) {
                return await this.run(postName, [], false);
            }
        }

        return 0;
    }

    /** Ad-hoc shell for `cno task --eval <script>` (specs/task/eval). */
    async runEval(script: string, extraArgs: string[] = []): Promise<number> {
        if (!script || !String(script).trim()) {
            console.error('error: [TASK] must be specified when using --eval');
            return 1;
        }
        const inheritedInitCwd = os.environ().INIT_CWD;
        const env = { INIT_CWD: inheritedInitCwd ?? this.initCwd };
        console.log(`Task  ${script}`);
        return execCommand(script, env, this.cwd, extraArgs, this.resolver, this.forwardedArgs);
    }
}

interface TaskConfig {
    tasks: Record<string, TaskDef>;
    taskSources: Record<string, TaskSource>;
    packageMetadata?: TaskPackageMetadata;
}

function mergeTaskConfig(configPath: string, merged: TaskConfig, explicit: boolean): boolean {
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
        // Discovery stops at an object field, including an empty one. An explicit
        // config retains Object.entries coercion and must produce tasks below.
        if (!explicit && (!tasks || typeof tasks !== 'object')) return false;
        for (const [name, command] of Object.entries(tasks ?? {})) {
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
    const merged: TaskConfig = { tasks: {}, taskSources: {} };
    let configPath = '';
    for (const path of configPaths) {
        if (mergeTaskConfig(path, merged, !!options.configPath)) configPath = path;
    }
    if (!configPath || (options.configPath && !Object.keys(merged.tasks).length)) return null;
    const runCwd = options.runCwd ?? dirname(configPath);
    const initCwd = options.initCwd ?? toPosixPath(startDir);
    return {
        runner: new TaskRunner(merged.tasks, runCwd, lockStore, {
            ...options, initCwd, taskSources: merged.taskSources, packageMetadata: merged.packageMetadata,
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
