import type { NodeModulesMode, ResolvedImportEdge } from '../../cts/src/types';
import {
    joinPaths, dirname, ensureDir, errMsg, fileUrlToPath, npmNameVersion, isWindows,
    hardlinkOrCopyDirRecursive, matchLatestVersion, isValidNpmPackageName, npmDepTarget,
    yieldEventLoop, toPosixPath, relativePath, isOpaqueNpmDependencyRange, isNpmUrlStoreVersion, isMissingFileError,
} from '../../cts/src/utils';
import { err, ErrorKind } from '../../cts/src/errors';
import { createCtx, readPkgFresh, resolveMain } from '../../cts/src/resolve/pkg';
import { collectDeclaredDeps, supportsOptionalPackage, type PackageSeed } from '../../cts/src/resolve/dependencies';
import { materializeProjectBins } from './project-bins';
import {
    projectLayout, readProjectManifest, writeProjectManifest, type ManagedManifest, type ManagedRoots, type ProjectLink,
} from './project-manifest';

const fs = import.meta.use('fs');
const asyncfs = import.meta.use('asyncfs');
const engine = import.meta.use('engine');

/** Project-local virtual store (pnpm-style); bodies hardlinked once per id. */
const VIRTUAL_STORE = '.cts';
/** Sidecar next to virtual body: store package.json size+mtime for skip. */
const BODY_STAMP = '.cts-body-stamp';
const LINK_CONCURRENCY = 8;

export interface ScanEdge {
    parentSpecPath: string;
    name: string;
    childSpecPath: string;
}

export interface InstallPackage {
    name: string;
    version: string;
    storeDir: string;
    hasDependencies?: boolean;
    dependencies: Map<string, { name: string; version: string; optional: boolean }>;
}

export interface InstallPlan {
    roots: ScanEdge[];
    packages: InstallPackage[];
}

interface CacheProjection {
    roots: ScanEdge[];
    managed: ManagedRoots;
}

export function installedBunEntries(projectDir: string, roots: readonly string[], conditions?: readonly string[]): string[] {
    const entries: string[] = [];
    for (const name of roots) {
        const dir = joinPaths(projectDir, 'node_modules', name);
        const context = createCtx(dir, { bun: true, conditions });
        if (!context) throw err(ErrorKind.ModuleNotFound, 'Missing installed package: ' + name + '. Run cno bun install again.');
        const main = resolveMain(context);
        entries.push(main ? main.path + (main.specifierSuffix ?? '') : joinPaths(dir, 'package.json'));
    }
    return entries;
}

export function bunCacheProjection(
    cacheDir: string, projectDir: string, packages: ReadonlyMap<string, PackageSeed> | undefined,
    scan: { edges: ScanEdge[]; resolutions: ResolvedImportEdge[] },
): CacheProjection {
    const storeRoot = joinPaths(cacheDir, 'npm');
    const managed = managedProjectRoots(projectDir, storeRoot);
    const parent = joinPaths(projectDir, '<cache>');
    const manifest = joinPaths(projectDir, '<package.json>');
    const modules = joinPaths(projectDir, 'node_modules');
    const roots = scan.edges.filter(edge => edge.parentSpecPath !== parent);
    for (const edge of scan.resolutions) {
        if (edge.parentSpecPath !== parent && edge.parentSpecPath !== manifest) continue;
        const seed = edge.parentSpecPath === manifest ? packages?.get(edge.specifier) : undefined;
        let childSpecPath = edge.childSpecPath;
        if (childSpecPath.startsWith('file:') && edge.specifier.startsWith('npm:')) {
            const path = fileUrlToPath(childSpecPath);
            const local = relativePath(modules, path);
            if (local) {
                const name = local.split('/', local.startsWith('@') ? 2 : 1).join('/');
                const link = managed.links.get(name);
                if (!link) continue;
                childSpecPath = link.spec;
            } else {
                const stored = relativePath(storeRoot, path);
                if (!seed || !stored) continue;
                childSpecPath = 'npm:' + stored;
            }
        }
        const pkg = npmNameVersion(childSpecPath);
        if (!pkg) continue;
        for (const name of seed?.names ?? [pkg.name]) {
            roots.push({ name, childSpecPath, parentSpecPath: parent });
        }
    }
    return { roots, managed };
}

