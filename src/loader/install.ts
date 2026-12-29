import { err, ErrorKind, isResolutionMiss } from '../../cts/src/errors';
import { runAsync, StepType, type Flow } from '../../cts/src/flow';
import { LockStore } from '../../cts/src/lock';
import { collectDeclaredDeps, type DeclaredDep } from '../../cts/src/resolve/dependencies';
import { NpmHandler } from '../../cts/src/resolve/protocols/npm';
import type { PackageJson, RuntimeConfig } from '../../cts/src/types';
import { npmNameVersion } from '../../cts/src/utils/misc';
import { joinPaths, resolvePath } from '../../cts/src/utils/path';
import { materializeNodeModules, type InstallPackage, type InstallPlan } from './linker';

interface InstallGroups {
    dev: boolean;
    optional: boolean;
    peer: boolean;
}

interface InstallOptions {
    groups: InstallGroups;
    declarations: string[];
    production: boolean;
    lockfileOnly: boolean;
}

const ALL_GROUPS: InstallGroups = { dev: true, optional: true, peer: true };

function packageDependencies(manifest: PackageJson, groups: InstallGroups): DeclaredDep[] {
    const { dependencies, optionalDependencies } = manifest;
    return collectDeclaredDeps(manifest, true).filter(dep => {
        if (dep.optional) return groups.optional && optionalDependencies && Object.hasOwn(optionalDependencies, dep.linkName);
        return groups.peer || dependencies && Object.hasOwn(dependencies, dep.linkName);
    });
}

export function projectDependencies(manifest: PackageJson, groups = ALL_GROUPS, locked = false): DeclaredDep[] {
    const regular = packageDependencies(manifest, groups);
    if (!manifest.devDependencies || (!groups.dev && !locked)) return regular;
    const byName = new Map(regular.map(dep => [dep.linkName, dep]));
    for (const dep of collectDeclaredDeps({ dependencies: manifest.devDependencies }, true)) {
        if (groups.dev || byName.has(dep.linkName)) byName.set(dep.linkName, dep);
    }
    return [...byName.values()];
}

enum PlanMode { Install, Metadata, Project }

interface InstallNode {
    spec: string;
    edges: InstallEdge[];
    requiredBy: InstallNode[];
    failure?: Error;
}

interface PackageNode extends InstallNode, InstallPackage {}

interface InstallEdge {
    key: string;
    request: DeclaredDep;
    target?: PackageNode;
}

function installNode(project: string, spec: string, requests: DeclaredDep[]): InstallNode {
    const edges = requests.map(request => ({
        key: 'install:' + JSON.stringify([project, spec, request.linkName, request.name, request.range]),
        request,
    }));
    return { spec, edges, requiredBy: [] };
}

