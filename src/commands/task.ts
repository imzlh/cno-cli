import { loadTasks, runTaskChild, taskShellArgv, taskShellEnv } from '../tasks';
import { LockStore } from '../../cts/src/lock';
import { dirname, isAbsolute, joinPaths, normalizePath, toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import { CliCommandError, CliExit } from '../command-error';
import { C } from '../help';

const os = import.meta.use('os');
const console = import.meta.use('console');

function resolveFlagPath(value: string | boolean | undefined, base: string): string | undefined {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    const path = toPosixPath(value);
    return isAbsolute(path) ? normalizePath(path) : normalizePath(joinPaths(base, path));
}

function taskLookup(flags: Record<string, string | boolean>): {
    invocationCwd: string;
    requestedConfigPath: string | undefined;
    cacheDir: string | undefined;
    runCwd: string | undefined;
    startDir: string;
} {
    const invocationCwd = os.cwd;
    const requestedConfigPath = resolveFlagPath(flags.config, invocationCwd);
    const cacheDir = resolveFlagPath(flags['cache-dir'], invocationCwd);
    const runCwd = resolveFlagPath(flags.cwd, invocationCwd);
    const startDir = requestedConfigPath ? dirname(requestedConfigPath) : (runCwd ?? invocationCwd);
    return { invocationCwd, requestedConfigPath, cacheDir, runCwd, startDir };
}

function loadTaskConfig(
    lookup: ReturnType<typeof taskLookup>,
    lockStore: LockStore,
    kernelArgs: string[],
) {
    return loadTasks(lookup.startDir, lockStore, {
        forwardedArgs: kernelArgs.slice(),
        configPath: lookup.requestedConfigPath,
        cacheDir: lookup.cacheDir,
        runCwd: lookup.runCwd,
        initCwd: lookup.invocationCwd,
    });
}

export async function runTask(
    args: string[],
    flags: Record<string, string | boolean> = {},
    kernelArgs: string[] = [],
): Promise<void> {
    const lookup = taskLookup(flags);
    const { invocationCwd, runCwd, startDir } = lookup;
    const evalFlag = flags['eval'];

    // specs/task/eval: `cno task --eval <shell-cmd>` runs ad-hoc shell.
    if (evalFlag !== undefined) {
        if (evalFlag === true || evalFlag === 'true' || evalFlag === '') {
            console.error('error: [TASK] must be specified when using --eval');
            console.error('');
            console.error(`Usage: ${C.cyan('cno task')} [OPTIONS] [TASK]`);
            throw new CliExit(1);
        }
        if (typeof evalFlag !== 'string') {
            console.error('error: [TASK] must be specified when using --eval');
            throw new CliExit(1);
        }
    }

    const lockStore = new LockStore(startDir, true);
    try {
        const result = loadTaskConfig(lookup, lockStore, kernelArgs);
        if (evalFlag !== undefined) {
            if (result) {
                const code = await result.runner.runEval(evalFlag, args);
                if (code !== 0) throw new CliExit(code);
                return;
            }
            // No tasks config: still run ad-hoc shell (Deno allows task --eval without named tasks).
            const argv = isWindows ? ['cmd.exe', '/c', evalFlag] : taskShellArgv(evalFlag, kernelArgs);
            const cwd = runCwd ?? startDir;
            console.log(`Task  ${evalFlag}`);
            const code = await runTaskChild(
                argv,
                { ...os.environ(), ...taskShellEnv({ INIT_CWD: invocationCwd }, cwd) },
                cwd,
            );
            if (code !== 0) throw new CliExit(code);
            return;
        }
        if (!result) {
            throw new CliCommandError(new Error(
                'Cannot find tasks everywhere. Please add some in package.json or deno.json'
            ), 'cno task');
        }
        const { runner, configPath: loadedConfigPath } = result;
        if (!args.length || args[0] === '--list') {
            console.log(`${C.dim('Tasks from')} ${loadedConfigPath}`);
            runner.list();
            return;
        }
        const [name, ...rest] = args;
        // Deno-compatible task globs: `foo-*` runs every matching task once.
        const matched = runner.matchNames(name);
        for (const taskName of matched.length ? matched : [name]) {
            const code = await runner.run(taskName, rest);
            if (code !== 0) throw new CliExit(code);
        }
    } finally {
        lockStore.close();
    }
}

/**
 * Probe-and-run for the `cno run <task>` fallback: one discovery pass feeds
 * the match check and the run, instead of taskExists + runTask each paying a
 * LockStore. Returns false when no task config or no match, so the caller can
 * fall back to file execution.
 */
export async function runTaskIfMatched(
    name: string,
    rest: string[],
    flags: Record<string, string | boolean> = {},
    kernelArgs: string[] = [],
): Promise<boolean> {
    const lookup = taskLookup(flags);
    const { startDir } = lookup;
    const lockStore = new LockStore(startDir, true);
    try {
        const result = loadTaskConfig(lookup, lockStore, kernelArgs);
        if (!result) return false;
        const matched = result.runner.matchNames(name);
        for (const taskName of matched) {
            const code = await result.runner.run(taskName, rest);
            if (code !== 0) throw new CliExit(code);
        }
        return matched.length > 0;
    } finally {
        lockStore.close();
    }
}

export function printTaskList(
    flags: Record<string, string | boolean> = {},
    kernelArgs: string[] = [],
): boolean {
    const lookup = taskLookup(flags);
    const { startDir } = lookup;
    const lockStore = new LockStore(startDir, true);
    try {
        const result = loadTaskConfig(lookup, lockStore, kernelArgs);
        if (!result) return false;
        console.log(`${C.dim('Tasks from')} ${result.configPath}`);
        result.runner.list();
        return true;
    } finally {
        lockStore.close();
    }
}
