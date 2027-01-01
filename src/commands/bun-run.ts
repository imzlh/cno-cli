import { findProjectRoot, PACKAGE_MANIFESTS } from '../../cts/src/config';
import { isResolutionMiss } from '../../cts/src/errors';
import { LockStore } from '../../cts/src/lock';
import type { ConfigOptions } from '../../cts/src/types';
import { readEnv } from '../../cts/src/utils/env';
import { isAbsolute, isRelative, joinPaths, resolvePath, schemeId } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import { CliExit } from '../command-error';
import type { BunfigRunOptions } from '../bunfig';
import { OPTION_REGISTRY, type Flags, type ParsedCli } from '../cli';
import { flagsToConfig } from '../config';
import { BinResolver, ChildSignalMode, TaskRunner, isSafeBinCommandName, loadTasks, runTaskChild, taskShellEnv } from '../tasks';
import { nodeCommandArgv, resolveUnixBinScript } from '../tasks/shell';
import { resolveBunEntry } from '../utils';
import { spawnBinary } from './bin';

const os = import.meta.use('os');
const fs = import.meta.use('fs');
const console = import.meta.use('console');

function bunOptions(cli: ParsedCli, flags: Flags, defaults: BunfigRunOptions): BunfigRunOptions {
    const shell = flags.shell ?? defaults.shell;
    if (shell !== undefined && shell !== 'bun' && shell !== 'system') {
        console.error(`error: Expected --shell to be one of 'bun' or 'system'. Received: ${JSON.stringify(shell)}`);
        throw new CliExit(1);
    }
    const forceBun = cli.cmd === 'bun' || cli.cmd === 'bunx' ? cli.flags.bun : undefined;
    return {
        shell,
        silent: (flags.silent ?? defaults.silent) === true,
        bun: (forceBun ?? defaults.bun) === true,
    };
}

function childInvocation(cli: ParsedCli, flags: Flags) {
    const noInstall = flags['no-install'] === true || flags['cached-only'] === true;
    const kernelOptions = [...cli.kernelOptions, ...cli.commandOptions].filter((option, index) => {
        const definition = OPTION_REGISTRY.get(option.name);
        const prefix = index < cli.kernelOptions.length;
        if (definition?.consumer === 'kernel') return prefix;
        if (definition?.consumer !== 'runtime' || !definition.prefix) return false;
        if (['env', 'env-file', 'silent', 'cache-dir', 'lock-dir', 'cached-only'].includes(option.name)) return false;
        return prefix || !['preload', 'reload', 'precache', 'ext'].includes(option.name);
    });
    const kernelArgs = kernelOptions.flatMap(option => option.tokens);
    if (noInstall) kernelArgs.push('--cached-only');
    const cacheDir = typeof flags['cache-dir'] === 'string' ? resolvePath(flags['cache-dir']) : undefined;
    const lockDir = typeof flags['lock-dir'] === 'string' ? resolvePath(flags['lock-dir']) : os.cwd;
    if (flags['lock-dir']) kernelArgs.push(`--lock-dir=${lockDir}`);
    return { kernelOptions, kernelArgs, flags, commandOptions: [], lockDir, cacheDir, noInstall };
}

