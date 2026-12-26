import { compileGlobPattern } from '../../cno/src/utils/glob-pattern';
import { cwd, isAbsolute, joinPaths, moduleExtension, normalizePath, relativePath, resolvePath, toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import { isRecord } from '../../cts/src/utils/misc';
import type { ConfigOptions } from '../../cts/src/types';
import type { BunTestContext, BunTestRuntimeOptions } from '../bun-runtime';
import { parseArgv, type ParsedCli } from '../cli';
import { decodeWorkerRuntimeConfig } from '../config';
import { CliExit } from '../command-error';
import { C } from '../help';
import { readTestChildResult, type TestChildMessage } from './test-result-pipe';
import { readEnv } from '../env';

const os = import.meta.use('os');
const console = import.meta.use('console');
const process = import.meta.use('process');
const fs = import.meta.use('fs');
const timers = import.meta.use('timers');
const engine = import.meta.use('engine');
const sysError = import.meta.use('error');
const signals = import.meta.use('signals');

// A child that exits before its result pipe opens (or leaks fd 3 into a daemon)
// must not hang `cno test` forever.
const DEFAULT_CHILD_TIMEOUT_MS = 60_000;

/** --timeout wins over the env override; `null` marks an invalid flag value. */
function resolveChildTimeoutMs(flags: Record<string, string | boolean>, bun: boolean): number | null {
    const raw = bun ? undefined : flags['timeout'];
    if (raw !== undefined) {
        if (typeof raw !== 'string') return null;
        const value = Number(raw);
        // A bad budget silently falling back to 60s hides a typo in CI configs.
        if (raw.length === 0 || !Number.isSafeInteger(value) || value <= 0) return null;
        return value;
    }
    const envRaw = readEnv('CNO_TEST_CHILD_TIMEOUT_MS');
    if (envRaw) {
        const value = Number(envRaw);
        if (Number.isFinite(value) && value >= 0) return Math.floor(value);
    }
    return DEFAULT_CHILD_TIMEOUT_MS;
}

// Env sentinel selecting testChildEntry() in src/main.ts; it is unset before
// entry so a grandchild spawned by the test file never inherits it.
export const TEST_CHILD_ENV = '__CNO_TEST_CHILD';

// Matches: foo.test.ts, foo_test.ts, foo.test.js, foo_test.js (and .tsx/.jsx)
const DENO_TEST_RE = /[._]test\.[jt]sx?$/;
const BUN_TEST_RE = /[._](?:test|spec)\.[^./]+$/i;
const CNO_HOST_FALSE_RE = /^[ \t]*\/\/[ \t]*@cno-host:[ \t]*false[ \t]*\r?$/m;
const HOST_MARKER_BYTES = 1024;
// Directories to skip while walking
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'build_release']);

// ─── File discovery ──────────────────────────────────────────────────────────

function isNotFound(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const code = (error as { code?: unknown }).code;
    return code === sysError.errno.ENOENT || code === 'ENOENT';
}

