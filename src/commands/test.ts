import { compileGlobPattern } from '../../cno/src/utils/glob-pattern';
import { Queue } from '../../cno/src/utils/queue';
import { cwd, isAbsolute, joinPaths, moduleExtension, normalizePath, relativePath, resolvePath, toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import { isRecord } from '../../cts/src/utils/misc';
import type { ConfigOptions } from '../../cts/src/types';
import type { BunTestContext, BunTestRuntimeOptions } from '../bun-runtime';
import { parseArgv, type ParsedCli } from '../cli';
import { decodeWorkerRuntimeConfig } from '../config';
import { CliExit } from '../command-error';
import { C } from '../help';
import { readTestChildResult, type TestChildMessage, type TestResultPipeReader } from './test-result-pipe';
import { readEnv } from '../env';

const os = import.meta.use('os');
const console = import.meta.use('console');
const process = import.meta.use('process');
const fs = import.meta.use('fs');
const timers = import.meta.use('timers');
const engine = import.meta.use('engine');
const sysError = import.meta.use('error');
const signals = import.meta.use('signals');

const DEFAULT_CHILD_TIMEOUT_MS = 60_000;

function resolveChildTimeoutMs(flags: Record<string, string | boolean>, bun: boolean): number | null {
    const raw = bun ? undefined : flags['timeout'];
    if (raw !== undefined) {
        if (typeof raw !== 'string') return null;
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value <= 0) return null;
        return value;
    }
    const envRaw = readEnv('CNO_TEST_CHILD_TIMEOUT_MS');
    if (envRaw) {
        const value = Number(envRaw);
        if (Number.isFinite(value) && value >= 0) return Math.floor(value);
    }
    return DEFAULT_CHILD_TIMEOUT_MS;
}

export const TEST_CHILD_ENV = '__CNO_TEST_CHILD';

const DENO_TEST_RE = /[._]test\.[jt]sx?$/;
const BUN_TEST_RE = /[._](?:test|spec)\.[^./]+$/i;
const CNO_HOST_FALSE_RE = /^[ \t]*\/\/[ \t]*@cno-host:[ \t]*false[ \t]*\r?$/m;
const HOST_MARKER_BYTES = 1024;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'build_release']);

function isNotFound(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const code = (error as { code?: unknown }).code;
    return code === sysError.errno.ENOENT || code === 'ENOENT';
}

