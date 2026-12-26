import { FileLookup, resolveLocalFilePath } from '../cts/src/resolve/pkg';
import { cwd, dirname, fileUrlToPath, hasSchemeId, isAbsolute, joinPaths, resolvePath, schemeId, toFileUrl } from '../cts/src/utils/path';

const fs = import.meta.use('fs');

/** URL schemes exclude Windows drive letters and absolute filesystem paths. */
export function hasUrlScheme(entry: string): boolean {
    return hasSchemeId(entry) && !entry.startsWith('/');
}

export function entryUrl(entry: string): string {
    return hasUrlScheme(entry) ? entry : toFileUrl(entry);
}

export function sourceExtension(value: string | boolean | undefined): string | undefined {
    if (typeof value !== 'string') return undefined;
    return (value.startsWith('.') ? value.slice(1) : value) || undefined;
}

/** Resolve a user-supplied target into an absolute entry path and its parent directory. */
export function entryAndDir(raw: string): { entry: string; dir: string } {
    const hasProto = hasUrlScheme(raw);
    const entry = hasProto ? raw : resolvePath(raw);
    return { entry, dir: schemeId(entry) === 'file' ? dirname(fileUrlToPath(entry)) : hasProto ? cwd() : dirname(entry) };
}

export function resolveBunEntry(raw: string): string {
    const scheme = schemeId(raw);
    if (scheme && scheme !== 'file') return raw;
    const path = scheme ? fileUrlToPath(raw) : isAbsolute(raw) ? raw : joinPaths(cwd(), raw);
    const resolved = resolveLocalFilePath(path, FileLookup.BunEntry);
    if (!scheme) return resolved;
    const suffix = raw.search(/[?#]/);
    return toFileUrl(resolved) + (suffix === -1 ? '' : raw.slice(suffix));
}

export function canonicalEntryAndDir(raw: string): { entry: string; dir: string } {
    const parsed = entryAndDir(raw);
    const fileUrl = schemeId(parsed.entry) === 'file';
    if (hasUrlScheme(parsed.entry) && !fileUrl) return parsed;
    try {
        const real = fs.realpath(fileUrl ? fileUrlToPath(parsed.entry) : parsed.entry);
        const suffix = fileUrl ? parsed.entry.search(/[?#]/) : -1;
        return {
            entry: fileUrl ? toFileUrl(real) + (suffix === -1 ? '' : parsed.entry.slice(suffix)) : real,
            dir: dirname(real),
        };
    } catch {
        return parsed;
    }
}
