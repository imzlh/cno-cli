/**
 * CNO-cli entry
 * 
 * @copyright iz <himzlh@163.com>
 * @license MIT
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
 * THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

// Imported from the defining modules rather than the api barrel: this is the
// startup path, so keep lazy command modules out of what it can reach.
import { fatal } from '../cts/src/errors';
import { LockStore } from '../cts/src/lock';
import type { ConfigOptions } from '../cts/src/types';
import { cwd, isAbsolute, joinPaths, resolvePath, toPosixPath } from '../cts/src/utils/path';
import { log } from '../cts/src/utils/log';
import { errMsg, isRecord } from '../cts/src/utils/misc';
import { EV, installEventReceiver, PRIORITY_FALLBACK } from '../cts/src/runtime/event-mux';
import { resources as processResources } from '../cts/src/runtime/resources';

import type { Args } from '../cno/src/utils/args';
import setArgs, { normalizeArgs } from '../cno/src/utils/args';
import { resolveObjectURLBytes } from '../cno/src/webapi/object-url';
// globalThis.console must exist before the full polyfill bootstrap loads:
// src/ command and kernel warnings print through the bare global; cts
// log/fatal go through the native console module.
import '../cno/src/webapi/console';
import { registerExtensions } from './bootstrap';
import { CliExit, commandErrorInfo } from './command-error';
import { missingFlagValues, parseArgv, unknownFlags, type ParsedCli } from './cli';
import { effectiveRuntimeFlags, prepareKernel, type KernelContext } from './kernel';
import { decodeWorkerRuntimeConfig } from './config';
import { readEnv } from './env';
import { C, showBunHelp, showHelp, showVersion } from './help';
import { publishChannel, CHANNEL_BLOB_URL_RESOLVER, CHANNEL_REQUEST_EXIT_CODE, CHANNEL_BUN_TEST_OPTIONS } from './channels';
import type { TestChildMessage } from './commands/test-result-pipe';
import type { TestChildArgs } from './commands/test';

const fs = import.meta.use('fs');
const console = import.meta.use('console');
const worker = import.meta.use('worker');
const os = import.meta.use('os');
publishChannel(CHANNEL_BLOB_URL_RESOLVER, resolveObjectURLBytes);

function looksLikeFileTarget(raw: string, dir = cwd()): boolean {
    const normalized = toPosixPath(raw);
    if (raw.startsWith('.') || normalized.includes('/') || isAbsolute(raw)) return true;
    if (!isAbsolute(raw) && /^[a-z][a-z0-9+\-.]*:/i.test(raw)) return true;
    if (/\.(?:mjs|cjs|js|jsx|ts|tsx|json)$/i.test(raw)) return true;

    return fs.exists(joinPaths(dir, normalized));
}

function makeRunArgs(
    file: string,
    args: string[] = [],
    invocation: Pick<ParsedCli, 'kernelArgs' | 'commandArgs'> = { kernelArgs: [], commandArgs: [] },
): Args {
    return normalizeArgs({
        binary: os.args[0],
        internalArgs: invocation.kernelArgs,
        action: 'run',
        actionArgs: invocation.commandArgs,
        entry: file,
        args,
    });
}

function isNodeWorkerData(value: unknown): value is Record<string, unknown> {
    return isRecord(value) && '__node_workerData' in value;
}

function isWorkerCloseError(value: unknown): boolean {
    try {
        return (isRecord(value) && value.__cno_worker_close === true)
            || (value instanceof Error && value.name === 'WorkerCloseError' && value.message === 'Worker closed');
    } catch {
        return false;
    }
}

function workerErrorInfo(error: unknown): { name: string; message: string; stack?: string } {
    try {
        if (error instanceof Error) {
            const { name, message, stack } = error;
            return { name: String(name), message: String(message), stack: typeof stack === 'string' ? stack : undefined };
        }
        return { name: 'Error', message: String(error) };
    } catch {
        return { name: 'Error', message: 'Worker initialization failed' };
    }
}

async function runEntry(
    entry: string,
    flags: Record<string, string | boolean>,
    rawArgs: Args,
    kernel: KernelContext,
    config?: Partial<ConfigOptions>,
    configPath?: string,
): Promise<void> {
    if (entry.startsWith('eval:')) {
        const { runEval } = await import('./commands/eval');
        return runEval({
            code: entry.slice(5),
            flags,
            kernel,
            rawArgs: normalizeArgs({ ...rawArgs, action: 'eval', entry: entry.slice(5) }),
            config,
        });
    }

    const { runFile } = await import('./commands/run');
    return runFile({
        file: entry, flags,
        rawArgs,
        kernel,
        config,
        configPath,
    });
}

async function listTasks(flags: Record<string, string | boolean>, prefixArgs: string[] = []): Promise<void> {
    const { printTaskList } = await import('./commands/task');
    if (!printTaskList(flags, prefixArgs)) {
        console.log('  \x1b[2mNo tasks defined.\x1b[0m');
    }
}

let cleanupStarted = false;
let requestedExitCode = 0;

/** Terminal cleanup runs after user exit/unload handlers, never after entry evaluation. */
function runProcessCleanup(): void {
    if (cleanupStarted) return;
    cleanupStarted = true;
    networkModule?.stopNetwork();
    try { LockStore.closeAll(); }
    catch (e) { log.debug('cleanup', () => `lock cleanup failed: ${e}`); }
    processResources.release();
}