export async function materializeNodeModules(
    input: ScanEdge[] | InstallPlan | CacheProjection,
    mode: Exclude<NodeModulesMode, 'normal'>,
    cacheDir: string,
    projectDir: string,
    onLinked?: (done: number, total: number) => void,
    refreshBodies?: ReadonlySet<string>,
): Promise<number | undefined> {
    storeListings.clear();
    const storeRoot = joinPaths(cacheDir, 'npm');
    const install = 'packages' in input;
    const previous = Array.isArray(input) ? readProjectManifest(projectDir) : undefined;
    const managed = 'managed' in input ? input.managed : install || previous?.links
        ? managedProjectRoots(projectDir, storeRoot, previous) : undefined;
    const pendingRoots = partitionRootEdges(Array.isArray(input) ? input : input.roots);
    if (!install && !pendingRoots.length && managed?.legacy && !managed.links.size) return undefined;
    const graph = install ? input : collectStoreGraph(pendingRoots, storeRoot, mode === 'hard' || !!managed);
    const graphMissing = 'missing' in graph ? graph.missing : [];
    if (graphMissing.length) {
        const head = graphMissing.slice(0, 5).join('; ');
        const more = graphMissing.length > 5 ? ` (+${graphMissing.length - 5} more)` : '';
        throw err(ErrorKind.FileNotFound,
            `node_modules materialization failed (${graphMissing.length} missing): ${head}${more} (store ${storeRoot})`,
        );
    }

    const virtual = install || mode === 'hard';
    const locations = new Map<string, string>();
    const bodies: InstallPackage[] = [];
    if (virtual) {
        for (const pkg of graph.packages) {
            const key = virtualStoreKey(pkg.name, pkg.version);
            if (mode === 'soft' && !pkg.hasDependencies && !pkg.dependencies.size) {
                locations.set(key, pkg.storeDir);
            } else {
                locations.set(key, virtualBodyDir(projectDir, pkg.name, pkg.version));
                bodies.push(pkg);
            }
        }
    }
    const links: ProjectLink[] = [];
    for (const edge of pendingRoots) {
        const pkg = npmNameVersion(edge.childSpecPath)!;
        const id = pkg.name + '@' + pkg.version;
        const source = virtual ? locations.get(virtualStoreKey(pkg.name, pkg.version)) : joinPaths(storeRoot, id);
        if (!source) throw err(ErrorKind.FileNotFound, 'Missing root package: ' + id);
        links.push({ name: edge.name, spec: 'npm:' + id, source });
    }
    const manifest = { links, storeRoot, install };
    resetProjectRoots(projectDir, manifest, managed, previous?.roots);

    const failures: string[] = [];
    if (!virtual) {
        const total = links.length;
        let linked = 0;
        onLinked?.(0, total);
        await mapPool(links, LINK_CONCURRENCY, async ({ name, source }) => {
            const target = joinPaths(projectDir, 'node_modules', name);
            try {
                if (!pkgJsonExists(source)) throw err(ErrorKind.FileNotFound, 'store package missing: ' + source);
                await placeSoftLink(source, target);
            } catch (error) {
                failures.push('failed to link ' + name + ' into ' + target + ': ' + errMsg(error));
            }
            linked++;
            onLinked?.(linked, total);
        });
    } else {
        try {
            await materializeVirtualStore(
                links, bodies, locations, projectDir, install ? mode : undefined, onLinked, refreshBodies,
            );
        } catch (e) {
            failures.push(errMsg(e));
        }
    }

    if (failures.length > 0) {
        const head = failures.slice(0, 5).join('; ');
        const more = failures.length > 5 ? ` (+${failures.length - 5} more)` : '';
        throw err(ErrorKind.FileNotFound,
            `node_modules materialization failed (${failures.length} link(s)): ${head}${more}`,
        );
    }

    materializeProjectBins(pendingRoots, projectDir, storeRoot, managed);
    if (!managed) {
        writeProjectManifest(projectDir, links.map(link => link.name));
        return undefined;
    }
    const layout = projectLayout(manifest, graph.packages, mode);
    writeProjectManifest(projectDir, { ...manifest, layout });
    return layout;
}

