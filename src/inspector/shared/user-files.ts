/** Distinguishes user source from runtime internals so the debugger never pauses inside them. */

import { fileUrlToPath, toPosixPath } from '../../../cts/src/utils/path'

const INTERNAL_PREFIXES = ['<core>', '<devtools>', '<inspector>', '<compiled>', '<eval>', 'node:'];

export function normalizeScriptPath(path: string): string {
	if (path.startsWith('file:')) {
		try { path = fileUrlToPath(path) } catch { /* preserve unknown script ids */ }
	}
	const normalized = toPosixPath(path)
	const drive = normalized[0]
	if (drive !== undefined && /^[A-Za-z]:/.test(normalized)) return drive.toUpperCase() + normalized.slice(1)
	return normalized
}

export function isUserFile(file: string): boolean {
	if (!file) return false;
	for (const p of INTERNAL_PREFIXES) {
		if (file.startsWith(p)) return false;
	}
	return true;
}
