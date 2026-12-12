import { loadConfigFile } from '../../cts/src/config';
import { cwd, dirname, fileUrlToPath } from '../../cts/src/utils/path';
import { PrecacheProgress } from '../../cts/src/utils/progress';
import { C } from '../help';
import { createLoaderApplication } from '../loader/application';
import { CacheWorkflow } from '../loader/cache-workflow';
import { canonicalEntryAndDir, hasUrlScheme } from '../utils';
import { CliExit } from '../command-error';
import { buildCacheConfig, collectSpecifiers, findProjectConfigDir } from './cache-utils';
import { ensureNodePolyfills } from './setup';
import { effectiveRuntimeFlags, type KernelContext } from '../kernel';

const console = import.meta.use('console');

function localEntryDirectory(entry: string): string | null {
    if (!hasUrlScheme(entry)) return dirname(entry);
    if (!/^file:/i.test(entry)) return null;
    try {
        return dirname(fileUrlToPath(entry));
    } catch {
        return null;
    }
}

/**
 * A resolver owns one config/import map. Refuse to silently apply the first
 * project's config when one invocation names entries from multiple projects.
 */
function cacheProjectDir(entries: readonly string[], invocationDir: string): string {
    if (entries.length === 0) return findProjectConfigDir(invocationDir) ?? invocationDir;
    const localDirs = entries
        .map(localEntryDirectory)
        .filter((dir): dir is string => dir !== null);
    if (localDirs.length === 0) return invocationDir;

    const contexts = [...new Set(localDirs)].map(dir => ({ dir, projectDir: findProjectConfigDir(dir) }));
    const projectDirs = new Set(contexts.map(context => context.projectDir));
    if (projectDirs.size > 1) {
        console.error(`${C.warn('⚠')} Cache entries belong to different project config roots:`);
        for (const dir of new Set(contexts.map(context => context.projectDir ?? context.dir))) {
            console.error(`  ${dir}`);
        }
        console.error('Run cno cache separately for each project.');
        throw new CliExit(1);
    }

    // With no manifest, the entry still owns its resolution context. In
    // particular, do not inherit an unrelated deno.json from the caller cwd.
    return projectDirs.values().next().value ?? localDirs[0]!;
}

export async function runCache(
    files: string[],
    commandFlags: Record<string, string | boolean>,
    kernel?: KernelContext,
): Promise<void> {
    const flags = kernel ? effectiveRuntimeFlags(kernel, commandFlags) : commandFlags;
    const invocationDir = cwd();
    const parsedEntries = files.map(file => canonicalEntryAndDir(file).entry);
    const projectDir = cacheProjectDir(parsedEntries, invocationDir);
    const fileCfg = loadConfigFile(projectDir);
    const cfg = buildCacheConfig(fileCfg, flags, kernel?.config);
    const entries = parsedEntries.slice();
    // Local entries seed package deps (incl. dev tools) for import-map aliases.
    if (files.length === 0 || parsedEntries.some(entry => !hasUrlScheme(entry) || /^file:/i.test(entry))) {
        entries.push(...collectSpecifiers(projectDir, { denoImports: files.length === 0 }));
    }
    if (entries.length === 0) {
        console.error(`${C.warn('⚠')} No imports in deno.json or dependencies in package.json`);
        throw new CliExit(1);
    }
    const app = createLoaderApplication(cfg, projectDir, { execution: false });
    const progress = app.config.silent ? null : new PrecacheProgress(6, 'Precaching', true);

    try {
        await ensureNodePolyfills(app.config.cacheDir, progress);
        for (const entry of parsedEntries) {
            try {
                app.resolver.resolve(entry, `${projectDir}/<cache-cmd>`);
            } catch (e) {
                progress?.clearForOutput();
                console.error(`${C.warn('⚠')} Cannot resolve entry: ${entry}`);
                console.error(`  ${(e instanceof Error ? e.message : String(e))}`);
                throw new CliExit(1);
            }
        }
        await new CacheWorkflow(app).scan(entries, projectDir, { progress, reportSummary: false });
        progress?.pause();
        console.log(`${C.green('✔')} ${app.resolver.lockSize} modules cached`);
        console.log(`  ${C.dim('Lock:')} ${app.resolver.lockPath}`);
    } finally {
        progress?.stop();
        app.cleanup();
    }
}