/** Bounded concurrent map. Yields occasionally so the event loop stays responsive. */
async function mapPool<T>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
    if (!items.length) return;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let next = 0;
    const workers: Promise<void>[] = [];
    for (let w = 0; w < limit; w++) {
        workers.push((async () => {
            for (;;) {
                const i = next++;
                if (i >= items.length) return;
                await fn(items[i]!, i);
                if ((i & 7) === 7) await yieldEventLoop();
            }
        })());
    }
    await Promise.all(workers);
}

function collectStoreGraph(
    roots: ScanEdge[],
    storeRoot: string,
    includeOptional: boolean,
): { packages: InstallPackage[]; missing: string[] } {
    const out: InstallPackage[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    const queue: InstallPackage[] = [];

    for (const edge of roots) {
        const cv = npmNameVersion(edge.childSpecPath);
        if (!cv) continue;
        const dir = joinPaths(storeRoot, `${cv.name}@${cv.version}`);
        if (!fs.exists(joinPaths(dir, 'package.json'))) {
            missing.push(`store package missing: ${cv.name}@${cv.version}`);
            continue;
        }
        const id = `${cv.name}@${cv.version}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const pkg = { ...cv, storeDir: dir, dependencies: new Map() };
        if (includeOptional) out.push(pkg);
        queue.push(pkg);
    }

    for (const pkg of queue) {
        const manifest = readPkgFresh(pkg.storeDir);
        if (!manifest) continue;
        for (const dep of collectDeclaredDeps(manifest)) {
            if (dep.optional && !includeOptional) continue;
            const depDir = resolveStorePackage(storeRoot, dep.name, dep.range, pkg.storeDir);
            if (!depDir) {
                if (!dep.optional) missing.push(`${dep.name} (required by ${pkg.name}@${pkg.version})`);
                continue;
            }
            const cv = packageIdFromDir(storeRoot, depDir, dep.name);
            if (!cv) {
                if (!dep.optional) missing.push(`${dep.name} (required by ${pkg.name}@${pkg.version})`);
                continue;
            }
            if (dep.optional && !supportsOptionalPackage(cv.name, readPkgFresh(depDir))) continue;
            if (includeOptional) pkg.dependencies.set(dep.name, { ...cv, optional: dep.optional });
            const id = `${cv.name}@${cv.version}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const child = { ...cv, storeDir: depDir, dependencies: new Map() };
            if (includeOptional) out.push(child);
            queue.push(child);
        }
    }
    return { packages: out, missing };
}

/** pnpm-like key: `@scope/name@1.0.0` → `@scope+name@1.0.0`. */
function virtualStoreKey(name: string, version: string): string {
    return `${name.replace(/\//g, '+')}@${version}`;
}

function virtualPkgRoot(projectDir: string, name: string, version: string): string {
    return joinPaths(projectDir, 'node_modules', VIRTUAL_STORE, virtualStoreKey(name, version));
}

/** Package body dir inside the virtual store (…/node_modules/<name>). */
function virtualBodyDir(projectDir: string, name: string, version: string): string {
    return joinPaths(virtualPkgRoot(projectDir, name, version), 'node_modules', name);
}