function readDirOrNull(dir: string): string[] | null {
    try {
        return fs.readdir(dir);
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}

function statOrNull(path: string): CModuleFS.Stats | null {
    try {
        return fs.stat(path);
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}

function isCnoHostTest(path: string): boolean {
    let fd: number | undefined;
    try {
        fd = fs.open(path, 'r');
        const bytes = new Uint8Array(HOST_MARKER_BYTES + 1);
        let count = 0;
        while (count < bytes.byteLength) {
            const read = fs.read(fd, bytes.subarray(count));
            if (read <= 0) break;
            count += read;
        }
        let header = engine.decodeString(bytes.subarray(0, Math.min(count, HOST_MARKER_BYTES)));
        if (header.startsWith('\uFEFF')) header = header.slice(1);
        // Prevent the probe boundary from masquerading as the end of a marker line.
        if (count > HOST_MARKER_BYTES) {
            const next = bytes[HOST_MARKER_BYTES];
            header += next === 0x0a ? '\n' : next === 0x0d ? '\r' : '\0';
        }
        return !CNO_HOST_FALSE_RE.test(header);
    } catch {
        // Keep normal read/load errors observable in the test child.
        return true;
    } finally {
        if (fd !== undefined) {
            try { fs.close(fd); } catch { /* best-effort probe cleanup */ }
        }
    }
}

type KillableChild = Pick<CModuleProcess.ChildProcess, 'kill'>;

function killChildQuietly(child: KillableChild, signal?: CModuleSignals.Signal): void {
    try {
        child.kill(signal);
    } catch {
        // The child may already have exited after its result pipe closed.
    }
}

export async function settleChild(
    child: KillableChild,
    waitPromise: Promise<CModuleProcess.ExitInfo>,
    delays: readonly [initial: number, term: number, kill: number] = [500, 1000, 1000],
    onKill?: (signal: CModuleSignals.Signal) => void,
): Promise<CModuleProcess.ExitInfo | undefined> {
    let info: CModuleProcess.ExitInfo | undefined;
    const state: { value: 'pending' | 'exited' | 'rejected' } = { value: 'pending' };
    const waiterSettled = waitPromise.then(
        value => {
            info = value;
            state.value = 'exited';
        },
        () => { state.value = 'rejected'; },
    );
    const sleep = (ms: number): Promise<void> => new Promise(resolve => timers.setTimeout(resolve, ms));
    const hasExited = (): boolean => state.value === 'exited';
    const waitForExit = async (ms: number): Promise<boolean> => {
        if (hasExited()) return true;
        if (state.value === 'rejected') {
            await sleep(ms);
            return false;
        }
        let timer: number | undefined;
        await Promise.race([
            waiterSettled,
            new Promise<void>((resolve) => {
                timer = timers.setTimeout(resolve, ms);
            }),
        ]);
        if (timer !== undefined) timers.clearTimeout(timer);
        return hasExited();
    };
    // SIGTERM with a short grace, then SIGKILL. If the native waiter is lost,
    // stop waiting after the final grace rather than hanging the whole suite.
    const exited = await waitForExit(delays[0]);
    if (exited) return info;
    onKill?.(signals.signals.SIGTERM);
    killChildQuietly(child);
    const reaped = await waitForExit(delays[1]);
    if (reaped) return info;
    onKill?.(signals.signals.SIGKILL);
    killChildQuietly(child, signals.signals.SIGKILL);
    await waitForExit(delays[2]);
    return info;
}

function pathKey(path: string): string {
    let value = path;
    try { value = fs.realpath(path); } catch { /* use the lexical path */ }
    value = normalizePath(toPosixPath(value));
    return isWindows ? value.toLowerCase() : value;
}

function globSource(pattern: string): string {
    let source = '';
    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i]!;
        if (char === '*') {
            const globstar = pattern[i + 1] === '*' &&
                (i === 0 || pattern[i - 1] === '/') &&
                (i + 2 === pattern.length || pattern[i + 2] === '/');
            if (globstar) {
                i++;
                if (pattern[i + 1] === '/') {
                    i++;
                    source += '(?:[^/]+/)*';
                } else {
                    source += '.*';
                }
            } else {
                source += '[^/]*';
            }
        } else if (char === '?') {
            source += '[^/]';
        } else {
            source += /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
        }
    }
    return source;
}

