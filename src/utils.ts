import { dirname, cwd, fileUrlToPath, hasSchemeId, resolvePath, schemeId, toFileUrl } from '../cts/src/utils';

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
