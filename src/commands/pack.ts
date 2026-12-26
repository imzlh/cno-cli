import type { PackManifest } from '../../cts/src/pack/format';
import type { ConfigOptions } from '../../cts/src/types';
import { summarizePackSizes } from '../loader/pack-size';
import { writePack } from '../loader/pack-writer';
import { basename, cwd, extname, fileUrlToPath, isAbsolute, joinPaths, resolvePath, schemeId } from '../../cts/src/utils/path';
import { fmtBytes } from '../../cts/src/utils/misc';
import { C } from '../help';
import { createLoaderApplication } from '../loader/application';
import { canonicalEntryAndDir, resolveBunEntry, sourceExtension } from '../utils';
import { CliExit } from '../command-error';
import { flagsToConfig, projectConfig } from '../config';
import { findProjectConfigDir } from './cache-utils';
import { effectiveRuntimeFlags, PRELOAD_PARENT, type KernelContext } from '../kernel';

const console = import.meta.use('console');
const fs = import.meta.use('fs');

/** Languages the transformer understands for an explicit `--ext`. */
const PACK_LANGS = new Set(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']);

function isExistingDirectory(path: string): boolean {
    try {
        return fs.stat(path).isDirectory;
    } catch {
        return false;
    }
}

function defaultOutPath(entry: string, dir: string): string {
    const scheme = schemeId(entry);
    let candidate = entry;
    if (scheme === 'data' || scheme === 'blob' || scheme === 'node') {
        candidate = `${scheme}-module`;
    } else if (scheme) {
        candidate = entry.slice(scheme.length + 1);
    }
    const suffix = candidate.search(/[?#]/);
    if (suffix !== -1) candidate = candidate.slice(0, suffix);
    const base = basename(candidate);
    const rawStem = basename(base, extname(base)) || 'app';
    let stem = rawStem.replace(/[\x00-\x1F<>:"\/\\|?*]/g, '-');
    stem = stem.replace(/[. ]+$/, '') || 'app';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = `_${stem}`;
    return `${dir}/${stem}.jspack`;
}

export async function runPack(
    files: string[],
    commandFlags: Record<string, string | boolean>,
    kernel?: KernelContext,
    config?: Partial<ConfigOptions>,
): Promise<void> {
    const flags = kernel ? effectiveRuntimeFlags(kernel, commandFlags) : commandFlags;
    if (flags['help'] === true || flags['h'] === true) {
        showPackHelp();
        return;
    }
    if (files.length !== 1) {
        console.error(`Usage: ${C.cyan('cno pack')} ${C.cyan('<entry>')} [-o out.jspack]`);
        if (files.length > 1) console.error('Pack accepts exactly one entry file.');
        throw new CliExit(1);
    }
    const file = files[0]!;
    if (flags['out'] === true || flags['out'] === '') {
        console.error(`${C.warn('⚠')} Pack failed: -o/--out requires a file path`);
        throw new CliExit(1);
    }

    const outputDir = cwd();
    const { entry, dir: entryDir } = canonicalEntryAndDir(config?.bun ? resolveBunEntry(file) : file);
    const projectDir = findProjectConfigDir(entryDir, config?.bun, typeof flags['tsconfig-override'] === 'string') ?? entryDir;
    const fileCfg = projectConfig(projectDir, flags, config);
    // Precache may populate the shared cache, but lock persistence and
    // lifecycle scripts belong to `cno cache` alone.
    const cfg: Partial<ConfigOptions> = {
        ...fileCfg,
        ...kernel?.config,
        ...flagsToConfig(flags),
        persistLock: false,
        ignoreScripts: true,
    };
    const npmMode = flags['npm-mode'];
    if (npmMode === 'normal' || npmMode === 'soft' || npmMode === 'hard') {
        cfg.nodeModulesMode = npmMode;
    }

    const outPath = typeof flags['out'] === 'string' ? flags['out'] : defaultOutPath(entry, outputDir);
    const localEntry = schemeId(entry) === 'file' ? fileUrlToPath(entry) : entry;
    const remoteEntry = !isAbsolute(localEntry) && /^[a-z][a-z0-9+.-]*:/i.test(localEntry);
    let overwritesEntry = !remoteEntry && resolvePath(outPath) === resolvePath(localEntry);
    if (!remoteEntry && !overwritesEntry) {
        try {
            overwritesEntry = fs.realpath(outPath) === fs.realpath(localEntry);
        } catch { /* A new output has no real path yet. */ }
    }
    if (overwritesEntry) {
        console.error(`${C.warn('⚠')} Pack failed: output path must not overwrite the entry source`);
        throw new CliExit(1);
    }
    if (extname(outPath).toLowerCase() !== '.jspack') {
        console.error(`${C.warn('⚠')} Pack failed: output path must end with .jspack`);
        throw new CliExit(1);
    }
    // Reject directories before entering writePack's file-replacement path.
    if (isExistingDirectory(outPath)) {
        console.error(`${C.warn('⚠')} Pack failed: output path is a directory`);
        throw new CliExit(1);
    }

    const explicitExt = sourceExtension(flags.ext);
    // An unknown language silently degrades to "no transform" and the ABI
    // recompile would then mis-parse the entry.
    if (explicitExt !== undefined && !PACK_LANGS.has(explicitExt.toLowerCase())) {
        console.error(`${C.warn('⚠')} Pack failed: --ext must be one of ${[...PACK_LANGS].join(', ')}`);
        throw new CliExit(1);
    }
    const defaultLang = config?.bun ? 'tsx' : 'ts';
    const entryLang = explicitExt ?? (extname(localEntry) === '' ? defaultLang : undefined);
    const preloads = config?.bun && kernel
        ? { parent: joinPaths(outputDir, PRELOAD_PARENT), specifiers: kernel.preloads }
        : undefined;
    const app = createLoaderApplication(cfg, projectDir, { execution: false });
    try {
        const manifest = await writePack(app, entry, projectDir, outPath, { entryLang, preloads });
        if (flags['silent'] !== true) {
            const size = fs.stat(outPath).size;
            console.log(`${C.green('✔')} Packed ${Object.keys(manifest.modules).length} modules (${fmtBytes(size)})`);
            console.log(`  ${C.dim('Out:')} ${resolvePath(outPath)}`);
            printSizeBreakdown(manifest);
        }
    } catch (e) {
        console.error(`${C.warn('⚠')} Pack failed: ${e instanceof Error ? e.message : String(e)}`);
        throw new CliExit(1);
    } finally {
        app.cleanup();
    }
}

/** Print packed size share from unique blob ranges (workspace / npm / jsr / …). */
function printSizeBreakdown(manifest: PackManifest): void {
    const { total, rows } = summarizePackSizes(manifest);
    if (total <= 0 || rows.length === 0) return;

    const labelW = Math.min(40, Math.max(...rows.map(r => r.name.length), 9));
    console.log(`  ${C.dim('Size:')}`);
    for (const { name, bytes } of rows) {
        const pct = ((bytes / total) * 100).toFixed(1);
        const label = name.length > labelW ? `${name.slice(0, labelW - 1)}…` : name.padEnd(labelW);
        console.log(`    ${label}  ${fmtBytes(bytes).padStart(8)}  ${pct.padStart(5)}%`);
    }
}

function showPackHelp(): void {
    console.log(`
${C.bold('USAGE')}
  ${C.cyan('cno pack')} ${C.cyan('<entry>')} [${C.cyan('-o')} ${C.dim('<file.jspack>')}]
  ${C.cyan('cno pack --bun')} [Bun options] ${C.cyan('<entry>')} [${C.cyan('-o')} ${C.dim('<file.jspack>')}]

${C.bold('OPTIONS')}
  ${C.cyan('-o')}, ${C.cyan('--out')} ${C.dim('<path>')}          Output path (default: <entry>.jspack in the current directory)
  ${C.cyan('--cached-only')}             Refuse dependency downloads
  ${C.cyan('--cache-dir')} ${C.dim('<path>')}        Override the CTS dependency cache
  ${C.cyan('--ext')} ${C.dim('<ts|js|tsx|jsx>')}     Language for an extensionless entry (default: ts; Bun: tsx)
  ${C.cyan('--no-oxc')}                  Disable OXC acceleration
  ${C.cyan('--silent')}, ${C.cyan('-q')}              Suppress progress and success output

${C.bold('BUN MODE')}
  ${C.cyan('--bun')}                     Use bunfig.toml and capture Bun transforms and preloads
  ${C.cyan('--config')}, ${C.cyan('-c')} ${C.dim('<file.toml>')}  Use a specific bunfig file instead of automatic discovery
  ${C.cyan('--no-config')}               Skip bunfig loading
  ${C.cyan('--preload')}, ${C.cyan('-r')} ${C.dim('<module>')}    Append a preload after configured preloads (repeatable)

Place ${C.cyan('--bun')} before Bun options. Start the pack with ${C.cyan('cno run <file.jspack>')}.
Launch-time ${C.cyan('--preload')} modules run before captured preloads and the entry.
Run ${C.cyan('cno setup')} on the destination host for Bun builtins.

Only statically discoverable module edges are included. A computed import that
is absent from the manifest fails at runtime instead of reading the source tree.
    `.trim());
}
