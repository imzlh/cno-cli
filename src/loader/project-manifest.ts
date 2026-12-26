import { writeAtomically } from '../../cts/src/pack/integrity';
import { ensureDir, readText } from '../../cts/src/utils/io';
import { isRecord, isValidNpmPackageName, npmNameVersion } from '../../cts/src/utils/misc';
import { isAbsolute, joinPaths } from '../../cts/src/utils/path';
import type { InstallPackage } from './linker';

const algorithm = import.meta.use('algorithm');
const engine = import.meta.use('engine');
const fs = import.meta.use('fs');

export const PROJECT_MANIFEST = 'node_modules/.cts-node-modules.json';

export interface ProjectLink {
    name: string;
    spec: string;
    source: string;
}

export interface ManagedRoots {
    links: Map<string, ProjectLink>;
    legacy: boolean;
}

export interface ManagedManifest {
    links: ProjectLink[];
    storeRoot: string;
    install: boolean;
    layout?: number;
}

interface ProjectManifest extends Partial<ManagedManifest> {
    roots: string[];
}

export function projectLayout(manifest: ManagedManifest, packages: InstallPackage[], mode: 'soft' | 'hard'): number {
    const edges = manifest.links.map(link => JSON.stringify([link.name, link.spec, link.source]));
    for (const pkg of packages) {
        const id = pkg.name + '@' + pkg.version;
        for (const [linkName, target] of pkg.dependencies) {
            edges.push(JSON.stringify([id, linkName, target.name, target.version]));
        }
    }
    const bytes = engine.encodeString(JSON.stringify([manifest.install, mode, manifest.storeRoot, edges.sort()]));
    return Number(BigInt.asUintN(48, algorithm.xxHash64(bytes))) + 1;
}

export function readProjectManifest(projectDir: string): ProjectManifest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readText(joinPaths(projectDir, PROJECT_MANIFEST)));
    } catch {
        return { roots: [] };
    }
    if (Array.isArray(parsed)) {
        return { roots: parsed.filter((name): name is string => typeof name === 'string' && isValidNpmPackageName(name)) };
    }
    if (!isRecord(parsed) || typeof parsed.storeRoot !== 'string' || !isAbsolute(parsed.storeRoot) ||
        !Array.isArray(parsed.links)) return { roots: [] };
    const links = parsed.links.filter((link): link is ProjectLink => isRecord(link) &&
        typeof link.name === 'string' && isValidNpmPackageName(link.name) &&
        typeof link.spec === 'string' && npmNameVersion(link.spec) !== null &&
        typeof link.source === 'string' && isAbsolute(link.source));
    const { storeRoot, layout } = parsed;
    return {
        roots: links.map(link => link.name), links, storeRoot, install: parsed.install === true,
        layout: typeof layout === 'number' && Number.isSafeInteger(layout) && layout > 0 && layout <= 2 ** 48
            ? layout : undefined,
    };
}

export function writeProjectManifest(projectDir: string, manifest: ManagedManifest | string[]): void {
    if (Array.isArray(manifest)) {
        if (!manifest.length && !fs.exists(joinPaths(projectDir, 'node_modules'))) return;
        manifest = [...new Set(manifest.filter(isValidNpmPackageName))].sort();
    }
    writeAtomically(joinPaths(projectDir, PROJECT_MANIFEST), engine.encodeString(JSON.stringify(manifest)), ensureDir);
}
