import type { NodeModulesMode } from '../../cts/src/types';
import {
    joinPaths, dirname, ensureDir, errMsg, npmNameVersion, isWindows,
    hardlinkOrCopyDirRecursive, matchLatestVersion, isValidNpmPackageName, npmDepTarget,
    yieldEventLoop, toPosixPath, relativePath, isOpaqueNpmDependencyRange, isNpmUrlStoreVersion,
} from '../../cts/src/utils';
import { err, ErrorKind } from '../../cts/src/errors';
import { getBinMap, readPkgFresh, resolvePackageBinPath } from '../../cts/src/resolve/pkg';
import { collectDeclaredDeps } from '../../cts/src/resolve/dependencies';

const fs = import.meta.use('fs');
const asyncfs = import.meta.use('asyncfs');
const engine = import.meta.use('engine');

const MANIFEST = '.cts-node-modules.json';
/** Project-local virtual store (pnpm-style); bodies hardlinked once per id. */
const VIRTUAL_STORE = '.cts';
/** Sidecar next to virtual body: store package.json size+mtime for skip. */
const BODY_STAMP = '.cts-body-stamp';
/** Hard: one body tree per unique package — higher concurrency is safe. */
const HARD_LINK_CONCURRENCY = 8;
const SOFT_LINK_CONCURRENCY = 8;

export interface ScanEdge {
    parentSpecPath: string;
    name: string;
    childSpecPath: string;
    childLocalPath: string;
}

/** Read-only install-graph edge (parent → dep store dir), for inspection/tests. */
export interface ViewEdge {
    parentName: string;
    parentVersion: string;
    depName: string;
    /** Absolute path to the resolved store package directory. */
    depDir: string;
    /** When true, missing store target is skipped (optional peer/dep). */
    optional: boolean;
}

function safeUnlink(path: string): void {
    try {
        fs.unlink(path);
    } catch {}
}

function safeRmdir(path: string): void {
    try {
        fs.rmdir(path);
    } catch {}
}

/**
 * Materialize a project-local node_modules tree (never writes the store: install
 * owns store-internal soft links). soft — project-root links into the flat store;
 * hard — pnpm-style virtual store under `node_modules/.cts/`.
 * Fails closed on missing required store packages / link errors.
 */
