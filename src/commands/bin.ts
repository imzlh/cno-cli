// bin.ts — `cno exec <binary>` entry point

import { BinResolver } from '../../cts/src/task';
import { LockStore } from '../../cts/src/lock';
import { uname } from '../../cts/src/utils/platform';
import { commandOptionTokensFor, type ParsedCli } from '../cli';
import { ensureNodePolyfills } from './setup';

const os = import.meta.use('os');
const console = import.meta.use('console');
const process = import.meta.use('process');
const asyncfs = import.meta.use('asyncfs');

type BinaryInvocation = Pick<ParsedCli, 'kernelArgs' | 'kernelFlags' | 'flags' | 'commandOptions'>;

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
    invocation: BinaryInvocation = { kernelArgs: [], kernelFlags: {}, flags: {}, commandOptions: [] },
): Promise<number> {
    const flags = { ...invocation.kernelFlags, ...invocation.flags };
    const requestedCacheDir = cacheDir ?? (typeof flags['cache-dir'] === 'string' ? flags['cache-dir'] : undefined);
    // --lock-dir controls lock persistence only; the executable resolves from cwd.
    const lockDir = typeof flags['lock-dir'] === 'string' ? flags['lock-dir'] : cwd;
    let resolved = withBinResolver(cwd, requestedCacheDir, resolver => resolver.resolve(binName, cwd, { global: true }));
    if (!resolved) {
        const packageSpec = withBinResolver(cwd, requestedCacheDir, resolver => resolver.npmPackageSpecifier(binName));
        if (!packageSpec) {
            console.error(`Command '${binName}' could not be resolved.`);
            return 1;
        }

        const cacheEnv = { ...os.environ(), ...env };
        const effectiveCacheDir = requestedCacheDir || cacheEnv.CTS_CACHE_DIR;
        if (effectiveCacheDir) cacheEnv.CTS_CACHE_DIR = effectiveCacheDir;
        // postinstall scripts resolve node: from the cache polyfill tree
        await ensureNodePolyfills(effectiveCacheDir);
        const cacheArgs = [os.exePath, ...invocation.kernelArgs, 'cache'];
        if (effectiveCacheDir) cacheArgs.push(`--cache-dir=${effectiveCacheDir}`);
        cacheArgs.push(`--lock-dir=${lockDir}`);
        cacheArgs.push(...commandOptionTokensFor(invocation, 'cache'));
        cacheArgs.push(packageSpec);
        const cacheCode = await rawExec(cacheArgs, cacheEnv, os.tmpDir);
        if (cacheCode !== 0) return cacheCode;

        resolved = withBinResolver(cwd, requestedCacheDir, resolver => resolver.resolve(binName, cwd, { global: true }));
        if (!resolved) {
            console.error(withBinResolver(cwd, requestedCacheDir, resolver => resolver.explain(binName)) ?? `Command '${binName}' could not be resolved.`);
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

    const runArgs = [os.exePath, ...invocation.kernelArgs, 'run'];
    if (childCacheDir) runArgs.push(`--cache-dir=${childCacheDir}`);
    // Defaults first so an explicit option wins; options must precede the entry.
    runArgs.push(`--lock-dir=${lockDir}`, ...commandOptionTokensFor(invocation, 'run'), resolved.entry, ...args);
    return rawExec(runArgs, mergedEnv, cwd);
}

function withBinResolver<T>(cwd: string, cacheDir: string | undefined, fn: (resolver: BinResolver) => T): T {
    const lockStore = new LockStore(cwd, true);
    try {
        return fn(new BinResolver(lockStore, { cacheDir }));
    } finally {
        lockStore.close();
    }
}

async function rawExec(argv: string[], env: Record<string, string>, cwd: string): Promise<number> {
    const child = process.spawn(argv, {
        stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
        env, cwd,
    });
    const info = await child.wait();
    return info.term_signal === null ? info.exit_status : 128 + info.term_signal;
}
