import { hasExpectedContent, writeAtomically } from '../../cts/src/pack/integrity';
import { getBinMap, isSafeBinName, readPkgFresh, resolvePackageBinPath } from '../../cts/src/resolve/pkg';
import { ensureDir, isMissingFileError, readText } from '../../cts/src/utils/io';
import { isRecord, npmNameVersion } from '../../cts/src/utils/misc';
import { joinPaths, relativePath, toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import { createWinBinShim, WIN_BIN_HEADER } from '../tasks/shell';
import type { ScanEdge } from './linker';
import type { ManagedRoots } from './project-manifest';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');

export const BIN_MANIFEST = '.cts-bins.json';

function pruneOwnedBins(
    path: string, binDir: string, desired: ReadonlyMap<string, string>, storeRoot: string, managed?: ManagedRoots,
): Map<string, string> {
    const retained = new Map<string, string>();
    let previous: unknown;
    try {
        previous = JSON.parse(readText(path));
    } catch (error) {
        if (error instanceof SyntaxError) return retained;
        if (!isMissingFileError(error)) throw error;
        if (!managed?.legacy || !managed.links.size || !fs.exists(binDir)) return retained;
        const legacy = new Map<string, string>();
        for (const { spec } of managed.links.values()) {
            const id = npmNameVersion(spec);
            if (id) collectBins(legacy, joinPaths(storeRoot, id.name + '@' + id.version));
        }
        previous = Object.fromEntries(legacy);
    }
    if (!isRecord(previous)) return retained;
    for (const [name, source] of Object.entries(previous)) {
        if (!isSafeBinName(name) || typeof source !== 'string') continue;
        const target = joinPaths(binDir, name);
        try {
            const stat = fs.lstat(target);
            if (stat.isSymbolicLink) {
                if (toPosixPath(fs.readlink(target)) !== source) continue;
            } else if (!stat.isFile || !name.endsWith('.cmd') || !source.startsWith(WIN_BIN_HEADER) ||
                !hasExpectedContent(target, engine.encodeString(source))) continue;
            if (desired.get(name) === source) retained.set(name, source);
            else fs.unlink(target);
        } catch (error) {
            if (!isMissingFileError(error)) throw error;
        }
    }
    return retained;
}

function collectBins(bins: Map<string, string>, dir: string, modules?: string): void {
    const pkg = readPkgFresh(dir);
    if (!pkg) return;
    for (const [name, path] of Object.entries(getBinMap(pkg))) {
        const source = resolvePackageBinPath(dir, path);
        if (!source) continue;
        if (!modules) {
            bins.set(name, source);
            continue;
        }
        const relative = relativePath(modules, source);
        if (!relative) continue;
        const target = '../' + relative;
        if (isWindows) bins.set(name + '.cmd', createWinBinShim(source, target));
        else bins.set(name, target);
    }
}

export function materializeProjectBins(
    roots: ScanEdge[], projectDir: string, storeRoot: string, managed?: ManagedRoots,
): void {
    const modules = joinPaths(projectDir, 'node_modules');
    const binDir = joinPaths(modules, '.bin');
    const manifest = joinPaths(modules, BIN_MANIFEST);
    const desired = new Map<string, string>();
    for (const edge of roots) {
        const id = npmNameVersion(edge.childSpecPath);
        if (!id) continue;
        const dir = managed ? joinPaths(modules, edge.name) : joinPaths(storeRoot, `${id.name}@${id.version}`);
        collectBins(desired, dir, managed ? modules : undefined);
    }

    if (!desired.size && !fs.exists(manifest) && !(managed?.legacy && managed.links.size && fs.exists(binDir))) return;
    let owned: Map<string, string>;
    try {
        owned = pruneOwnedBins(manifest, binDir, desired, storeRoot, managed);
    } catch (error) {
        if (managed) throw error;
        owned = new Map();
    }
    let failure: unknown;
    for (const [name, source] of desired) {
        if (owned.has(name)) continue;
        const target = joinPaths(binDir, name);
        try {
            try {
                const stat = fs.lstat(target);
                if (managed || (stat.isDirectory && !stat.isSymbolicLink)) continue;
                if (stat.isSymbolicLink && toPosixPath(fs.readlink(target)) === source) {
                    owned.set(name, source);
                    continue;
                }
                fs.unlink(target);
            } catch (error) {
                if (!isMissingFileError(error)) throw error;
            }
            ensureDir(binDir);
            if (isWindows && managed) writeAtomically(target, engine.encodeString(source), ensureDir);
            else if (isWindows) fs.symlink(source, target, 'file');
            else fs.symlink(source, target);
            owned.set(name, source);
        } catch (error) {
            if (managed) {
                failure = error;
                break;
            }
        }
    }
    try {
        writeAtomically(manifest, engine.encodeString(JSON.stringify(Object.fromEntries(owned))), ensureDir);
    } catch (error) {
        if (managed) throw failure ?? error;
    }
    if (failure) throw failure;
}