function statOrNull(path: string): CModuleFS.Stats | null {
    try {
        return fs.stat(path);
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}

function isCnoHostTest(path: string, bytes: Uint8Array): boolean {
    let fd: number | undefined;
    try {
        fd = fs.open(path, 'r');
        let count = 0;
        while (count < bytes.byteLength) {
            const read = fs.read(fd, count ? bytes.subarray(count) : bytes);
            if (read <= 0) break;
            count += read;
        }
        const end = Math.min(count, HOST_MARKER_BYTES);
        const marker = bytes.indexOf(0x40);
        if (marker < 0 || marker >= end) return true;
        let header = engine.decodeString(bytes.subarray(0, end));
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

async function waitWithin<T>(pending: Promise<T> | undefined, ms: number): Promise<T | undefined> {
    let timer: number;
    const timeout = new Promise<undefined>(resolve => {
        timer = timers.setTimeout(() => resolve(undefined), ms);
    });
    if (!pending) return timeout;
    try {
        return await Promise.race([pending, timeout]);
    } finally {
        timers.clearTimeout(timer!);
    }
}

export async function settleChild(
    child: KillableChild,
    waitPromise: Promise<CModuleProcess.ExitInfo>,
    delays: readonly [initial: number, term: number, kill: number] = [500, 1000, 1000],
    onKill?: (signal: CModuleSignals.Signal) => void,
): Promise<CModuleProcess.ExitInfo | undefined> {
    let exit: Promise<CModuleProcess.ExitInfo | undefined> | undefined = waitPromise.catch(() => {
        exit = undefined;
        return undefined;
    });
    const initial = await waitWithin(exit, delays[0]);
    if (initial) return initial;
    onKill?.(signals.signals.SIGTERM);
    killChildQuietly(child);
    const terminated = await waitWithin(exit, delays[1]);
    if (terminated) return terminated;
    onKill?.(signals.signals.SIGKILL);
    killChildQuietly(child, signals.signals.SIGKILL);
    return waitWithin(exit, delays[2]);
}

function tryRealPath(path: string): string | undefined {
    try { return normalizePath(fs.realpath(path)); } catch { return undefined; }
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

function compileExclusions(patterns: string[], base: string): RegExp[] {
    const matchers: RegExp[] = [];
    for (const raw of patterns) {
        const normalized = normalizePath(raw);
        const wildcard = normalized.search(/[?*]/);
        const split = wildcard < 0 ? normalized.length : normalized.lastIndexOf('/', wildcard);
        let prefix = split < 0 ? '' : normalized.slice(0, split);
        if (isAbsolute(normalized)) {
            if (prefix === '' || /^[A-Za-z]:$/.test(prefix)) prefix += '/';
        } else {
            prefix = normalizePath(joinPaths(base, prefix));
        }
        const suffix = wildcard < 0 ? '' : globSource(normalized.slice(split + 1));
        for (const target of new Set([prefix, tryRealPath(prefix) ?? prefix])) {
            const source = suffix ? escapeRegExp(joinPaths(target, '/')) + suffix : escapeRegExp(target);
            const boundary = !suffix && target.endsWith('/') ? '' : '(?:/|$)';
            matchers.push(new RegExp('^' + source + boundary, isWindows ? 'i' : ''));
        }
    }
    return matchers;
}

function isBunTestSource(path: string, config: Partial<ConfigOptions>): boolean {
    const extension = moduleExtension(path);
    const language = config.loaders?.[extension] ?? extension.slice(1);
    return /^(?:[cm]?[jt]s|[jt]sx)$/.test(language);
}

export function collectTests(rawPaths: string[], excludePatterns: string[] = [], bun?: TestInvocation['bun']): string[] {
    const posixCwd = cwd();
    const exclusions = compileExclusions(excludePatterns, posixCwd);
    const ignores = bun?.exclude.map(compileGlobPattern) ?? [];
    const explicit = !bun || rawPaths.some(path => isAbsolute(path) || /^\.{1,2}[/\\]/.test(path));
    const filters = explicit ? [] : rawPaths.map(toPosixPath);
    const roots = explicit && rawPaths.length
        ? rawPaths.map(path => {
            if (bun) return resolvePath(path);
            const norm = toPosixPath(path);
            return isAbsolute(norm) ? norm : joinPaths(posixCwd, norm);
        })
        : [bun?.root ?? posixCwd];

    const header = new Uint8Array(HOST_MARKER_BYTES + 1);
    const testFile = bun ? BUN_TEST_RE : DENO_TEST_RE;
    const isCandidate = ({ isFile, name }: CModuleFS.DirEnt) => isFile ? testFile.test(name) : !!bun || !SKIP_DIRS.has(name);
    const visited = new Set<string>();
    const seen = new Set<string>();
    const out: string[] = [];
    type Entry = { path: string; isFile: boolean; canonical?: string };
    const pending: Queue<Entry> | Entry[] = bun ? new Queue() : [];
    for (const root of roots) {
        const stat = statOrNull(root);
        if (!stat && bun && roots.length === 1) {
            console.error(explicit
                ? `error: Test filter "${rawPaths[0]}" had no matches`
                : `error: Failed to scan non-existent root directory for tests: "${root}"`);
            throw new CliExit(1);
        }
        if (!stat?.isFile && !stat?.isDirectory) continue;
        visited.clear();
        pending.push({ path: root, isFile: stat.isFile });
        while (pending.length) {
            const { path, isFile, canonical } = pending instanceof Queue ? pending.shift()! : pending.pop()!;
            if (isFile && bun && !isBunTestSource(path, bun.config)) continue;
            if ((isFile && filters.length) || (ignores.length && (isFile || path !== root))) {
                const relative = relativePath(posixCwd, path) ?? path;
                if (isFile && filters.length && !filters.some(pattern => relative.includes(pattern))) continue;
                if (ignores.some(pattern => pattern.match(relative, true))) continue;
            }
            const resolved = canonical ?? tryRealPath(path);
            const real = resolved ?? normalizePath(path);
            if (exclusions.length) {
                const lexical = real === path ? path : normalizePath(path);
                if (exclusions.some(pattern => pattern.test(lexical) || (real !== lexical && pattern.test(real)))) continue;
            }
            const key = isWindows ? real.toLowerCase() : real;
            if (isFile) {
                if (seen.has(key) || (path !== root && !isCnoHostTest(path, header))) continue;
                seen.add(key);
                out.push(path);
                continue;
            }
            if (visited.has(key)) continue;
            visited.add(key);
            let entries: CModuleFS.DirEnt[];
            try {
                entries = fs.readdir(path, true).filter(isCandidate);
            } catch (error) {
                if (isNotFound(error)) continue;
                throw error;
            }
            entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
            if (!bun) entries.reverse();
            for (const entry of entries) {
                const { name } = entry;
                const child = joinPaths(path, name);
                const known = entry.isFile || entry.isDirectory;
                const info = known ? entry : statOrNull(child);
                if (info?.isDirectory) {
                    if (bun && (name.startsWith('.') || name.toLowerCase() === 'node_modules')) continue;
                } else if (!info?.isFile || (!known && !testFile.test(name))) continue;
                let childReal: string | undefined;
                if (known && resolved && !name.includes('\\')) {
                    childReal = resolved === path ? child : joinPaths(resolved, name);
                }
                pending.push({ path: child, isFile: info.isFile, canonical: childReal });
            }
        }
    }
    return out;
}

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

function concurrencyFamily(flags: Record<string, string | boolean>): [string, string | boolean | undefined] {
    for (const name of ['concurrency', 'jobs', 'parallel'] as const) {
        const value = flags[name];
        if (value === undefined) continue;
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
    if (typeof value !== 'string') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) return null;
    return parsed;
}

async function runOne(
    file: string,
    timeoutMs: number,
    env: Record<string, string>,
    scriptArgs: string[],
    activeWorkers: Set<(signal: CModuleSignals.Signal) => void>,
): Promise<TestResult | undefined> {
    const start = performance.now();
    let child: ReturnType<typeof process.spawn>;
    try {
        child = process.spawn([os.exePath, file, ...scriptArgs], {
            stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', ipc: true,
            env,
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
    let waitPromise: Promise<CModuleProcess.ExitInfo>;
    try {
        waitPromise = child.wait();
    } catch (error) {
        waitPromise = Promise.reject(error);
    }
    let waitFailure: { error: unknown } | undefined;
    void waitPromise.catch(error => { waitFailure = { error }; });
    const cleanupSignals = new Set<CModuleSignals.Signal>();
    let settlement: Promise<CModuleProcess.ExitInfo | undefined> | undefined;
    const settle = (): Promise<CModuleProcess.ExitInfo | undefined> =>
        settlement ??= settleChild(child, waitPromise, undefined, signal => { cleanupSignals.add(signal); });
    const cancellation = Promise.withResolvers<undefined>();
    let interrupted = false;
    const cancel = (signal: CModuleSignals.Signal): void => {
        interrupted = true;
        killChildQuietly(child, signal);
        cancellation.resolve(undefined);
    };
    activeWorkers.add(cancel);
    let resultReader: TestResultPipeReader | undefined;
    try {
        if (!child.ipc) {
            killChildQuietly(child);
            throw new Error('test worker result pipe was not created');
        }
        resultReader = readTestChildResult(child.ipc);
        const toResult = async (received: TestChildMessage): Promise<TestResult> => {
            const info = await settle();
            let lifecycleError: string | undefined;
            if (waitFailure) {
                lifecycleError = `test worker wait failed: ${failureText(waitFailure.error)}`;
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
        const exit = waitPromise.then(
            info => ({ kind: 'exit' as const, info }),
            error => ({ kind: 'wait-error' as const, error }),
        );
        let outcome = await waitWithin(Promise.race([resultReader.outcome, exit, cancellation.promise]), timeoutMs);
        if (interrupted) return undefined;
        if (!outcome) {
            killChildQuietly(child);
            return {
                file,
                passed: false,
                duration: performance.now() - start,
                error: `test worker timed out after ${timeoutMs}ms without reporting a result`,
                failedTests: [],
            };
        }
        // A child can exit before its buffered result bytes arrive.
        if (outcome.kind === 'exit' || outcome.kind === 'wait-error') {
            outcome = await waitWithin(resultReader.outcome, 100) ?? outcome;
        }
        if (outcome.kind === 'result') return await toResult(outcome.message);
        if (outcome.kind === 'error') throw new Error(`test worker result pipe failed: ${failureText(outcome.error)}`);
        if (outcome.kind === 'closed') {
            const info = await settle();
            throw new Error(`test worker exited (code=${info?.exit_status ?? 'unknown'}, signal=${info?.term_signal ?? 'none'}) without reporting a result`);
        }
        if (resultReader.message !== undefined) return await toResult(resultReader.message);
        if (outcome.kind === 'wait-error') {
            throw new Error(`test worker wait failed: ${failureText(outcome.error)}`);
        }
        throw new Error(`test worker exited (code=${outcome.info.exit_status}, signal=${outcome.info.term_signal ?? 'none'}) without reporting a result`);
    } catch (e) {
        return { file, passed: false, duration: performance.now() - start, error: e, failedTests: [] };
    } finally {
        try {
            resultReader?.close();
        } finally {
            try {
                await settle();
            } finally {
                activeWorkers.delete(cancel);
            }
        }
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
    const baseEnv = childEnv(flags, invocation);
    const activeWorkers = new Set<(signal: CModuleSignals.Signal) => void>();
    const guards: CModuleSignals.SignalHandler[] = [];
    let interrupted: CModuleSignals.Signal | undefined;
    const errors: unknown[] = [];

    async function worker(): Promise<void> {
        while (nextIndex < files.length) {
            const index = nextIndex++;
            for (let attempt = 0; attempt < runs; attempt++) {
                const env = bun && bail && failures > 0
                    ? childEnv(flags, { ...invocation, bun: { ...bun, options: { ...bun.options, bail: bail - failures } } })
                    : baseEnv;
                const result = await runOne(files[index]!, timeoutMs, env, scriptArgs, activeWorkers);
                if (interrupted !== undefined || !result) return;
                results[index * runs + attempt] = result;
                if (!result.passed) failures += Math.max(1, result.failedTests.length);
                if (bail && failures >= bail) {
                    nextIndex = files.length;
                    return;
                }
            }
        }
    }

    try {
        for (const name of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']) {
            const signal = signals.signals[name];
            if (signal === undefined) continue;
            try {
                guards.push(signals.signal(signal, () => {
                    if (interrupted !== undefined) return;
                    interrupted = signal;
                    nextIndex = files.length;
                    for (const cancel of activeWorkers) cancel(signal);
                }));
            } catch {}
        }
        for (let index = 0; index < Math.min(concurrency, files.length); index++) {
            workers.push(worker());
        }
        for (const outcome of await Promise.allSettled(workers)) {
            if (outcome.status === 'rejected') errors.push(outcome.reason);
        }
    } finally {
        for (const guard of guards) {
            try { guard.close(); } catch (error) { errors.push(error); }
        }
    }
    if (interrupted !== undefined) {
        if (!isWindows && (bun || interrupted !== signals.signals.SIGINT)) process.kill(os.pid, interrupted);
        throw new CliExit(128 + interrupted);
    }
    if (errors.length) throw errors[0];
    return results;
}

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
    if (shuffleRaw !== undefined && shuffleRaw !== false) {
        const seed = shuffleSeed(shuffleRaw);
        if (seed === null) {
            console.error(`error: --shuffle seed must be an integer from 0 to 4294967295, got ${String(shuffleRaw)}`);
            throw new CliExit(1);
        }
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

    const cwdPrefix = cwd() + '/';
    let passed = 0, failed = 0;
    const allFailed: Array<{ file: string; tests: FailedTest[] }> = [];

    for (const r of results) {
        const label = r.passed
            ? C.green('PASS')
            : C.red('FAIL');
        const ms = C.dim(`${r.duration.toFixed(2)}ms`);
        const rel = r.file.startsWith(cwdPrefix) ? r.file.slice(cwdPrefix.length) : r.file;
        if (!r.passed || !bun?.options.onlyFailures) console.log(`  ${label}  ${rel}  ${ms}`);
        if (r.passed) passed++; else failed++;
        const fileError = errorText(r.error);
        const failures = fileError
            ? [{ name: 'test module failed', error: fileError }, ...r.failedTests]
            : r.failedTests;
        if (failures.length) allFailed.push({ file: rel, tests: failures });
    }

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
