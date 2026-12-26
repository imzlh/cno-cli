import { findProjectRoot, PACKAGE_MANIFESTS } from '../../cts/src/config';
import type { PackageSeed } from '../../cts/src/resolve/dependencies';
import { readPkgFresh } from '../../cts/src/resolve/pkg';
import { isRecord } from '../../cts/src/utils/misc';
import { joinPaths, stripJsonc } from '../../cts/src/utils';
import type { ConfigOptions } from '../../cts/src/types';
import { flagsToConfig } from '../config';
import { projectDependencies } from '../loader/install';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');

type JsonObject = Record<string, unknown>;
const PROJECT_MANIFESTS = ['deno.json', 'deno.jsonc', 'tsconfig.json', ...PACKAGE_MANIFESTS];
const BUN_CONFIGS = ['tsconfig.json', 'jsconfig.json'];

function readJsonObject(path: string): JsonObject | null {
    try {
        const value: unknown = JSON.parse(stripJsonc(engine.decodeString(fs.readFile(path))));
        return isRecord(value) ? value : null;
    } catch {
        return null;
    }
}

export function findProjectConfigDir(start: string, bun = false, tsconfigOverride = false): string | undefined {
    if (!bun) return findProjectRoot(start, PROJECT_MANIFESTS);
    return findProjectRoot(start, PACKAGE_MANIFESTS) ?? (tsconfigOverride ? undefined : findProjectRoot(start, BUN_CONFIGS));
}

export function buildCacheConfig(
    fileCfg: Partial<ConfigOptions>,
    flags: Record<string, string | boolean>,
    kernelConfig: Partial<ConfigOptions> = {},
): Partial<ConfigOptions> {
    const cfg: Partial<ConfigOptions> = {
        ...fileCfg,
        ...kernelConfig,
        ...flagsToConfig(flags),
        disableLock: false,
        persistLock: true,
    };

    if (flags['ignore-scripts'] === true) cfg.ignoreScripts = true;

    const npmMode = flags['npm-mode'];
    if (npmMode === 'normal' || npmMode === 'soft' || npmMode === 'hard') {
        cfg.nodeModulesMode = npmMode;
    }

    return cfg;
}

export interface CollectSpecifiersOptions {
    denoImports?: boolean;
}

export function collectSpecifiers(dir: string, opts: CollectSpecifiersOptions = {}): Set<string> {
    const includeDenoImports = opts.denoImports !== false;
    const specs = new Set<string>();

    if (includeDenoImports) {
        for (const name of ['deno.json', 'deno.jsonc']) {
            const dc = readJsonObject(joinPaths(dir, name));
            if (isRecord(dc?.imports)) {
                for (const [, value] of Object.entries(dc.imports)) {
                    if (typeof value !== 'string') continue;
                    const target = value.trim();
                    if (target && !target.endsWith('/')) specs.add(value);
                }
            }
        }
    }

    const pkg = readJsonObject(joinPaths(dir, 'package.json'));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
        const deps = pkg?.[field];
        if (!isRecord(deps)) continue;
        for (const [name, version] of Object.entries(deps)) {
            if (typeof version !== 'string') continue;
            const specifier = dependencySpecifier(name, version);
            if (specifier) specs.add(specifier);
        }
    }

    return specs;
}

export function bunPackageSeeds(dir: string): Map<string, PackageSeed> {
    const seeds = new Map<string, PackageSeed>();
    const manifest = readPkgFresh(dir);
    if (!manifest) return seeds;
    for (const { name, linkName, range, optional } of projectDependencies(manifest)) {
        const specifier = dependencySpecifier(name, range);
        if (!specifier) continue;
        const seed = seeds.get(specifier);
        if (seed) {
            seed.names.push(linkName);
            seed.optional &&= optional;
        } else {
            seeds.set(specifier, { names: [linkName], optional });
        }
    }
    return seeds;
}

const REGISTRY_PROTOCOLS = ['workspace:', 'file:', 'link:', 'portal:', 'git:', 'github:', 'gitlab:', 'bitbucket:'];

/** http(s) archive URLs npm accepts as dependency versions (not git remotes). */
function isTarballUrlRange(value: string): boolean {
    if (!(value.startsWith('https://') || value.startsWith('http://'))) return false;
    // Strip query/hash; accept common npm pack extensions.
    const path = value.split(/[?#]/, 1)[0]!.toLowerCase();
    return path.endsWith('.tgz')
        || path.endsWith('.tar.gz')
        || path.endsWith('.tar')
        || path.endsWith('.tar.bz2');
}

export function dependencySpecifier(name: string, value: string): string | null {
    const range = value.trim();
    if (!range) return null;
    if (range.startsWith('.') || range.startsWith('/') || range.startsWith('~/')) return null;
    if (REGISTRY_PROTOCOLS.some(p => range.startsWith(p))) return null;
    // Direct http(s) tarball URLs (sheetjs CDN, etc.) are installable.
    if (!isTarballUrlRange(range) && /^[a-z][a-z0-9+.-]*:\/\//i.test(range)) return null;
    return range.startsWith('npm:') ? range : `npm:${name}@${range}`;
}
