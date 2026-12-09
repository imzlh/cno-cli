import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { loadNpmConfig } from '../../cts/src/resolve/npm-config.ts';

/**
 * Seed a fake npm cache entry: `npm/<pkg>@<version>/` with a package.json and
 * arbitrary payload files. Scoped names nest under their `@scope` directory.
 * Returns the package directory.
 */
export async function writeCachedNpmPackage(
    cacheDir: string,
    name: string,
    version: string,
    pkg: Record<string, unknown>,
    files: Record<string, string>,
): Promise<string> {
    const slash = name.indexOf('/');
    const dir = name.startsWith('@') && slash !== -1
        ? join(cacheDir, 'npm', name.slice(0, slash), `${name.slice(slash + 1)}@${version}`)
        : join(cacheDir, 'npm', `${name}@${version}`);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, 'package.json'), JSON.stringify({ name, version, ...pkg }));
    for (const [path, text] of Object.entries(files)) {
        const file = join(dir, path);
        await Deno.mkdir(join(file, '..'), { recursive: true });
        await Deno.writeTextFile(file, text);
    }
    return dir;
}

export function cachedNpmMetaPath(cacheDir: string, name: string, projectDir = dirname(cacheDir)): string {
    const config = loadNpmConfig(projectDir);
    const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : undefined;
    const registry = scope === undefined ? config.registry : config.scopeRegistries[scope] ?? config.registry;
    const registryHash = createHash('sha256').update(registry, 'utf8').digest('hex');
    return join(cacheDir, 'npm', '.meta', registryHash, name, 'meta.json');
}

/** Seed the registry-specific `meta.json` record and its timestamp sentinel. */
export async function writeCachedNpmMeta(
    cacheDir: string,
    name: string,
    versions: Record<string, Record<string, unknown>> = {},
    tags: Record<string, string> = {},
    projectDir = dirname(cacheDir),
): Promise<void> {
    const path = cachedNpmMetaPath(cacheDir, name, projectDir);
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, JSON.stringify({
        versions,
        'dist-tags': tags,
    }));
    await Deno.writeTextFile(`${path}.ts`, String(Date.now()));
}