function exitWithCode(code: number): never {
    os.exit(code);
    throw new Error('unreachable');
}

function currentProcessExitCode(): number | undefined {
    const code = Reflect.get(globalThis, 'process')?.exitCode;
    return typeof code === 'number' ? code : undefined;
}

/** Native exit status does not keep the event loop alive or stop pending work. */
function syncExitCode(): void {
    const code = currentProcessExitCode() ?? (requestedExitCode || undefined);
    if (code !== undefined) os.setExitCode(code);
}

function requestExitCode(code: number): void {
    if (!Number.isInteger(code) || code === 0 || requestedExitCode !== 0) return;
    requestedExitCode = code;
    syncExitCode();
}

installEventReceiver('cli-lifecycle', (name) => {
    if (name === EV.BEFORE_EXIT) syncExitCode();
    if (name === EV.EXIT) runProcessCleanup();
    return undefined;
}, PRIORITY_FALLBACK);

function validateInvocation(cli: ParsedCli): void {
    const unknown = unknownFlags(cli);
    if (unknown.length > 0) {
        for (const name of unknown) {
            console.error(`error: unexpected argument '${name}' found`);
        }
        throw new CliExit(1);
    }

    // A value flag with no value reaches its consumer as `true` and is then
    // type-guarded away, silently ignoring what the user asked for.
    const missing = missingFlagValues(cli);
    if (missing.length > 0) {
        for (const name of missing) {
            console.error(`error: a value is required for '--${name}' but none was supplied`);
        }
        throw new CliExit(1);
    }
}

// Network policy stays off the startup path unless a flag needs it.
let networkModule: typeof import('./network') | null = null;

async function applyNetworkFlags(flags: Record<string, string | boolean>): Promise<void> {
    if (!flags['system-proxy'] && !flags['skip-cert-verify']) return;
    const network = networkModule ??= await import('./network');
    network.configureTlsHooks(flags);
    // Raw TLS verification is separate from the fetch-side hooks above.
    if (flags['skip-cert-verify']) {
        const { disableRawCertVerify } = await import('../cno/src/utils/http');
        disableRawCertVerify();
    }
    if (!flags['system-proxy']) return;
    try {
        await network.startProxy();
    } catch (e) {
        console.warn(`${C.warn('!')} Configure proxy failed: ${errMsg(e)}`);
    }
}

