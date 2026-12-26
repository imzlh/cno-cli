import type { PackEdge } from '../../cts/src/pack/format';
import type { RequestProfile } from '../../cts/src/resolve';
import { ModuleOperation } from '../../cts/src/types';

const BUN_PACK_ENTRY = 'pack:cno/bun-entry.js';
const BUN_PACK_CONDITIONS = BUN_PACK_ENTRY + '?conditions=';
export const BUN_PACK_MAIN = './entry';

export function bunPackConditions(entry: string): string[] | undefined {
    if (entry === BUN_PACK_ENTRY) return [];
    if (!entry.startsWith(BUN_PACK_CONDITIONS)) return undefined;
    return entry.slice(BUN_PACK_CONDITIONS.length).split(',').map(decodeURIComponent);
}

export function createBunPackEntry(
    preloads: readonly string[], main: string, profile: RequestProfile, conditions: readonly string[] = [],
) {
    const custom = [...new Set(conditions)].filter(condition => condition !== 'bun').sort();
    const entry = custom.length ? BUN_PACK_CONDITIONS + custom.map(encodeURIComponent).join(',') : BUN_PACK_ENTRY;
    let source = '';
    const edges = [...preloads, main].map((target, occurrence): PackEdge => {
        const specifier = occurrence === preloads.length ? BUN_PACK_MAIN : `./preload-${occurrence}`;
        source += 'await import(';
        const specifierStart = source.length;
        source += JSON.stringify(specifier);
        const specifierEnd = source.length;
        source += ');\n';
        return {
            ...profile, operation: ModuleOperation.DynamicImport,
            occurrence, specifier, specifierStart, specifierEnd, target,
        };
    });
    return { entry, source, edges };
}
