import { cwd, isAbsolute, joinPaths, normalizePath, toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import { parseArgv, type ParsedCli } from '../cli';
import { CliExit } from '../command-error';
import { C } from '../help';
import { readTestChildResult, type TestChildMessage } from './test-result-pipe';
import { readEnv } from '../env';
import { isRecord } from '../../cts/src/utils/misc';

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
function resolveChildTimeoutMs(flags: Record<string, string | boolean>): number | null {
    const raw = flags['timeout'];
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
const TEST_RE = /[._]test\.[jt]sx?$/;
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

function* walkSync(dir: string, matchers: ExcludeMatcher[], visited = new Set<string>()): Generator<string> {
    if (isExcluded(dir, matchers)) return;
    // stat() follows symlinks/junctions. Without an identity set a project
    // containing `test/loop -> .` recurses until the native stack is exhausted.
    const identity = pathKey(dir);
    if (visited.has(identity)) return;
    visited.add(identity);

    const entries = readDirOrNull(dir);
    if (!entries) return;
    for (const e of entries.sort()) {
        if (SKIP_DIRS.has(e)) continue;
        const full = joinPaths(dir, e);
        const s = statOrNull(full);
        if (!s) continue;
        if (s.isDirectory) {
            yield* walkSync(full, matchers, visited);
        } else if (s.isFile && TEST_RE.test(e)) {
            yield full;
        }
    }
}

export function collectTests(rawPaths: string[], excludePatterns: string[] = []): string[] {
    const posixCwd = cwd();
    const excludeMatchers = compileExcludeMatchers(excludePatterns, posixCwd);
    const roots = rawPaths.length
        ? rawPaths.map(p => {
            const norm = toPosixPath(p);
            return isAbsolute(norm) ? norm : joinPaths(posixCwd, norm);
        })
        : [posixCwd];

    // Overlapping roots (`cno test . a_test.ts`, or the same path twice) must
    // not run a file twice and inflate the tally — deno dedupes too.
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (file: string, explicit: boolean): void => {
        if (isExcluded(file, excludeMatchers)) return;
        const identity = pathKey(file);
        if (seen.has(identity)) return;
        // Explicit paths are an escape hatch for diagnostics; the marker only
        // keeps incompatible files out of recursive discovery.
        if (!explicit && !isCnoHostTest(file)) return;
        seen.add(identity);
        out.push(file);
    };
    for (const r of roots) {
        const s = statOrNull(r);
        if (!s) continue;
        if (s.isFile) {
            push(r, true);
        } else if (s.isDirectory) {
            for (const file of walkSync(r, excludeMatchers)) push(file, false);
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

export function shuffleFiles(files: string[], seed: number): string[] {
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

export interface TestInvocation {
    kernelArgs: string[];
    commandArgs: string[];
}

export interface TestChildArgs {
    cli: ParsedCli;
    /** User arguments exposed to the test module through Deno.args. */
    scriptArgs: string[];
}

function childEnv(flags: Record<string, string | boolean>, invocation: TestInvocation): Record<string, string> {
    // spawn's env replaces rather than merges; carry the full parent env.
    const env: Record<string, string> = {
        ...os.environ(),
        [TEST_CHILD_ENV]: JSON.stringify({
            version: 1,
            kernelArgs: invocation.kernelArgs,
            commandArgs: invocation.commandArgs,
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
    const cli = parseArgv([...data.kernelArgs, 'test', ...data.commandArgs]);
    if (cli.cmd !== 'test' || cli.positional.length !== 0 ||
        cli.kernelArgs.length !== data.kernelArgs.length ||
        cli.commandArgs.length !== data.commandArgs.length) {
        throw new Error('Invalid test child argument regions');
    }
    return { cli, scriptArgs: scriptArgs.slice() };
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
    const failFast = flags['fail-fast'] === true;

    async function worker(): Promise<void> {
        while (nextIndex < files.length) {
            const index = nextIndex++;
            const result = await runOne(files[index]!, timeoutMs, flags, invocation, scriptArgs);
            results[index] = result;
            if (failFast && !result.passed) {
                nextIndex = files.length;
                return;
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
    const separator = rawPaths.indexOf('--');
    const paths = separator < 0 ? rawPaths : rawPaths.slice(0, separator);
    const scriptArgs = separator < 0 ? [] : rawPaths.slice(separator + 1);
    let files = collectTests(paths, excludePatterns);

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

    const shuffleRaw = flags['shuffle'];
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
    }

    const [concurrencyName, concurrencyRaw] = concurrencyFamily(flags);
    const requestedConcurrency = parseConcurrency(concurrencyRaw);
    if (requestedConcurrency === null) {
        console.error(`error: --${concurrencyName} must be a positive integer, got ${String(concurrencyRaw)}`);
        throw new CliExit(1);
    }
    const timeoutMs = resolveChildTimeoutMs(flags);
    if (timeoutMs === null) {
        console.error(`error: --timeout must be a positive integer (milliseconds), got ${String(flags['timeout'])}`);
        throw new CliExit(1);
    }
    // Each file is a child and `--inspect*` is forwarded to all of them, so
    // concurrency > 1 would make every child but the first hit EADDRINUSE.
    const serial = flags['fail-fast'] === true || inspectorEnabled;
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
        console.log(`  ${label}  ${rel}  ${ms}`);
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
    const summary = `${passed}/${total}`;
    if (failed > 0) {
        console.log(C.red(`✖ ${summary}`));
        throw new CliExit(1);
    } else {
        console.log(C.green(`✔ ${summary}`));
    }
}