async function materializeVirtualStore(
    links: ProjectLink[],
    bodies: InstallPackage[],
    locations: ReadonlyMap<string, string>,
    projectDir: string,
    installMode: 'soft' | 'hard' | undefined,
    onLinked?: (done: number, total: number) => void,
    refreshBodies?: ReadonlySet<string>,
): Promise<void> {
    const virtualRoot = joinPaths(projectDir, 'node_modules', VIRTUAL_STORE);
    if (bodies.length) ensureDir(virtualRoot);
    pruneVirtualOrphans(virtualRoot, new Set(bodies.map(pkg => virtualStoreKey(pkg.name, pkg.version))));

    // Soft jobs: one unit per edge + one per project root (progress must cover tail).
    type SoftJob = { source: string; target: string; label: string; optional: boolean };
    const softJobs: SoftJob[] = [];
    for (const pkg of bodies) {
        const body = virtualBodyDir(projectDir, pkg.name, pkg.version);
        const siblings = joinPaths(virtualPkgRoot(projectDir, pkg.name, pkg.version), 'node_modules');
        for (const [linkName, dep] of pkg.dependencies) {
            const nested = installMode === 'soft' || linkName === pkg.name;
            softJobs.push({
                source: locations.get(virtualStoreKey(dep.name, dep.version))!,
                target: joinPaths(nested ? joinPaths(body, 'node_modules') : siblings, linkName),
                label: `${linkName} under ${pkg.name}@${pkg.version}`,
                optional: dep.optional,
            });
        }
    }
    for (const { name, source, spec } of links) {
        softJobs.push({
            source,
            target: joinPaths(projectDir, 'node_modules', name),
            label: 'root ' + spec,
            optional: false,
        });
    }

    const total = Math.max(1, bodies.length + softJobs.length);
    onLinked?.(0, total);

    let linked = 0;
    const failures: string[] = [];
    const bump = () => {
        linked++;
        onLinked?.(linked, total);
    };

    await mapPool(bodies, LINK_CONCURRENCY, async (pkg) => {
        try {
            const body = virtualBodyDir(projectDir, pkg.name, pkg.version);
            const slot = virtualPkgRoot(projectDir, pkg.name, pkg.version);
            const stampPath = joinPaths(slot, BODY_STAMP);
            const layout = JSON.stringify([installMode, pkg.storeDir, [...pkg.dependencies.keys()].sort()]);
            if (!refreshBodies?.has(pkg.storeDir) && canSkipHardBody(pkg.storeDir, body, stampPath, layout)) {
                bump();
                return;
            }
            // Rebuild: invalidate the stamp BEFORE dropping the body so an
            // interrupted rebuild can't leave a partial body with a matching stamp.
            removeIfExists(slot);
            ensureDir(dirname(body));
            await hardlinkOrCopyDirRecursive(pkg.storeDir, body, {
                skipNames: ['node_modules'],
                yieldEvery: 256,
                yieldMs: 50,
            });
            // Write the stamp only after the copy has completed successfully.
            writeBodyStamp(stampPath, pkg.storeDir, layout);
            bump();
        } catch (e) {
            failures.push(`${pkg.name}@${pkg.version}: ${errMsg(e)}`);
        }
    });
    if (failures.length) {
        throw err(ErrorKind.Generic, failures.slice(0, 5).join('; '));
    }

    // Phase 2+3: dependency edges and project roots (bounded concurrency).
    await mapPool(softJobs, LINK_CONCURRENCY, async (job) => {
        try {
            if (!fs.exists(joinPaths(job.source, 'package.json'))) {
                if (job.optional) {
                    bump();
                    return;
                }
                throw err(ErrorKind.FileNotFound, `virtual package missing for ${job.label}: ${job.source}`);
            }
            await placeSoftLink(job.source, job.target);
            bump();
        } catch (e) {
            if (job.optional) {
                bump();
                return;
            }
            failures.push(`${job.label}: ${errMsg(e)}`);
        }
    });
    if (failures.length) {
        throw err(ErrorKind.Generic, failures.slice(0, 5).join('; '));
    }

    if (linked < total) onLinked?.(total, total);
}

/** Store package.json size + mtime ms — skip body only when both match stamp. */
function storePkgFingerprint(storeDir: string): { size: number; mtimeMs: number } | null {
    try {
        const st = fs.stat(joinPaths(storeDir, 'package.json'));
        const m = st.mtim;
        const raw = m instanceof Date ? m.getTime() : Number(m);
        // Floor so re-read stamps compare stably across Date/number paths.
        return { size: st.size, mtimeMs: Math.floor(raw) };
    } catch {
        return null;
    }
}

function canSkipHardBody(storeDir: string, bodyDir: string, stampPath: string, layout: string): boolean {
    if (!fs.exists(joinPaths(bodyDir, 'package.json'))) return false;
    const fp = storePkgFingerprint(storeDir);
    if (!fp) return false;
    try {
        const raw = engine.decodeString(fs.readFile(stampPath));
        const lines = raw.split('\n');
        const size = Number(lines[0]);
        const mtimeMs = Number(lines[1]);
        return size === fp.size && mtimeMs === fp.mtimeMs && lines[2] === layout;
    } catch {
        return false;
    }
}