async function dispatch(): Promise<void> {
    const cli = parseArgv(os.args.slice(1), readEnv);

    // Help/version complete before runtime preparation or other side effects.
    if (cli.flags.help === true && cli.bunCommand && cli.bunCommand !== 'pack') {
        return showBunHelp(cli.bunImplicitRun ? undefined : cli.bunCommand);
    }
    if (cli.cmd === 'help' || (cli.cmd !== 'pack' && cli.flags.help === true)) return showHelp();
    if (cli.cmd === 'version' || cli.flags.version === true) return showVersion(!!cli.bunCommand);
    if (cli.cmd === 'pack' && cli.flags.help === true) {
        const { runPack } = await import('./commands/pack');
        return runPack(cli.positional, cli.flags);
    }
    validateInvocation(cli);

    const bun = cli.bunCommand ? (await import('./bun-runtime')).loadBunRuntimeContext(cli) : undefined;
    if (bun && bun.cwd !== os.cwd) os.chdir(bun.cwd);
    setArgs(cli.rawArgs);
    const kernel = await prepareKernel(cli, { bun: !!bun, bunPreloads: bun?.preloads });
    const flags = effectiveRuntimeFlags(kernel, cli.flags);
    if (bun?.config.cachedOnly) flags['cached-only'] = true;
    await applyNetworkFlags(flags);

    switch (cli.bunCommand ?? cli.cmd) {
    case 'x': {
        const { runBunX } = await import('./commands/bun-run');
        return runBunX(cli, flags, bun?.run, { ...kernel.config, ...bun?.config });
    }
    case 'install': {
        const { runBunInstall } = await import('./commands/bun-install');
        return runBunInstall(cli, flags, kernel, bun!.config, bun!.install);
    }
    case 'eval': {
        const code = cli.positional[0];
        if (code === undefined) {
            console.error(`Usage: ${C.cyan('cno eval')} ${C.cyan('"<code>"')}`);
            exitWithCode(1);
        }
        const { runEval } = await import('./commands/eval');
        return runEval({ code, flags: cli.flags, kernel, rawArgs: cli.rawArgs, config: bun?.config });
    }
    case 'cache': {
        const { runCache } = await import('./commands/cache');
        return runCache(cli.positional, cli.flags, kernel, bun?.config);
    }
    case 'pack': {
        const { runPack } = await import('./commands/pack');
        return runPack(cli.positional, cli.flags, kernel, bun?.config);
    }
    case 'task': {
        const { runTask } = await import('./commands/task');
        return runTask(cli.positional, flags, cli.kernelArgs);
    }
    case 'exec': {
        if (bun) {
            const { runBunExec } = await import('./commands/bun-run');
            return runBunExec(cli, flags, bun.run);
        }
        // `rawArgs.entry` defaults to `repl` for commands without an
        // entry, so validate the actual exec positional explicitly.
        const [bin, ...args] = cli.positional;
        if (!bin) {
            console.error(`Usage: ${C.cyan('cno exec')} ${C.cyan('<command>')} [args…]`);
            exitWithCode(1);
        }
        const cacheDir = typeof flags['cache-dir'] === 'string' ? flags['cache-dir'] : undefined;
        const { spawnBinary } = await import('./commands/bin');
        // Only the cno prefix belongs to the child runtime. Anything after
        // `exec <bin>` is the bin's own argv and must stay untouched.
        const code = await spawnBinary(bin, args, {}, os.cwd, cacheDir, cli);
        if (code !== 0) exitWithCode(code);
        return;
    }
    case 'repl': {
        const { runRepl } = await import('./commands/repl');
        return runRepl(cli.flags, kernel, cli.rawArgs, bun?.config);
    }
    case 'test': {
        const { runTest } = await import('./commands/test');
        return runTest(
            cli.positional,
            flags,
            {
                kernelArgs: cli.kernelArgs, commandArgs: cli.commandArgs,
                bun: bun?.test && { ...bun.test, config: bun.config, preloads: bun.preloads },
            },
            kernel.inspect !== null,
            cli.commandOptions.flatMap(option => option.name === 'ignore' && typeof option.value === 'string'
                ? option.value.split(',').filter(Boolean)
                : option.name === 'exclude' && typeof option.value === 'string' ? [option.value] : []),
        );
    }
    case 'setup': {
        const { runSetup } = await import('./commands/setup');
        return runSetup(flags);
    }
    case 'serve': {
        const [file] = cli.positional;
        if (!file) {
            console.error(`Usage: ${C.cyan('cno serve')} ${C.cyan('<file>')} [args…]`);
            exitWithCode(1);
        }
        const { runServe } = await import('./commands/serve');
        return runServe(file, cli.flags, cli.rawArgs, kernel);
    }
    case 'run':
    case null: {
        if (bun) {
            const { runBunTarget } = await import('./commands/bun-run');
            const entry = await runBunTarget(cli, flags, bun.run);
            if (entry === undefined) return;
            bun.prepareEntry?.();
            return runEntry(entry, flags, cli.rawArgs, kernel, bun.config);
        }
        // Bare cno opens the REPL; cno run without a target lists tasks.
        const [file, ...args] = cli.positional;
        if (!file) {
            if (cli.cmd === null) {
                const { runRepl } = await import('./commands/repl');
                return runRepl(cli.flags, kernel, cli.rawArgs);
            }
            return listTasks(flags, cli.kernelArgs);
        }
        if (file === 'task') {
            const { runTask } = await import('./commands/task');
            return runTask(args, flags, cli.kernelArgs);
        }
        const invocationCwd = cwd();
        const runCwd = typeof flags.cwd === 'string' ? resolvePath(flags.cwd) : invocationCwd;
        const configPath = typeof flags.config === 'string' ? resolvePath(flags.config) : undefined;
        const runFlags = typeof flags['import-map'] === 'string'
            ? { ...cli.flags, 'import-map': resolvePath(flags['import-map']) }
            : cli.flags;
        if (cli.cmd === 'run' && !looksLikeFileTarget(file, runCwd)) {
            const { runTaskIfMatched } = await import('./commands/task');
            if (await runTaskIfMatched(file, args, flags, cli.kernelArgs)) return;
        }
        // Task lookup keeps the invocation cwd for --config and INIT_CWD.
        // File execution changes the real cwd before resolving the entry.
        if (typeof flags.cwd === 'string') os.chdir(runCwd);
        return runEntry(file, runFlags, cli.rawArgs, kernel, undefined, configPath);
    }
    default:
        showHelp();
        exitWithCode(1);
    }
}