function* resolvePlan(
    root: InstallNode,
    npm: NpmHandler,
    lock: LockStore,
    options: { frozen: boolean; groups: InstallGroups; mode: PlanMode },
): Flow<InstallPlan> {
    const { frozen, groups, mode } = options;
    const packages = new Map<string, PackageNode>();
    let queue: InstallNode[] = [root];
    const failed: InstallNode[] = [];

    function* resolve(parent: InstallNode, edge: InstallEdge): Flow<void> {
        const { name, linkName, range, optional } = edge.request;
        const locked = lock.getSourceByKey(edge.key);
        const pin = locked === undefined ? undefined : npmNameVersion(locked);
        if (pin === null || (pin && pin.name !== name)) {
            throw err(ErrorKind.InvalidSpecifier, `Invalid install target for ${linkName} in cts.lock`);
        }
        try {
            if (!pin && frozen) throw err(ErrorKind.LockFrozen, `Package not in lock: ${name}@${range} from ${parent.spec}`);
            const body = yield* npm.resolvePackageManifest(name, range, {
                pinnedVersion: pin?.version, optional, metadataOnly: mode === PlanMode.Metadata,
            });
            if (!body) throw err(ErrorKind.ModuleNotFound, `Package not cached: ${name}@${pin?.version ?? range} from ${parent.spec}`);
            const spec = `npm:${name}@${body.resolvedVer}`;
            if (locked && spec !== locked) throw err(ErrorKind.LockFrozen, `Expected ${locked}, resolved ${spec}`);
            let target = packages.get(spec);
            if (!target) {
                const { manifest } = body;
                const declared = [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies];
                target = {
                    ...installNode(root.spec, spec, packageDependencies(manifest, groups)),
                    name, version: body.resolvedVer, storeDir: body.dir, dependencies: new Map(),
                    hasDependencies: declared.some(group => group && Object.keys(group).length > 0),
                };
                packages.set(spec, target);
                queue.push(target);
            }
            if (!optional) target.requiredBy.push(parent);
            edge.target = target;
        } catch (error) {
            if (!(error instanceof Error) || !(isResolutionMiss(error) || error.kind === ErrorKind.VersionNotFound ||
                error.kind === ErrorKind.NetworkError || error.kind === ErrorKind.LockFrozen)) throw error;
            if (optional || parent.failure) return;
            parent.failure = error;
            failed.push(parent);
        }
    }

    while (queue.length) {
        const layer = queue;
        queue = [];
        const flows: Flow<void>[] = [];
        for (const parent of layer) {
            for (const edge of parent.edges) flows.push(resolve(parent, edge));
        }
        yield { type: StepType.FLOW_ALL, flows, concurrency: npm.packageInstallConcurrency() };
    }
    for (const node of failed) {
        for (const parent of node.requiredBy) {
            if (parent.failure) continue;
            parent.failure = node.failure;
            failed.push(parent);
        }
    }
    if (root.failure) throw root.failure;

    const plan: InstallPlan = { roots: [], packages: [] };
    const reachable = new Set<InstallNode>([root]);
    for (const parent of reachable) {
        const parentPackage = packages.get(parent.spec);
        for (const { key, request, target } of parent.edges) {
            if (!target || target.failure) continue;
            if (mode !== PlanMode.Project && lock.getSourceByKey(key) !== target.spec) lock.setSourceByKey(key, target.spec);
            if (!reachable.has(target)) {
                reachable.add(target);
                plan.packages.push(target);
            }
            if (!parentPackage) {
                plan.roots.push({ parentSpecPath: root.spec, name: request.linkName, childSpecPath: target.spec });
            } else {
                parentPackage.dependencies.set(request.linkName, {
                    name: target.name, version: target.version, optional: request.optional,
                });
            }
        }
    }
    return plan;
}

function checkDeclarations(lock: LockStore, key: string, declarations: string[], frozen: boolean, production: boolean): boolean {
    const previous = lock.getImports(key);
    if (!previous && frozen && declarations.length) {
        throw err(ErrorKind.LockFrozen, 'Frozen install requires install records in cts.lock');
    }
    if (previous) {
        const before = new Set(previous);
        const changed = declarations.find(value => !before.delete(value)) ?? before.values().next().value;
        if (changed === undefined) return true;
        if (frozen || production) {
            const name = changed.split(':', 1)[0];
            throw err(ErrorKind.LockFrozen, 'Frozen install: ' + name + ' in package.json differs from cts.lock');
        }
    }
    lock.setImports(key, declarations);
    return false;
}

export async function installDeclaredPackages(
    config: RuntimeConfig,
    project: string,
    manifest: PackageJson,
    options?: InstallOptions,
): Promise<number> {
    const groups = options?.groups ?? ALL_GROUPS;
    const production = options?.production === true;
    const lockfileOnly = options?.lockfileOnly === true;
    const lockDir = config.lockDir ?? project;
    const rootSpec = resolvePath(lockDir) === resolvePath(project) ? 'package.json' : joinPaths(project, 'package.json');
    const lock = new LockStore(lockDir, !config.persistLock || config.frozen === true, config.disableLock);
    const npm = new NpmHandler(config);
    try {
        lock.load();
        const unchanged = options !== undefined && checkDeclarations(
            lock, 'install:' + rootSpec, options.declarations, config.frozen === true, production,
        );
        const frozen = config.frozen === true || (production && unchanged);
        const filtered = !groups.dev || !groups.peer || !groups.optional;
        const resolve = (mode: PlanMode) => {
            const selection = mode === PlanMode.Metadata ? ALL_GROUPS : groups;
            const requests = projectDependencies(manifest, selection, unchanged);
            const root = installNode(rootSpec, rootSpec, requests);
            return runAsync(resolvePlan(root, npm, lock, { frozen, groups: selection, mode }));
        };
        if (filtered && !unchanged && !lockfileOnly && !frozen) await resolve(PlanMode.Metadata);
        const plan = await resolve(lockfileOnly ? PlanMode.Metadata : filtered ? PlanMode.Project : PlanMode.Install);
        if (!lockfileOnly) {
            const mode = config.nodeModulesMode === 'hard' ? 'hard' : 'soft';
            await materializeNodeModules(plan, mode, config.cacheDir, project);
        }
        lock.flush();
        return plan.roots.length;
    } finally {
        lock.closeFast();
        npm.clearCache();
    }
}