function writeBodyStamp(stampPath: string, storeDir: string, layout: string): void {
    const fp = storePkgFingerprint(storeDir);
    if (!fp) return;
    ensureDir(dirname(stampPath));
    fs.writeFile(stampPath, engine.encodeString(`${fp.size}\n${fp.mtimeMs}\n${layout}`));
}

/** Drop virtual-store keys not in the desired install graph. */
function pruneVirtualOrphans(virtualRoot: string, desiredKeys: Set<string>): void {
    let keys: string[] = [];
    try {
        keys = fs.readdir(virtualRoot);
    } catch {
        return;
    }
    for (const key of keys) {
        if (desiredKeys.has(key)) continue;
        removeIfExists(joinPaths(virtualRoot, key));
    }
}

/**
 * Resolve name@range against the flat store. With `parentDir`, an install-owned
 * link there wins if it still satisfies `range` (materialize must not newer-match).
 */
export function resolveStorePackage(
    storeRoot: string,
    name: string,
    range: string,
    parentDir?: string,
): string | null {
    if (!isValidNpmPackageName(name)) return null;
    const dependency = npmDepTarget(name, range);
    const packageName = dependency.name;
    const norm = stripLeadingV(dependency.range.trim());
    const normalizedRange = norm || '*';
    const opaque = isOpaqueNpmDependencyRange(normalizedRange);

    if (parentDir) {
        const existing = readExistingDepTarget(parentDir, dependency.linkName);
        if (existing && packageSatisfiesRange(existing, normalizedRange)) {
            return existing;
        }
    }

    // github:/tarball pins are not store-selectable by semver or bare alias.
    // Without an install-owned parent link, materialize fail-closes (empty depDir).
    if (opaque) return null;

    if (norm && isExactVersion(norm)) {
        const dir = joinPaths(storeRoot, `${packageName}@${norm}`);
        if (pkgJsonExists(dir)) return dir;
    }

    // Semver ranges must not pick URL/github store keys (`1.2.3+u` + 8 hex).
    const versions = listStoreVersions(storeRoot, packageName).filter(v => !isNpmUrlStoreVersion(v));
    if (versions.length > 0) {
        const matched = matchLatestVersion(versions, normalizedRange)
            ?? (versions.includes(norm) ? norm : null);
        if (matched) {
            const dir = joinPaths(storeRoot, `${packageName}@${matched}`);
            if (pkgJsonExists(dir)) return dir;
        }
    }

    // Alias symlink/dir: <store>/<name> — only when it satisfies the range.
    // The alias points at the last-written version, which may be unrelated.
    const alias = joinPaths(storeRoot, packageName);
    if (pkgJsonExists(alias) && packageSatisfiesRange(alias, normalizedRange)) {
        try {
            return fs.realpath(alias);
        } catch {
            return alias;
        }
    }
    return null;
}

/** Absolute store (or package) dir currently linked as parent/node_modules/name. */
function readExistingDepTarget(parentDir: string, depName: string): string | null {
    if (!isValidNpmPackageName(depName)) return null;
    const target = joinPaths(parentDir, 'node_modules', depName);
    let st: ReturnType<typeof fs.lstat> | null = null;
    try {
        st = fs.lstat(target);
    } catch {
        return null;
    }
    if (!st) return null;
    try {
        if (st.isSymbolicLink) {
            // readlink/realpath return NATIVE separators; every consumer of this
            // value (packageIdFromDir's storeRoot prefix match, linkSource) is
            // posix, so normalize here or the store-identity branch is skipped.
            const linked = toPosixPath(fs.readlink(target));
            // Prefer realpath so alias/relative links normalize to store path.
            try {
                const real = toPosixPath(fs.realpath(target));
                if (pkgJsonExists(real)) return real;
            } catch {}
            if (pkgJsonExists(linked)) return linked;
            return null;
        }
        if (st.isDirectory && pkgJsonExists(target)) {
            try {
                return toPosixPath(fs.realpath(target));
            } catch {
                return target;
            }
        }
    } catch {
        return null;
    }
    return null;
}