// Test files use child processes because native signals are process-scoped.

/** Flatten a test failure to text; Errors JSON-serialize to `{}` in the result frame. */
function errorDetail(error: unknown): string | undefined {
    if (error === undefined || error === null) return undefined;
    if (error instanceof Error) return String(error.stack ?? `${error.name}: ${error.message}`);
    if (typeof error === 'string') return error;
    return errMsg(error);
}

async function runTestChild(
    file: string,
    cli: ParsedCli,
    scriptArgs: string[],
    bunInvocation?: TestChildArgs['bun'],
): Promise<void> {
    // `process` below is the Node-bridge global installed by the polyfill.
    await import('../cno/src/main');
    let message: TestChildMessage;
    // The runtime reports each unhandled rejection with exit code 1 and its event
    // loop drains before the suite can report, so the worker would die without
    // a result. A rejection is failure evidence, but the suite still owns the
    // report: record it as a failed test and keep the worker alive.
    // A throwing listener makes a rejection "handled" for the diagnostics hook.
    const rejections: string[] = [];
    const onRejection = (reason: unknown) => {
        rejections.push(errorDetail(reason) ?? String(reason));
    };
    process.on('unhandledRejection', onRejection);
    try {
        validateInvocation(cli);
        const kernel = await prepareKernel(cli, {
            bun: bunInvocation !== undefined,
            bunPreloads: bunInvocation ? ['bun:test', ...bunInvocation.preloads] : undefined,
        });
        const flags = effectiveRuntimeFlags(kernel, cli.flags);
        publishChannel(CHANNEL_BUN_TEST_OPTIONS, {
            globals: false,
            ...bunInvocation?.options,
        });
        await applyNetworkFlags(flags);
        const rawArgs = makeRunArgs(file, scriptArgs, cli);
        const { runFile } = await import('./commands/run');
        await runFile({
            file, flags: cli.flags, rawArgs, kernel, test: true,
            config: bunInvocation?.config,
        });
        // Use the module-level startTest / getFailedTests exports directly
        const { startTest, getFailedTests } = await import('../cno/src/deno/index');
        let matches: number | undefined;
        const filter = typeof flags.filter === 'string' ? flags.filter : undefined;
        const passed = await startTest(file, true, true, {
            filter: bunInvocation && filter ? new RegExp(filter) : filter,
            failFast: flags['fail-fast'] === true,
            maxFailures: bunInvocation?.options.bail,
            onlyFailures: bunInvocation?.options.onlyFailures,
            onMatch: bunInvocation && filter ? accepted => { matches = (matches ?? 0) + Number(accepted); } : undefined,
        });
        // Error does not survive the JSON result frame ({} → "[object Object]"); flatten first.
        // Deduplicate: one Error reported again cannot add information.
        const unhandled = [...new Set(rejections)];
        message = {
            passed: passed && unhandled.length === 0,
            matches,
            failedTests: [
                ...getFailedTests().map((t) => ({ name: t.name, error: errorDetail(t.error) })),
                ...unhandled.map((error) => ({ name: 'unhandled promise rejection', error })),
            ],
        };
    } catch (e) {
        const { error } = commandErrorInfo(e);
        message = {
            passed: false,
            error: error instanceof Error ? String(error.stack ?? error.message) : String(error),
            failedTests: [],
        };
    } finally {
        process.off('unhandledRejection', onRejection);
    }
    const { writeTestChildResult } = await import('./commands/test-result-pipe');
    await writeTestChildResult(message);
}

