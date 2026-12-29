// bin.ts — `cno exec <binary>` entry point

import { BinResolver, binRunArgv, type ResolvedBin } from '../tasks';
import { uname } from '../../cts/src/utils/platform';
import { commandOptionTokensFor, flagsFromOptions, type ParsedCli } from '../cli';
import { CACHE_PACKAGE_STORE_ONLY_ENV } from './cache-mode';

const os = import.meta.use('os');
const console = import.meta.use('console');
const process = import.meta.use('process');
const asyncfs = import.meta.use('asyncfs');

type BinaryInvocation = Pick<ParsedCli, 'kernelArgs' | 'kernelOptions' | 'flags' | 'commandOptions'>;

interface BinaryOptions {
    resolved?: ResolvedBin | null;
    noInstall?: boolean;
    bun?: boolean;
}

async function chmodExecutableQuietly(path: string): Promise<void> {
    try {
        await asyncfs.chmod(path, 0o755);
    } catch {
        // Fallback execution will surface real permission errors.
    }
}

export async function spawnBinary(
    binName: string,
    args: string[],
    env: Record<string, string>,
    cwd: string,
    cacheDir?: string,
    invocation: BinaryInvocation = { kernelArgs: [], kernelOptions: [], flags: {}, commandOptions: [] },
    options: BinaryOptions = {},
): Promise<number> {
    const flags = { ...flagsFromOptions(invocation.kernelOptions), ...invocation.flags };
    const requestedCacheDir = cacheDir ?? (typeof flags['cache-dir'] === 'string' ? flags['cache-dir'] : undefined);
    // --lock-dir controls lock persistence only; the executable resolves from cwd.
    const lockDir = typeof flags['lock-dir'] === 'string' ? flags['lock-dir'] : cwd;
    let resolver = new BinResolver(undefined, { cacheDir: requestedCacheDir });
    let resolved = options.resolved === undefined ? resolver.resolve(binName, cwd, { global: true }) : options.resolved;
    if (!resolved) {
        if (options.noInstall) {
            console.error(`error: Could not find an existing '${binName}' binary to run without installation.`);
            return 1;
        }
        const packageSpec = resolver.npmPackageSpecifier(binName);
        if (!packageSpec) {
            console.error(`Command '${binName}' could not be resolved.`);
            return 1;
        }

        const cacheEnv = { ...os.environ(), ...env };
        const effectiveCacheDir = requestedCacheDir || cacheEnv.CTS_CACHE_DIR;
        if (effectiveCacheDir) cacheEnv.CTS_CACHE_DIR = effectiveCacheDir;
        cacheEnv[CACHE_PACKAGE_STORE_ONLY_ENV] = '1';
        const cacheArgs = [os.exePath, ...invocation.kernelArgs, 'cache'];
        if (effectiveCacheDir) cacheArgs.push(`--cache-dir=${effectiveCacheDir}`);
        cacheArgs.push(`--lock-dir=${lockDir}`);
        cacheArgs.push(...commandOptionTokensFor(invocation, 'cache'));
        cacheArgs.push(packageSpec);
        const cacheCode = await rawExec(cacheArgs, cacheEnv, cwd);
        if (cacheCode !== 0) return cacheCode;

        resolver = new BinResolver(undefined, { cacheDir: requestedCacheDir });
        resolved = resolver.resolve(binName, cwd, { global: true });
        if (!resolved) {
            console.error(resolver.explain(binName) ?? `Command '${binName}' could not be resolved.`);
            return 1;
        }
    }

    const mergedEnv = { ...os.environ(), ...env };
    const childCacheDir = requestedCacheDir || mergedEnv.CTS_CACHE_DIR;
    if (childCacheDir) mergedEnv.CTS_CACHE_DIR = childCacheDir;

    if (resolved.fallback) {
        if (resolved.binPath.toLowerCase().endsWith('.cmd') || resolved.binPath.toLowerCase().endsWith('.bat') || uname.sysname.includes('Windows')) {
            return rawExec(['cmd', '/c', resolved.binPath, ...args], mergedEnv, cwd);
        }
        await chmodExecutableQuietly(resolved.binPath);
        return rawExec([resolved.binPath, ...args], mergedEnv, cwd);
    }

    const runOptions = childCacheDir ? [`--cache-dir=${childCacheDir}`] : [];
    runOptions.push(`--lock-dir=${lockDir}`, ...commandOptionTokensFor(invocation, 'run'));
    const argv = binRunArgv(resolved, args, invocation.kernelArgs, options.bun, runOptions);
    return rawExec(argv, mergedEnv, cwd);
}

async function rawExec(argv: string[], env: Record<string, string>, cwd: string): Promise<number> {
    const child = process.spawn(argv, {
        stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
        env, cwd,
    });
    const info = await child.wait();
    return info.term_signal === null ? info.exit_status : 128 + info.term_signal;
}