function escapeRegExp(value: string): string {
    return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

type ExcludeMatcher = (path: string) => boolean;

function compileExcludeMatchers(patterns: string[], base: string): ExcludeMatcher[] {
    return patterns.map(rawPattern => {
        const posix = toPosixPath(rawPattern);
        const absolutePattern = isAbsolute(posix);
        const normalized = normalizePath(absolutePattern ? posix : posix.replace(/^\.\//, ''));
        if (!/[?*]/.test(normalized)) {
            const targetPath = normalizePath(absolutePattern ? normalized : joinPaths(base, normalized));
            const targets = [targetPath];
            try {
                const real = normalizePath(toPosixPath(fs.realpath(targetPath)));
                if (real !== targetPath) targets.push(real);
            } catch { /* a missing exclusion can still match lexically */ }
            const keys = targets.map(target => isWindows ? target.toLowerCase() : target);
            return (path: string) => {
                const candidate = isWindows ? path.toLowerCase() : path;
                return keys.some(target => candidate === target ||
                    candidate.startsWith(target.endsWith('/') ? target : `${target}/`));
            };
        }
        const wildcard = normalized.search(/[?*]/);
        const slash = normalized.lastIndexOf('/', wildcard);
        let literalPrefix = slash <= 0
            ? (absolutePattern ? '/' : '')
            : normalized.slice(0, slash);
        if (absolutePattern && /^[A-Za-z]:$/.test(literalPrefix)) literalPrefix += '/';
        const globSuffix = slash < 0 ? normalized : normalized.slice(slash + 1);
        const resolvedPrefix = absolutePattern
            ? literalPrefix
            : normalizePath(joinPaths(base, literalPrefix));
        const prefixes = new Set([resolvedPrefix]);
        try {
            prefixes.add(normalizePath(toPosixPath(fs.realpath(resolvedPrefix))));
        } catch { /* retain lexical matching when the literal prefix is missing */ }
        const patterns = [...prefixes].map(prefix => new RegExp(
            `^${escapeRegExp(prefix.replace(/\/$/, ''))}/${globSource(globSuffix)}$`,
            isWindows ? 'i' : '',
        ));
        return (path: string) => {
            let candidate = path;
            while (true) {
                if (patterns.some(pattern => pattern.test(candidate))) return true;
                const slash = candidate.lastIndexOf('/');
                if (slash < 0) return false;
                candidate = candidate.slice(0, slash);
            }
        };
    });
}

function isExcluded(path: string, matchers: ExcludeMatcher[]): boolean {
    if (!matchers.length) return false;
    const lexical = normalizePath(toPosixPath(path));
    if (matchers.some(matcher => matcher(lexical))) return true;
    try {
        const real = normalizePath(toPosixPath(fs.realpath(path)));
        return real !== lexical && matchers.some(matcher => matcher(real));
    } catch {
        return false;
    }
}

function isBunTestSource(path: string, config: Partial<ConfigOptions>): boolean {
    const extension = moduleExtension(path);
    const language = config.loaders?.[extension] ?? extension.slice(1);
    return /^(?:[cm]?[jt]s|[jt]sx)$/.test(language);
}

function* walkSync(root: string, excluded: ExcludeMatcher, bun: boolean, visited = new Set<string>()): Generator<string> {
    const directories = [root];
    for (const dir of directories) {
        // stat() follows symlinks/junctions. Without an identity set a project
        // containing `test/loop -> .` recurses until the native stack is exhausted.
        const identity = pathKey(dir);
        if (visited.has(identity)) continue;
        visited.add(identity);
        const entries = readDirOrNull(dir);
        if (!entries) continue;
        for (const name of entries.sort()) {
            if (!bun && SKIP_DIRS.has(name)) continue;
            const full = joinPaths(dir, name);
            const stat = statOrNull(full);
            if (stat?.isDirectory) {
                if (bun && (name.startsWith('.') || name.toLowerCase() === 'node_modules')) continue;
                if (excluded(full)) continue;
                if (bun) directories.push(full);
                else yield* walkSync(full, excluded, false, visited);
            } else if (stat?.isFile && (bun ? BUN_TEST_RE : DENO_TEST_RE).test(name)) {
                yield full;
            }
        }
    }
}

export function collectTests(rawPaths: string[], excludePatterns: string[] = [], bun?: TestInvocation['bun']): string[] {
    const posixCwd = cwd();
    const excludeMatchers = compileExcludeMatchers(excludePatterns, posixCwd);
    const ignores = bun?.exclude.map(compileGlobPattern);
    const excluded = (path: string) => {
        if (isExcluded(path, excludeMatchers)) return true;
        if (!ignores?.length) return false;
        const relative = relativePath(posixCwd, path) ?? path;
        return ignores.some(pattern => pattern.match(relative, true));
    };
    const explicit = !bun || rawPaths.some(path => isAbsolute(path) || /^\.{1,2}[/\\]/.test(path));
    const filters = explicit ? [] : rawPaths.map(toPosixPath);
    const roots = explicit && rawPaths.length
        ? rawPaths.map(path => {
            if (bun) return resolvePath(path);
            const norm = toPosixPath(path);
            return isAbsolute(norm) ? norm : joinPaths(posixCwd, norm);
        })
        : [bun?.root ?? posixCwd];

    // Overlapping roots (`cno test . a_test.ts`, or the same path twice) must
    // not run a file twice and inflate the tally — deno dedupes too.
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (file: string, explicit: boolean): void => {
        if (bun && !isBunTestSource(file, bun.config)) return;
        if (filters.length) {
            const relative = relativePath(posixCwd, file) ?? file;
            if (!filters.some(pattern => relative.includes(pattern))) return;
        }
        if (excluded(file)) return;
        const identity = pathKey(file);
        if (seen.has(identity)) return;
        // Explicit paths are an escape hatch for diagnostics; the marker only
        // keeps incompatible files out of recursive discovery.
        if (!explicit && !isCnoHostTest(file)) return;
        seen.add(identity);
        out.push(file);
    };
    for (const root of roots) {
        const stat = statOrNull(root);
        if (!stat && bun && roots.length === 1) {
            console.error(explicit
                ? `error: Test filter "${rawPaths[0]}" had no matches`
                : `error: Failed to scan non-existent root directory for tests: "${root}"`);
            throw new CliExit(1);
        }
        if (stat?.isFile) {
            push(root, true);
        } else if (stat?.isDirectory && !isExcluded(root, excludeMatchers)) {
            for (const file of walkSync(root, excluded, !!bun)) push(file, false);
        }
    }
    return out;
}

// ─── Runner ─────────────────────────────────────────────────────────────────

// Small seeded PRNG so a failing shuffled order can be replayed from the seed.
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function shuffleFiles<T>(files: T[], seed: number): T[] {
    const random = mulberry32(seed);
    const out = files.slice();
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
}

function shuffleSeed(raw: string | boolean): number | null {
    if (raw === true) return Math.floor(Math.random() * 0x100000000);
    if (typeof raw !== 'string') return null;
    const value = Number(raw);
    return raw.length > 0 && Number.isSafeInteger(value) && value >= 0 && value <= 0xFFFFFFFF
        ? value
        : null;
}

/**
 * --jobs/-j and --parallel are Deno spellings of --concurrency; when mixed,
 * the documented precedence is concurrency > jobs > parallel.
 */
function concurrencyFamily(flags: Record<string, string | boolean>): [string, string | boolean | undefined] {
    for (const name of ['concurrency', 'jobs', 'parallel'] as const) {
        const value = flags[name];
        if (value === undefined) continue;
        // Bare `--parallel` just means "run in parallel" at the default width;
        // an inline `--parallel=false` reads as "not requested".
        if (name === 'parallel' && typeof value === 'boolean') return [name, undefined];
        return [name, value];
    }
    return ['concurrency', undefined];
}

interface FailedTest {
    name: string;
    error?: string;
}

interface TestResult {
    file:         string;
    passed:       boolean;
    matches?:     number;
    duration:     number;
    error?:       unknown;
    failedTests:  FailedTest[];
}


function failureText(error: unknown): string {
    if (typeof error === 'string') return error;
    if (isRecord(error)) {
        const message = error.message;
        const name = typeof error.name === 'string' ? error.name : 'Error';
        const detail = typeof message === 'string' && message ? `${name}: ${message}` : undefined;
        const stack = error.stack;
        if (typeof stack === 'string' && stack) {
            return detail && !stack.includes(detail) ? `${detail}\n${stack}` : stack;
        }
        if (detail) return detail;
    }
    return String(error);
}

function parseFailedTests(value: unknown): FailedTest[] {
    if (!Array.isArray(value)) return [];
    return value.map((t): FailedTest => {
        if (!isRecord(t)) return { name: String(t) };
        return {
            name: typeof t.name === 'string' ? t.name : String(t),
            // JSON revive leaves a bare object; render its message/stack instead
            // of "[object Object]".
            error: t.error ? failureText(t.error) : undefined,
        };
    });
}

function errorText(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    return failureText(value);
}

interface BunTestModule {
    readonly config: Partial<ConfigOptions>;
    readonly preloads: readonly string[];
}

export interface TestInvocation {
    kernelArgs: string[];
    commandArgs: string[];
    bun?: BunTestContext & BunTestModule & { readonly seed?: number };
}

export interface TestChildArgs {
    cli: ParsedCli;
    /** User arguments exposed to the test module through Deno.args. */
    scriptArgs: string[];
    bun?: BunTestModule & {
        options: BunTestRuntimeOptions & { shuffle?: <T>(items: T[]) => T[] };
    };
}

function childEnv(flags: Record<string, string | boolean>, invocation: TestInvocation): Record<string, string> {
    const bun = invocation.bun;
    // spawn's env replaces rather than merges; carry the full parent env.
    const env: Record<string, string> = {
        ...os.environ(),
        [TEST_CHILD_ENV]: JSON.stringify({
            version: 1,
            kernelArgs: invocation.kernelArgs,
            commandArgs: invocation.commandArgs,
            bun: bun && { config: bun.config, preloads: bun.preloads, options: bun.options, seed: bun.seed },
        }),
    };
    const cacheDir = flags['cache-dir'];
    if (typeof cacheDir === 'string') env.CTS_CACHE_DIR = cacheDir;
    return env;
}

export function parseTestChildArgs(scriptArgs: string[], serializedInvocation: string): TestChildArgs {
    let data: unknown;
    try {
        data = JSON.parse(serializedInvocation);
    } catch {
        throw new Error('Invalid test child argument protocol');
    }
    const stringArray = (value: unknown): value is string[] =>
        Array.isArray(value) && value.every(token => typeof token === 'string');
    if (!isRecord(data) || data.version !== 1 ||
        !stringArray(data.kernelArgs) || !stringArray(data.commandArgs)) {
        throw new Error('Invalid test child argument protocol');
    }
    let bun: TestChildArgs['bun'];
    if (data.bun !== undefined) {
        const raw = data.bun;
        const config = isRecord(raw) ? decodeWorkerRuntimeConfig(raw.config) : undefined;
        if (!isRecord(raw) || !config?.bun || !stringArray(raw.preloads) || !isRecord(raw.options)) {
            throw new Error('Invalid Bun test child argument protocol');
        }
        const { globals, only, todo, onlyFailures, timeout, retry, bail } = raw.options;
        const seed = raw.seed;
        const numericOption = (value: unknown): value is number | undefined => value === undefined ||
            (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff);
        if (typeof globals !== 'boolean' || typeof only !== 'boolean' || typeof todo !== 'boolean' ||
            typeof onlyFailures !== 'boolean' || !numericOption(timeout) || !numericOption(retry) ||
            !numericOption(bail) || bail === 0 || !numericOption(seed)) {
            throw new Error('Invalid Bun test child options');
        }
        bun = {
            config, preloads: raw.preloads,
            options: {
                globals, only, todo, onlyFailures, timeout, retry, bail,
                shuffle: seed === undefined ? undefined : items => shuffleFiles(items, seed),
            },
        };
    }
    const command = bun ? ['bun', 'test'] : ['test'];
    const cli = parseArgv([...data.kernelArgs, ...command, ...data.commandArgs]);
    if ((bun ? !(cli.cmd === 'bun' && cli.bunCommand === 'test') : cli.cmd !== 'test') || cli.positional.length !== 0 ||
        cli.kernelArgs.length !== data.kernelArgs.length ||
        cli.commandArgs.length !== data.commandArgs.length) {
        throw new Error('Invalid test child argument regions');
    }
    return { cli, scriptArgs: scriptArgs.slice(), bun };
}

function parseConcurrency(value: string | boolean | undefined): number | null {
    if (value === undefined) return 4;
    // A garbage value silently falling back to 4 hides a typo in CI configs.
    if (typeof value !== 'string') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) return null;
    return parsed;
}

async function runOne(
    file: string,
    timeoutMs: number,
    flags: Record<string, string | boolean>,
    invocation: TestInvocation,
    scriptArgs: string[],
): Promise<TestResult> {
    const start = performance.now();
    let child: ReturnType<typeof process.spawn>;
    try {
        child = process.spawn([os.exePath, file, ...scriptArgs], {
            stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', ipc: true,
            env: childEnv(flags, invocation),
        });
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const exeExists = fs.exists(os.exePath);
        const fileExists = fs.exists(file);
        return {
            file,
            passed: false,
            duration: performance.now() - start,
            error: `failed to spawn test worker: ${msg} (exe=${os.exePath}, exeExists=${exeExists}, file=${file}, fileExists=${fileExists})`,
            failedTests: [],
        };
    }
    const waitPromise = child.wait();
    let waitFailure: { error: unknown } | undefined;
    void waitPromise.catch(error => { waitFailure = { error }; });
    const cleanupSignals = new Set<CModuleSignals.Signal>();
    let settlement: Promise<CModuleProcess.ExitInfo | undefined> | undefined;
    const settle = (): Promise<CModuleProcess.ExitInfo | undefined> =>
        settlement ??= settleChild(child, waitPromise, undefined, signal => { cleanupSignals.add(signal); });
    if (!child.ipc) {
        killChildQuietly(child);
        await settle();
        return {
            file,
            passed: false,
            duration: performance.now() - start,
            error: 'test worker result pipe was not created',
            failedTests: [],
        };
    }
    const resultReader = readTestChildResult(child.ipc);
    try {
        const report = resultReader.outcome.then((value) => ({ kind: 'report' as const, value }));
        const toResult = async (received: TestChildMessage): Promise<TestResult> => {
            const info = await settle();
            let lifecycleError: string | undefined;
            if (waitFailure) {
                lifecycleError = `test worker wait failed: ${errorText(waitFailure.error) ?? String(waitFailure.error)}`;
            } else if (info === undefined) {
                lifecycleError = 'test worker did not exit after reporting a result';
            } else if ((info.exit_status !== 0 || info.term_signal !== null)
                && (info.term_signal === null || !cleanupSignals.has(info.term_signal))) {
                lifecycleError = `test worker exited (code=${info.exit_status}, signal=${info.term_signal ?? 'none'}) after reporting a result`;
            }
            const reportedError = errorText(received.error);
            const failedTests = parseFailedTests(received.failedTests);
            return {
                file,
                passed: received.passed === true && lifecycleError === undefined,
                matches: received.matches,
                duration: performance.now() - start,
                error: lifecycleError === undefined ? received.error
                    : reportedError ? `${reportedError}\n${lifecycleError}` : lifecycleError,
                failedTests,
            };
        };
        let timeoutId: number | undefined;
        const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
            timeoutId = timers.setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
        });
        let outcome = await Promise.race([
            report,
            waitPromise.then((info) => ({ kind: 'exit' as const, info }), (error) => ({ kind: 'wait-error' as const, error })),
            timeoutPromise,
        ]);
        if (timeoutId !== undefined) timers.clearTimeout(timeoutId);

        if (outcome.kind === 'timeout') {
            killChildQuietly(child);
            return {
                file,
                passed: false,
                // Cleanup runs in finally; the timeout itself remains the
                // useful duration rather than signal/reap grace time.
                duration: performance.now() - start,
                error: `test worker timed out after ${timeoutMs}ms without reporting a result`,
                failedTests: [],
            };
        }
        // A child can exit before already-buffered result bytes are dispatched;
        // give the reader a short grace turn before calling the report missing.
        if (outcome.kind === 'exit' || outcome.kind === 'wait-error') {
            let graceTimer: number | undefined;
            const grace = await Promise.race([
                report,
                new Promise<{ kind: 'grace' }>((resolve) => {
                    graceTimer = timers.setTimeout(() => resolve({ kind: 'grace' }), 100);
                }),
            ]);
            if (graceTimer !== undefined) timers.clearTimeout(graceTimer);
            if (grace.kind === 'report') outcome = grace;
        }

        if (outcome.kind === 'report') {
            if (outcome.value.kind === 'result') {
                return await toResult(outcome.value.message);
            }
            if (outcome.value.kind === 'error') {
                throw new Error(`test worker result pipe failed: ${errorText(outcome.value.error) ?? String(outcome.value.error)}`);
            }
            const info = await settle();
            throw new Error(`test worker exited (code=${info?.exit_status ?? 'unknown'}, signal=${info?.term_signal ?? 'none'}) without reporting a result`);
        }

        if (resultReader.message !== undefined) return await toResult(resultReader.message);
        if (outcome.kind === 'wait-error') {
            throw new Error(`test worker wait failed: ${errorText(outcome.error) ?? String(outcome.error)}`);
        }
        throw new Error(`test worker exited (code=${outcome.info.exit_status}, signal=${outcome.info.term_signal ?? 'none'}) without reporting a result`);
    } catch (e) {
        return { file, passed: false, duration: performance.now() - start, error: e, failedTests: [] };
    } finally {
        resultReader.close();
        await settle();
    }
}