async function workerEntry(): Promise<void> {
    const workerData = isRecord(worker.workerData) ? worker.workerData : undefined;
    // Debug Worker
    if (workerData?.__cno_debug_worker) {
        // The CDP server parses origins with URL and observes worker errors
        // through the web event globals; both come from the polyfill bootstrap.
        await import('../cno/src/main');
        await import('./inspector/worker/bootstrap');
        return;
    }

    // Web Worker: new Worker(url) passes __cts_entry in workerData (see cno/src/webapi/worker.ts)
    const entry = workerData?.__cts_entry;
    if (entry) {
        const file = String(entry);
        const isNodeWorker = isNodeWorkerData(workerData);
        if (isNodeWorker) worker.pipe?.unref();
        try {
            if (workerData.__cno_denied_permissions === true) {
                const { runRestrictedWorker } = await import('./loader/restricted-worker');
                await runRestrictedWorker(file);
                return;
            }
            const kernel = await prepareKernel({ kernelOptions: [], commandOptions: [] }, { inheritNodeOptions: false });
            await runEntry(file, {}, makeRunArgs(file), kernel, decodeWorkerRuntimeConfig(workerData?.__cts_runtime_config));
        } catch (e) {
            const { error } = commandErrorInfo(e);
            if (!isWorkerCloseError(error)) throw e;
        }
        return;
    }

    log.debug('cno', () => 'worker: unknown role, dispatching on argv');
    return dispatch();
}

// Register native .so extensions before anything tries to use them.
try {
    registerExtensions();
} catch (e) {
    fatal(e, 'registerExtensions');
}

// Read at call time so the test module stays off the startup parse path.
const TEST_CHILD_ENV_NAME = '__CNO_TEST_CHILD';

async function mainEntry(): Promise<void> {
    const testInvocation = readEnv(TEST_CHILD_ENV_NAME);
    if (testInvocation !== undefined) os.unsetenv(TEST_CHILD_ENV_NAME);

    if (worker.isWorker) return workerEntry();
    if (testInvocation !== undefined) {
        const { parseTestChildArgs } = await import('./commands/test');
        const invocation = parseTestChildArgs(os.args.slice(2), testInvocation);
        // A test worker reports every rejection (see below), so its exit code
        // comes only from the suite result.
        publishChannel(CHANNEL_REQUEST_EXIT_CODE, () => {});
        return runTestChild(os.args[1], invocation.cli, invocation.scriptArgs, invocation.bun);
    }
    publishChannel(CHANNEL_REQUEST_EXIT_CODE, requestExitCode);
    await dispatch();
    syncExitCode();
}

// start main app
mainEntry().catch(e => {
    if (e instanceof CliExit) exitWithCode(e.code);
    const { error: cause, context } = commandErrorInfo(e);
    if (worker.isWorker && isWorkerCloseError(cause)) return;
    if (worker.isWorker && isNodeWorkerData(worker.workerData)) {
        worker.pipe?.postMessage({ __cno_node_worker_error__: workerErrorInfo(cause) });
        return;
    }
    if (worker.isWorker && isRecord(worker.workerData) && worker.workerData.__cts_role === 'web') {
        try {
            const error = workerErrorInfo(cause);
            worker.pipe?.postMessage({ __cno_role: 'error', message: error.message, error, filename: context });
        } finally {
            worker.close();
        }
        return;
    }
    fatal(cause, context);
});