export async function materializeNodeModules(
    edges: ScanEdge[],
    mode: Exclude<NodeModulesMode, 'normal'>,
    cacheDir: string,
    projectDir: string,
    onLinked?: (done: number, total: number) => void,
    refreshBodies?: ReadonlySet<string>,
): Promise<void> {
    storeListings.clear();
    const storeRoot = joinPaths(cacheDir, 'npm');
    const rootEdges = partitionRootEdges(edges);

    const pendingRoots: ScanEdge[] = [];
    for (const edge of rootEdges) {
        if (resolveRootTargetDir(edge, projectDir) && npmNameVersion(edge.childSpecPath)) {
            pendingRoots.push(edge);
        }
    }

    // Only project-level roots are pruned against the previous manifest.
    resetProjectRoots(projectDir, rootEdges);

    // Read-only completeness check (no store writes). Hard mode also keeps the
    // reachable package list from this traversal for its virtual store bodies.
    const graph = collectHardPackages(pendingRoots, storeRoot, mode === 'hard');
    const graphMissing = graph.missing;
    if (graphMissing.length) {
        const head = graphMissing.slice(0, 5).join('; ');
        const more = graphMissing.length > 5 ? ` (+${graphMissing.length - 5} more)` : '';
        throw err(ErrorKind.FileNotFound,
            `node_modules materialization failed (${graphMissing.length} missing): ${head}${more} (store ${storeRoot})`,
        );
    }

    let linked = 0;
    const failures: string[] = [];
    const concurrency = mode === 'hard' ? HARD_LINK_CONCURRENCY : SOFT_LINK_CONCURRENCY;

    if (mode === 'soft') {
        const total = pendingRoots.length;
        onLinked?.(0, total);
        await mapPool(pendingRoots, concurrency, async (edge) => {
            try {
                await linkProjectRootSoft(edge, storeRoot, projectDir);
            } catch (e) {
                failures.push(errMsg(e));
            }
            linked++;
            onLinked?.(linked, total);
        });
    } else {
        try {
            linked = await materializeHardVirtual(
                pendingRoots, graph.packages, storeRoot, projectDir, concurrency, onLinked,
                refreshBodies,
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

    // Project .bin is not part of the install graph (bin maps live in package.json).
    materializeProjectBins(rootEdges, storeRoot, projectDir);

    writeProjectManifest(projectDir, rootEdges.map((edge) => edge.name));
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

interface HardPkg {
    name: string;
    version: string;
    storeDir: string;
}

interface InstallGraph {
    packages: HardPkg[];
    missing: string[];
}

/** Read-only graph check; retain packages only for hard materialization. */
function collectHardPackages(
    roots: ScanEdge[],
    storeRoot: string,
    includeOptional: boolean,
): InstallGraph {
    const out: HardPkg[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    const queue: HardPkg[] = [];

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
        const pkg = { name: cv.name, version: cv.version, storeDir: dir };
        if (includeOptional) out.push(pkg);
        queue.push(pkg);
    }

    while (queue.length > 0) {
        const pkg = queue.shift()!;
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
            if (!cv) continue;
            const id = `${cv.name}@${cv.version}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const child = { name: cv.name, version: cv.version, storeDir: depDir };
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

/**
 * Hard materialize (incremental): prune stale `.cts` keys, skip bodies whose stamp
 * matches, then soft-link deps and project roots into the virtual bodies.
 */
async function materializeHardVirtual(
    roots: ScanEdge[],
    packages: HardPkg[],
    storeRoot: string,
    projectDir: string,
    concurrency: number,
    onLinked?: (done: number, total: number) => void,
    refreshBodies?: ReadonlySet<string>,
): Promise<number> {
    const desiredKeys = new Set<string>();
    for (const pkg of packages) desiredKeys.add(virtualStoreKey(pkg.name, pkg.version));

    const virtualRoot = joinPaths(projectDir, 'node_modules', VIRTUAL_STORE);
    ensureDir(virtualRoot);
    pruneVirtualOrphans(virtualRoot, desiredKeys);

    // Soft jobs: one unit per edge + one per project root (progress must cover tail).
    type SoftJob = { source: string; target: string; label: string; optional: boolean };
    const softJobs: SoftJob[] = [];
    for (const pkg of packages) {
        const manifest = readPkgFresh(pkg.storeDir);
        if (!manifest) continue;
        const nm = joinPaths(virtualPkgRoot(projectDir, pkg.name, pkg.version), 'node_modules');
        for (const dep of collectDeclaredDeps(manifest)) {
            const depDir = resolveStorePackage(storeRoot, dep.name, dep.range, pkg.storeDir);
            const cv = depDir && packageIdFromDir(storeRoot, depDir, dep.name);
            if (!cv) {
                if (dep.optional) continue;
                throw err(ErrorKind.FileNotFound,
                    `store package missing for ${dep.name} (required by ${pkg.name}@${pkg.version}) in ${storeRoot}`,
                );
            }
            softJobs.push({
                source: virtualBodyDir(projectDir, cv.name, cv.version),
                target: joinPaths(nm, dep.name),
                label: `${dep.name} under ${pkg.name}@${pkg.version}`,
                optional: dep.optional,
            });
        }
    }
    for (const edge of roots) {
        const targetDir = resolveRootTargetDir(edge, projectDir);
        const cv = npmNameVersion(edge.childSpecPath);
        if (!targetDir || !cv) continue;
        softJobs.push({
            source: virtualBodyDir(projectDir, cv.name, cv.version),
            target: targetDir,
            label: `root ${cv.name}@${cv.version}`,
            optional: false,
        });
    }

    const total = Math.max(1, packages.length + softJobs.length);
    onLinked?.(0, total);

    let linked = 0;
    const failures: string[] = [];
    const bump = () => {
        linked++;
        onLinked?.(linked, total);
    };

    // Phase 1: bodies — skip when stamp matches store package.json size+mtime.
    await mapPool(packages, concurrency, async (pkg) => {
        try {
            const body = virtualBodyDir(projectDir, pkg.name, pkg.version);
            const stampPath = joinPaths(virtualPkgRoot(projectDir, pkg.name, pkg.version), BODY_STAMP);
            if (!refreshBodies?.has(pkg.storeDir) && canSkipHardBody(pkg.storeDir, body, stampPath)) {
                bump();
                return;
            }
            // Rebuild: invalidate the stamp BEFORE dropping the body so an
            // interrupted rebuild can't leave a partial body with a matching stamp.
            removeIfExists(stampPath);
            removeIfExists(body);
            ensureDir(dirname(body));
            await hardlinkOrCopyDirRecursive(pkg.storeDir, body, {
                skipNames: ['node_modules'],
                yieldEvery: 256,
                yieldMs: 50,
            });
            // Write the stamp only after the copy has completed successfully.
            writeBodyStamp(stampPath, pkg.storeDir);
            bump();
        } catch (e) {
            failures.push(`${pkg.name}@${pkg.version}: ${errMsg(e)}`);
        }
    });
    if (failures.length) {
        throw err(ErrorKind.Generic, failures.slice(0, 5).join('; '));
    }

    // Phase 2+3: dependency edges and project roots (bounded concurrency).
    await mapPool(softJobs, concurrency, async (job) => {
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
    return linked;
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

/** Skip when body package.json exists and stamp matches current store package.json. */
function canSkipHardBody(storeDir: string, bodyDir: string, stampPath: string): boolean {
    if (!fs.exists(joinPaths(bodyDir, 'package.json'))) return false;
    const fp = storePkgFingerprint(storeDir);
    if (!fp) return false;
    try {
        const raw = engine.decodeString(fs.readFile(stampPath));
        const lines = raw.split('\n');
        const size = Number(lines[0]);
        const mtimeMs = Number(lines[1]);
        return size === fp.size && mtimeMs === fp.mtimeMs;
    } catch {
        return false;
    }
}

function writeBodyStamp(stampPath: string, storeDir: string): void {
    const fp = storePkgFingerprint(storeDir);
    if (!fp) return;
    ensureDir(dirname(stampPath));
    fs.writeFile(stampPath, engine.encodeString(`${fp.size}\n${fp.mtimeMs}\n`));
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
 * Read-only install-graph edges from package.json deps/peers; never writes the store.
 */
export function buildInstallViewEdges(edges: ScanEdge[], storeRoot: string): ViewEdge[] {
    storeListings.clear();
    const seeds = collectSeedPackages(edges, storeRoot);
    const out: ViewEdge[] = [];
    const seenPkg = new Set<string>();
    const queue: Array<{ name: string; version: string; dir: string }> = [...seeds];

    while (queue.length > 0) {
        const pkg = queue.shift()!;
        const id = `${pkg.name}@${pkg.version}`;
        if (seenPkg.has(id)) continue;
        seenPkg.add(id);

        const manifest = readPkgFresh(pkg.dir);
        if (!manifest) continue;

        const declared = collectDeclaredDeps(manifest);
        for (const dep of declared) {
            // Prefer install-owned links under parent/node_modules — never
            // retarget to a newer store match of the same range.
            const depDir = resolveStorePackage(storeRoot, dep.name, dep.range, pkg.dir);
            const cv = depDir && packageIdFromDir(storeRoot, depDir, dep.name);
            if (depDir) {
                if (!cv || (cv.name === pkg.name && cv.version === pkg.version)) continue;
            } else if (dep.optional) {
                continue;
            }
            out.push({
                parentName: pkg.name,
                parentVersion: pkg.version,
                depName: dep.name,
                depDir: depDir ?? '',
                optional: dep.optional,
            });

            if (depDir && cv && !seenPkg.has(`${cv.name}@${cv.version}`)) {
                queue.push({ name: cv.name, version: cv.version, dir: depDir });
            }
        }
    }

    return out;
}

function collectSeedPackages(
    edges: ScanEdge[],
    storeRoot: string,
): Array<{ name: string; version: string; dir: string }> {
    const map = new Map<string, { name: string; version: string; dir: string }>();
    const add = (name: string, version: string) => {
        if (!isValidNpmPackageName(name) || !isExactVersion(version)) return;
        const key = `${name}@${version}`;
        if (map.has(key)) return;
        const dir = joinPaths(storeRoot, `${name}@${version}`);
        if (!fs.exists(joinPaths(dir, 'package.json'))) return;
        map.set(key, { name, version, dir });
    };

    for (const edge of edges) {
        if (edge.parentSpecPath.startsWith('npm:')) {
            const pv = npmNameVersion(edge.parentSpecPath);
            if (pv) add(pv.name, pv.version);
        }
        const cv = npmNameVersion(edge.childSpecPath);
        if (cv) add(cv.name, cv.version);
    }
    return [...map.values()];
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
    if (isExactVersion(r)) return ver === r || ver === stripLeadingV(r);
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

/** Symlink each root package's bin entries into <project>/node_modules/.bin. */
function materializeProjectBins(
    rootEdges: ScanEdge[],
    storeRoot: string,
    projectDir: string,
): void {
    const binDir = joinPaths(projectDir, 'node_modules', '.bin');
    for (const edge of rootEdges) {
        const cv = npmNameVersion(edge.childSpecPath);
        if (!cv) continue;
        const pkgDir = joinPaths(storeRoot, `${cv.name}@${cv.version}`);
        const pkg = readPkgFresh(pkgDir);
        if (!pkg) continue;
        const binMap = getBinMap(pkg);
        for (const binName in binMap) {
            const rel = binMap[binName];
            if (!rel) continue;
            const source = resolvePackageBinPath(pkgDir, rel);
            if (!source) continue;
            const target = joinPaths(binDir, binName);
            try {
                let same = false;
                try {
                    same = fs.realpath(target) === fs.realpath(source);
                } catch {
                    same = false;
                }
                if (same) continue;
                // Stale/wrong bin from a prior root version — replace soft links.
                try {
                    const st = fs.lstat(target);
                    if (st.isSymbolicLink || !st.isDirectory) fs.unlink(target);
                } catch {}
                if (fs.exists(target)) continue;
                ensureDir(binDir);
                // Project .bin entries are files (Windows needs type=file).
                if (isWindows) fs.symlink(source, target, 'file');
                else fs.symlink(source, target);
                // Bin is a symlink into the read-only store — never chmod the store source.
            } catch {
                // Best-effort: missing bin must not fail the whole materialize.
            }
        }
    }
}

function resolveRootTargetDir(edge: ScanEdge, projectDir: string): string | null {
    if (edge.parentSpecPath.startsWith('npm:') || !isValidNpmPackageName(edge.name)) return null;
    return joinPaths(projectDir, 'node_modules', edge.name);
}

/** Soft: project root → store package (store itself is never written). */
async function linkProjectRootSoft(
    edge: ScanEdge,
    storeRoot: string,
    projectDir: string,
): Promise<void> {
    const targetDir = resolveRootTargetDir(edge, projectDir);
    const cv = npmNameVersion(edge.childSpecPath);
    if (!targetDir || !cv) return;
    const linkSource = joinPaths(storeRoot, `${cv.name}@${cv.version}`);
    try {
        if (!fs.exists(joinPaths(linkSource, 'package.json'))) {
            throw err(ErrorKind.FileNotFound, `store package missing: ${linkSource}`);
        }
        await placeSoftLink(linkSource, targetDir);
    } catch (e) {
        throw err(ErrorKind.FileNotFound, `failed to link ${edge.name} into ${targetDir}: ${errMsg(e)}`, e);
    }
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
        if (edge.parentSpecPath.startsWith('npm:')) continue;
        root.set(edge.name, edge);
    }
    return [...root.values()];
}

function resetProjectRoots(projectDir: string, rootEdges: ScanEdge[]): void {
    const nodeModulesDir = joinPaths(projectDir, 'node_modules');
    const previous = readProjectManifest(projectDir);
    const next = new Set<string>();
    for (const edge of rootEdges) next.add(edge.name);
    for (const name of previous) {
        if (!next.has(name)) removeIfExists(joinPaths(nodeModulesDir, name));
    }
}

function readProjectManifest(projectDir: string): string[] {
    const p = joinPaths(projectDir, 'node_modules', MANIFEST);
    try {
        const parsed: unknown = JSON.parse(engine.decodeString(fs.readFile(p)));
        if (!Array.isArray(parsed)) return [];
        const out: string[] = [];
        for (let i = 0; i < parsed.length; i++) {
            const value = parsed[i];
            if (typeof value === 'string' && isValidNpmPackageName(value)) out.push(value);
        }
        return out;
    } catch {
        return [];
    }
}

function writeProjectManifest(projectDir: string, names: string[]): void {
    const nodeModulesDir = joinPaths(projectDir, 'node_modules');
    if (!names.length && !fs.exists(nodeModulesDir)) return;
    ensureDir(nodeModulesDir);
    const unique = new Set<string>();
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (isValidNpmPackageName(name)) unique.add(name);
    }
    const sorted = [...unique].sort();
    fs.writeFile(joinPaths(nodeModulesDir, MANIFEST), engine.encodeString(JSON.stringify(sorted)));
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
    if (stat.isSymbolicLink) {
        safeUnlink(p);
        return;
    }
    if (stat.isDirectory) {
        removeDirRecursiveSync(p);
        return;
    }
    safeUnlink(p);
}

function removeDirRecursiveSync(dir: string): void {
    for (const entry of fs.readdir(dir, true)) {
        const p = joinPaths(dir, entry.name);
        if (entry.isSymbolicLink || !entry.isDirectory) {
            safeUnlink(p);
        } else {
            removeDirRecursiveSync(p);
        }
    }
    safeRmdir(dir);
}