async function runAll(
    files: string[],
    concurrency: number,
    timeoutMs: number,
    flags: Record<string, string | boolean>,
    invocation: TestInvocation,
    scriptArgs: string[],
): Promise<TestResult[]> {
    const results: TestResult[] = [];
    let nextIndex = 0;
    const workers: Promise<void>[] = [];
    const bun = invocation.bun;
    const runs = bun?.rerunEach ?? 1;
    const bail = flags['fail-fast'] === true ? 1 : bun?.options.bail;
    let failures = 0;

    async function worker(): Promise<void> {
        while (nextIndex < files.length) {
            const index = nextIndex++;
            for (let attempt = 0; attempt < runs; attempt++) {
                const child = bun && bail && failures > 0
                    ? { ...invocation, bun: { ...bun, options: { ...bun.options, bail: bail - failures } } }
                    : invocation;
                const result = await runOne(files[index]!, timeoutMs, flags, child, scriptArgs);
                results[index * runs + attempt] = result;
                if (!result.passed) failures += Math.max(1, result.failedTests.length);
                if (bail && failures >= bail) {
                    nextIndex = files.length;
                    return;
                }
            }
        }
    }

    for (let i = 0; i < Math.min(concurrency, files.length); i++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return results;
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export async function runTest(
    rawPaths: string[],
    flags: Record<string, string | boolean>,
    invocation: TestInvocation,
    inspectorEnabled = false,
    excludePatterns: string[] = [],
): Promise<void> {
    const bun = invocation.bun;
    const separator = bun ? -1 : rawPaths.indexOf('--');
    const paths = separator < 0 ? rawPaths : rawPaths.slice(0, separator);
    const scriptArgs = separator < 0 ? [] : rawPaths.slice(separator + 1);
    let files = collectTests(paths, excludePatterns, bun);

    if (!files.length) {
        if (flags['permit-no-files'] === true) {
            console.log(`${C.green('✔')} 0/0`);
            return;
        }
        console.error('error: No test modules found');
        throw new CliExit(1);
    }

    // Deno's --no-run type-checks; cno has no type checker, so it only proves
    // discovery (the registry still runs per file when the suite executes).
    if (flags['no-run'] === true) {
        console.log(`found ${files.length} test module${files.length === 1 ? '' : 's'}`);
        return;
    }

    const shuffleRaw = bun?.shuffle ?? flags['shuffle'];
    // An inline `--shuffle=false` reads as "not requested" for this
    // optional-value flag; only a real seed string needs validation.
    if (shuffleRaw !== undefined && shuffleRaw !== false) {
        const seed = shuffleSeed(shuffleRaw);
        if (seed === null) {
            console.error(`error: --shuffle seed must be an integer from 0 to 4294967295, got ${String(shuffleRaw)}`);
            throw new CliExit(1);
        }
        // Print the effective seed so a failing order can be replayed exactly.
        console.error(`cno test: shuffling test file order (seed ${seed})`);
        files = shuffleFiles(files, seed);
        if (bun) invocation = { ...invocation, bun: { ...bun, seed } };
    }

    const [concurrencyName, concurrencyRaw] = concurrencyFamily(flags);
    const requestedConcurrency = concurrencyName === 'parallel' && bun?.parallel !== undefined ? bun.parallel
        : parseConcurrency(concurrencyRaw ?? (bun && !flags.parallel ? '1' : undefined));
    if (requestedConcurrency === null) {
        console.error(`error: --${concurrencyName} must be a positive integer, got ${String(concurrencyRaw)}`);
        throw new CliExit(1);
    }
    const timeoutMs = resolveChildTimeoutMs(flags, !!bun);
    if (timeoutMs === null) {
        console.error(`error: --timeout must be a positive integer (milliseconds), got ${String(flags['timeout'])}`);
        throw new CliExit(1);
    }
    // Each file is a child and `--inspect*` is forwarded to all of them, so
    // concurrency > 1 would make every child but the first hit EADDRINUSE.
    const serial = flags['fail-fast'] === true || !!bun?.options.bail || inspectorEnabled;
    const concurrency = serial ? 1 : Math.min(files.length, requestedConcurrency);

    console.log(`${C.dim('Running')} ${files.length} test file${files.length === 1 ? '' : 's'} (concurrency=${concurrency})`);
    console.log('');

    const results = await runAll(files, concurrency, timeoutMs, flags, invocation, scriptArgs);

    let passed = 0, failed = 0;
    const allFailed: Array<{ file: string; tests: FailedTest[] }> = [];

    for (const r of results) {
        const label = r.passed
            ? C.green('PASS')
            : C.red('FAIL');
        const ms = C.dim(`${r.duration.toFixed(2)}ms`);
        const cwdPrefix = cwd() + '/';
        const rel = r.file.startsWith(cwdPrefix) ? r.file.slice(cwdPrefix.length) : r.file;
        if (!r.passed || !bun?.options.onlyFailures) console.log(`  ${label}  ${rel}  ${ms}`);
        if (r.passed) passed++; else failed++;
        const fileError = errorText(r.error);
        const failures = fileError
            ? [{ name: 'test module failed', error: fileError }, ...r.failedTests]
            : r.failedTests;
        if (failures.length) allFailed.push({ file: rel, tests: failures });
    }

    // Aggregate failures on the main thread to match Deno's output style.
    if (allFailed.length) {
        console.log('');
        console.log(C.red('Failed tests:'));
        for (const { file, tests } of allFailed) {
            for (const t of tests) {
                console.error(`  ${C.dim(file)}  ${t.name}`);
                if (t.error) console.error(`    ${C.dim(t.error)}`);
            }
        }
    }

    console.log('');
    const total = results.length;
    if (bun && !failed && flags.filter && flags['permit-no-files'] !== true &&
        results.some(result => result.matches === 0) && !results.some(result => result.matches)) {
        console.error(`error: No tests matched the pattern "${flags.filter}"`);
        throw new CliExit(1);
    }
    const summary = `${passed}/${total}`;
    if (failed > 0) {
        console.log(C.red(`✖ ${summary}`));
        throw new CliExit(1);
    } else {
        console.log(C.green(`✔ ${summary}`));
    }
}