function packageSatisfiesRange(pkgDir: string, range: string): boolean {
    const r = stripLeadingV(range.trim()) || '*';
    // github:/tarball pins are install-owned. Trust a linked package.json here;
    // resolveStorePackage never picks opaque deps via store alias/semver alone.
    if (isOpaqueNpmDependencyRange(r)) return pkgJsonExists(pkgDir);
    const pkg = readPkgFresh(pkgDir);
    const ver = pkg?.version != null ? String(pkg.version) : null;
    if (!ver) return false;
    if (isExactVersion(r)) return ver === r;
    // matchLatestVersion([ver], range) === ver ⇔ satisfies
    return matchLatestVersion([ver], r) === ver || ver === r;
}

/** Readdir results for the read-only store, keyed by dir. Cleared at each
 *  materialize/view entry point so a listing never outlives one run. */
const storeListings = new Map<string, string[]>();

function listStoreDir(dir: string): string[] {
    const hit = storeListings.get(dir);
    // [] is a valid negative listing — do not re-readdir every miss.
    if (hit !== undefined) return hit;
    let listing: string[];
    try {
        listing = fs.readdir(dir);
    } catch {
        listing = [];
    }
    storeListings.set(dir, listing);
    return listing;
}

function listStoreVersions(storeRoot: string, name: string): string[] {
    if (!isValidNpmPackageName(name)) return [];
    const versions: string[] = [];
    const slash = name.indexOf('/');
    const dir = slash === -1 ? storeRoot : joinPaths(storeRoot, name.slice(0, slash));
    const prefix = `${name.slice(slash + 1)}@`;
    for (const entry of listStoreDir(dir)) {
        if (!entry.startsWith(prefix)) continue;
        const version = entry.slice(prefix.length);
        if (version && !version.includes('/')) versions.push(version);
    }
    return versions;
}

function packageIdFromDir(
    storeRoot: string,
    depDir: string,
    fallbackName: string,
): { name: string; version: string } | null {
    // Prefer store path identity — URL-tagged dirs keep `+u…` (package.json does not).
    const rel = relativePath(storeRoot, depDir);
    if (rel !== null && rel !== '') {
        const at = rel.startsWith('@') ? rel.indexOf('@', 1) : rel.indexOf('@');
        if (at > 0) {
            const name = rel.slice(0, at);
            const version = rel.slice(at + 1);
            if (isValidNpmPackageName(name) && isExactVersion(version)) return { name, version };
        }
    }
    const pkg = readPkgFresh(depDir);
    if (pkg?.name && pkg.version && isValidNpmPackageName(pkg.name) && isExactVersion(String(pkg.version))) {
        return { name: pkg.name, version: String(pkg.version) };
    }
    if (isValidNpmPackageName(fallbackName)) {
        return { name: fallbackName, version: '0.0.0' };
    }
    return null;
}

function pkgJsonExists(dir: string): boolean {
    return fs.exists(joinPaths(dir, 'package.json'));
}

function stripLeadingV(range: string): string {
    if (range.length > 1 && (range[0] === 'v' || range[0] === 'V') && range[1]! >= '0' && range[1]! <= '9') {
        return range.slice(1);
    }
    return range;
}

function isExactVersion(range: string): boolean {
    // plain x.y.z with optional prerelease/build — no range operators
    if (/[<>*=|^~\s]/.test(range)) return false;
    return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(range);
}

async function placeSoftLink(linkSource: string, targetDir: string): Promise<void> {
    ensureDir(dirname(targetDir));
    let existing: ReturnType<typeof fs.lstat> | null = null;
    try {
        existing = fs.lstat(targetDir);
    } catch {}
    if (existing) {
        if (existing.isSymbolicLink) {
            // readlink returns native separators; linkSource is posix.
            try {
                if (toPosixPath(fs.readlink(targetDir)) === toPosixPath(linkSource)) return;
            } catch {}
            try {
                if (fs.realpath(targetDir) === fs.realpath(linkSource)) return;
            } catch {}
        }
        removeExisting(targetDir, existing);
    }
    if (isWindows) await asyncfs.symlink(linkSource, targetDir, asyncfs.FS_SYMLINK_JUNCTION);
    else fs.symlink(linkSource, targetDir);
}

