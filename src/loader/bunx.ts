import { createConfig } from '../../cts/src/config';
import { isResolutionMiss } from '../../cts/src/errors';
import { runAsync } from '../../cts/src/flow';
import { readPkgFresh } from '../../cts/src/resolve/pkg';
import { NpmHandler } from '../../cts/src/resolve/protocols/npm';
import type { ConfigOptions } from '../../cts/src/types';
import { basename, joinPaths } from '../../cts/src/utils/path';
import { findCachedPackageDir, parseNpmExecCommand, type BinResolver, type ResolvedBin } from '../tasks';
import { installDeclaredPackages } from './install';

export async function resolveBunXPackage(
    bin: string, resolver: BinResolver, partial: Partial<ConfigOptions>,
): Promise<ResolvedBin | null> {
    const request = parseNpmExecCommand(bin);
    if (!request) throw new Error(`Command '${bin}' could not be resolved.`);
    const config = createConfig({
        ...partial,
        npmRegistry: { ...partial.npmRegistry, userOnly: true },
        ignoreScripts: true, persistLock: false, disableLock: true, lockDir: undefined,
    });
    const { name, version } = request;
    let dir = findCachedPackageDir(config.cacheDir, name, version);
    if (!dir) {
        const existing = bin === name ? resolver.resolveCachedGlobalBin(bin) : null;
        if (existing || config.frozen || (config.cachedOnly && version === 'latest')) return existing;
        const npm = new NpmHandler(config);
        try {
            const body = await runAsync(npm.ensurePackageInStore(name, version));
            if (!body) return null;
            dir = body.dir;
        } catch (error) {
            if (config.cachedOnly && isResolutionMiss(error)) return null;
            throw error;
        } finally {
            npm.clearCache();
        }
    }
    const exact = basename(dir).slice(basename(name).length + 1);
    const project = joinPaths(config.cacheDir, 'bunx', `${name}@${exact}`);
    const packageDir = joinPaths(project, 'node_modules', name);
    const projected = resolver.resolvePackageEntry(request, packageDir);
    if (projected) return projected;
    const manifest = readPkgFresh(dir);
    const direct = resolver.resolvePackageEntry(request, dir, manifest);
    if (!direct) {
        if (config.cachedOnly || config.frozen) return null;
        throw new Error(resolver.explain(bin) ?? `Could not resolve binary '${bin}'.`);
    }
    if (config.frozen || !(manifest?.dependencies || manifest?.optionalDependencies || manifest?.peerDependencies)) {
        return direct;
    }

    await installDeclaredPackages(config, project, { dependencies: { [name]: exact } });
    const installed = resolver.resolvePackageEntry(request, packageDir);
    if (!installed) throw new Error(`Could not resolve installed binary '${bin}'.`);
    return installed;
}
