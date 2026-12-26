import { createConfig, findProjectRoot, PACKAGE_MANIFESTS } from '../../cts/src/config';
import { readPkgFresh } from '../../cts/src/resolve/pkg';
import type { ConfigOptions, PackageJson } from '../../cts/src/types';
import { isRecord, isValidNpmPackageName, npmDepTarget } from '../../cts/src/utils/misc';
import { cwd } from '../../cts/src/utils/path';
import type { BunfigInstallOptions } from '../bunfig';
import { optionValues, type Flags, type ParsedCli } from '../cli';
import type { KernelContext } from '../kernel';
import { installDeclaredPackages, projectDependencies } from '../loader/install';
import { buildCacheConfig, dependencySpecifier } from './cache-utils';

const console = import.meta.use('console');

const DEPENDENCY_GROUPS = ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'] as const;

function dependencyDeclarations(manifest: PackageJson): string[] {
    const declarations: string[] = [];
    for (const field of DEPENDENCY_GROUPS) {
        const dependencies = manifest[field];
        if (dependencies === undefined) continue;
        if (!isRecord(dependencies)) throw new TypeError(`package.json: ${field} must be an object`);
        for (const [name, range] of Object.entries(dependencies)) {
            if (!isValidNpmPackageName(name) || typeof range !== 'string') {
                throw new TypeError(`package.json: invalid ${field} entry for "${name}"`);
            }
            const target = npmDepTarget(name, range);
            if (!dependencySpecifier(target.name, target.range) || target.range.startsWith('npm:')) {
                throw new Error(`bun install: unsupported dependency "${name}" (${range})`);
            }
            const optionalPeer = field === 'peerDependencies' && manifest.peerDependenciesMeta?.[name]?.optional === true;
            declarations.push(name + ':' + JSON.stringify([field, range, optionalPeer]));
        }
    }
    return declarations.sort();
}

export async function runBunInstall(
    cli: ParsedCli,
    flags: Flags,
    kernel: KernelContext,
    config: Partial<ConfigOptions>,
    install: BunfigInstallOptions = {},
): Promise<void> {
    if (cli.positional.length) throw new Error('bun install only supports dependencies already declared in package.json');
    const mode = flags['npm-mode'];
    if (mode !== undefined && mode !== 'soft' && mode !== 'hard') {
        throw new TypeError('bun install: --npm-mode must be soft or hard');
    }
    const omit = new Set(optionValues(cli.commandOptions, ['omit']));
    for (const value of omit) {
        if (value !== 'dev' && value !== 'optional' && value !== 'peer') {
            throw new TypeError(`Invalid --omit value '${value}': expected dev, optional or peer`);
        }
    }
    const projectDir = findProjectRoot(cwd(), PACKAGE_MANIFESTS);
    const manifest = projectDir && readPkgFresh(projectDir);
    if (!projectDir || !manifest) throw new Error('bun install: could not find a package.json file to install from');

    const production = (flags.production ?? install.production) === true;
    const groups = {
        dev: !production && install.dev !== false && !omit.has('dev'),
        optional: install.optional !== false && !omit.has('optional'),
        peer: install.peer !== false && !omit.has('peer'),
    };
    const declarations = dependencyDeclarations(manifest);
    if ((flags['dry-run'] ?? install.dryRun) === true) {
        if (!flags.silent) {
            for (const { linkName, name, range } of projectDependencies(manifest, groups)) {
                console.log(`${linkName}: ${dependencySpecifier(name, range)}`);
            }
        }
        return;
    }

    const cfg = buildCacheConfig(config, flags, kernel.config);
    const frozen = cfg.frozen === true || (flags['frozen-lockfile'] ?? install.frozenLockfile) === true;
    const persistLock = !production && !frozen && flags['no-save'] !== true && install.lockfile?.save !== false;
    const lockfileOnly = flags['lockfile-only'] === true;
    const runtime = createConfig({
        ...cfg, frozen, persistLock, ignoreScripts: true, npmConfigDir: projectDir,
        cachedOnly: cfg.cachedOnly === true || (flags.offline ?? install.offline) === true,
    });
    const count = await installDeclaredPackages(runtime, projectDir, manifest, { groups, declarations, production, lockfileOnly });
    if (!runtime.silent) console.log(`${count} package${count === 1 ? '' : 's'} ${lockfileOnly ? 'resolved' : 'installed'}`);
}