function partitionRootEdges(edges: ScanEdge[]): ScanEdge[] {
    const root = new Map<string, ScanEdge>();
    for (const edge of edges) {
        if (edge.parentSpecPath.startsWith('npm:') || !isValidNpmPackageName(edge.name) || !npmNameVersion(edge.childSpecPath)) continue;
        root.set(edge.name, edge);
    }
    return [...root.values()];
}

function managedProjectRoots(projectDir: string, storeRoot: string, previous = readProjectManifest(projectDir)): ManagedRoots {
    const links = new Map<string, ProjectLink>();
    const modules = joinPaths(projectDir, 'node_modules');
    const virtualRoot = joinPaths(modules, VIRTUAL_STORE);
    const candidates = previous.links ?? previous.roots;
    for (const candidate of candidates) {
        const name = typeof candidate === 'string' ? candidate : candidate.name;
        const link = joinPaths(modules, name);
        let target: string;
        try {
            if (!fs.lstat(link).isSymbolicLink) continue;
            target = toPosixPath(fs.readlink(link));
            if (isWindows && target.startsWith('//?/')) {
                target = target.startsWith('//?/UNC/') ? '//' + target.slice(8) : target.slice(4);
            }
        } catch (error) {
            if (isMissingFileError(error)) continue;
            throw error;
        }
        if (typeof candidate !== 'string') {
            if (relativePath(candidate.source, target) === '') links.set(name, candidate);
            continue;
        }
        const store = relativePath(storeRoot, target);
        let id = store;
        if (!id) {
            const slot = relativePath(virtualRoot, target)?.split('/', 1)[0];
            if (!slot) continue;
            id = slot.startsWith('@') ? slot.replace('+', '/') : slot;
        }
        const spec = 'npm:' + id;
        const pkg = npmNameVersion(spec);
        if (!pkg) continue;
        const expected = store ? joinPaths(storeRoot, pkg.name + '@' + pkg.version)
            : virtualBodyDir(projectDir, pkg.name, pkg.version);
        if (relativePath(expected, target) === '') links.set(name, { name, spec, source: target });
    }
    return { links, legacy: !previous.links };
}

function resetProjectRoots(projectDir: string, manifest: ManagedManifest, managed?: ManagedRoots, legacy: string[] = []): void {
    const nodeModulesDir = joinPaths(projectDir, 'node_modules');
    const previous = managed?.links.keys() ?? legacy;
    const next = new Map(manifest.links.map(link => [link.name, link.source]));
    for (const name of next.keys()) {
        if (!managed || managed.links.has(name)) continue;
        const path = joinPaths(nodeModulesDir, name);
        try {
            fs.lstat(path);
        } catch (error) {
            if (isMissingFileError(error)) continue;
            throw error;
        }
        throw err(ErrorKind.Generic, 'Refusing to replace unmanaged package: ' + path);
    }
    if (managed) {
        const retained = [...managed.links.values()].filter(link => next.get(link.name) !== link.source);
        writeProjectManifest(projectDir, { ...manifest, links: [...manifest.links, ...retained] });
    }
    for (const name of previous) {
        if (next.has(name)) continue;
        const path = joinPaths(nodeModulesDir, name);
        if (managed) fs.unlink(path);
        else removeIfExists(path);
    }
}

function removeIfExists(p: string): void {
    let stat: ReturnType<typeof fs.lstat> | null = null;
    try {
        stat = fs.lstat(p);
    } catch {}
    if (!stat) return;
    removeExisting(p, stat);
}

function removeExisting(p: string, stat: { isDirectory: boolean; isSymbolicLink: boolean }): void {
    if (!stat.isSymbolicLink && stat.isDirectory) {
        removeDirRecursiveSync(p);
        return;
    }
    try {
        fs.unlink(p);
    } catch {}
}

function removeDirRecursiveSync(dir: string): void {
    for (const entry of fs.readdir(dir, true)) {
        removeExisting(joinPaths(dir, entry.name), entry);
    }
    try {
        fs.rmdir(dir);
    } catch {}
}