function findSystemBin(name: string, literal: boolean): string | null {
    if (!isSafeBinCommandName(name, literal)) return null;
    const searchPath = readEnv('PATH') ?? readEnv('Path') ?? '';
    const extensions = isWindows ? (readEnv('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';') : [''];
    for (const dir of searchPath.split(isWindows ? ';' : ':')) {
        if (!dir) continue;
        for (const extension of extensions) {
            const candidate = joinPaths(dir, name + extension);
            try {
                if (!fs.stat(candidate).isFile) continue;
                fs.access(candidate, fs.X_OK);
                return resolvePath(candidate);
            } catch {}
        }
    }
    return null;
}

async function runBin(
    cli: ParsedCli, child: ReturnType<typeof childInvocation>, options: BunfigRunOptions, lock: LockStore,
    install?: Partial<ConfigOptions>,
): Promise<boolean> {
    const [name, ...args] = cli.positional;
    const { flags } = child;
    const resolver = new BinResolver(lock, { cacheDir: child.cacheDir, bun: true });
    const packageSpec = install && typeof flags.package === 'string' ? flags.package : undefined;
    const bin = packageSpec ? `npm:${packageSpec}/${name}`
        : install && name.startsWith('@') ? `npm:${name}` : name;
    const local = bin.startsWith('npm:') || (install && bin.includes('@'))
        ? null : resolver.resolve(bin, os.cwd, { literal: !install });
    let resolved = local ?? (install ? resolver.resolveInstalledPackageBin(bin, os.cwd) : null);
    let argv: string[] | undefined;
    if (!resolved && (!install || !bin.includes('@')) && (!cli.bunImplicitRun || bin === 'node')) {
        const system = findSystemBin(bin, !install);
        if (bin === 'node' && (options.bun || !system)) {
            argv = nodeCommandArgv(args, os.exePath, [...child.kernelArgs, 'bun']);
        } else if (system && isWindows && /\.(?:cmd|bat)$/i.test(system) && !cli.bunImplicitRun) {
            resolved = resolver.resolveEntry(system);
        } else if (system && !cli.bunImplicitRun) {
            const script = resolveUnixBinScript(system);
            if (script && (script.bun || options.bun)) {
                resolved = { ...script, binPath: system, fallback: false, reason: 'system-shebang' };
            } else {
                argv = [system, ...args];
            }
        }
    }
    if (!resolved && !argv) {
        if (!install) return false;
        const { resolveBunXPackage } = await import('../loader/bunx');
        resolved = await resolveBunXPackage(bin, resolver, {
            ...install, ...flagsToConfig(flags), cachedOnly: child.noInstall || install.cachedOnly === true,
        });
    }
    const env = taskShellEnv({}, os.cwd);
    if (child.cacheDir) env.CTS_CACHE_DIR = child.cacheDir;
    const code = argv
        ? await runTaskChild(argv, env, os.cwd, ChildSignalMode.Passthrough)
        : await spawnBinary(bin, args, env, os.cwd, child.cacheDir, child, {
            resolved,
            noInstall: true,
            bun: options.bun,
        });
    if (code !== 0) throw new CliExit(code);
    return true;
}

export async function runBunTarget(
    cli: ParsedCli, flags: Flags, options: BunfigRunOptions = {},
): Promise<string | undefined> {
    const bun = bunOptions(cli, flags, options);
    const [name, ...args] = cli.positional;
    if (name === '-') return name;
    const scheme = name && schemeId(name);
    if (name && (isAbsolute(name) || isRelative(name) || scheme === 'file' ||
        (cli.bunImplicitRun && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name) && fs.exists(name)))) {
        try {
            return resolveBunEntry(name);
        } catch (error) {
            if (flags['if-present'] === true && isResolutionMiss(error)) return;
            throw error;
        }
    }
    const child = childInvocation(cli, flags);
    const lock = new LockStore(child.lockDir, true, flags['no-lock'] === true);
    try {
        const project = findProjectRoot(os.cwd, PACKAGE_MANIFESTS);
        const tasks = project && loadTasks(project, lock, {
            configPath: joinPaths(project, 'package.json'),
            forwardedArgs: child.kernelArgs,
            cacheDir: child.cacheDir,
            bun,
        });
        if (name === undefined) {
            if (tasks) tasks.runner.list();
            else console.log(project ? 'No "scripts" found in package.json.' : 'No package.json found.');
            return;
        }
        if (tasks && !name.startsWith('.') && tasks.runner.matchNames(name).length) {
            const code = await tasks.runner.run(name, args);
            if (code !== 0) throw new CliExit(code);
            return;
        }
        if (scheme && ['http', 'https', 'npm', 'jsr', 'data', 'node', 'bun', 'eval'].includes(scheme)) return name;
        if (name) {
            try {
                return resolveBunEntry(scheme ? './' + name : name);
            } catch (error) {
                if (!isResolutionMiss(error)) throw error;
            }
            if (await runBin(cli, child, bun, lock)) return;
        }
        if (flags['if-present'] === true) return;
        console.error(`error: Script not found "${name}"`);
        throw new CliExit(1);
    } finally {
        lock.close();
    }
}

export async function runBunX(
    cli: ParsedCli, flags: Flags, options: BunfigRunOptions = {}, partial: Partial<ConfigOptions> = {},
): Promise<void> {
    if (!cli.positional[0]) {
        console.error('Usage: cno bun x [flags] <package> [arguments...]');
        throw new CliExit(1);
    }
    const child = childInvocation(cli, flags);
    const lock = new LockStore(child.lockDir, true, flags['no-lock'] === true);
    try {
        await runBin(cli, child, bunOptions(cli, flags, options), lock, partial);
    } finally {
        lock.close();
    }
}

export async function runBunExec(cli: ParsedCli, flags: Flags, options: BunfigRunOptions = {}): Promise<void> {
    const bun = bunOptions(cli, flags, { shell: 'bun', ...options });
    const script = cli.positional[0];
    if (script === undefined) {
        console.log('Usage: cno bun exec <script>');
        return;
    }
    const child = childInvocation(cli, flags);
    const lock = new LockStore(child.lockDir, true, flags['no-lock'] === true);
    try {
        const runner = new TaskRunner({}, os.cwd, lock, {
            forwardedArgs: child.kernelArgs, cacheDir: child.cacheDir, bun,
        });
        const code = await runner.runEval(script);
        if (code !== 0) throw new CliExit(code);
    } finally {
        lock.close();
    }
}
