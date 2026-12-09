import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

export interface CnoFixtureResult {
    status: number | null;
    stdout: string;
    stderr: string;
    marker: string | null;
}

export function runCnoFixture(prefix: string, name: string, source: string): CnoFixtureResult {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const file = join(dir, `${name}.mjs`);
    const marker = join(dir, 'marker.txt');
    try {
        writeFileSync(file, source, 'utf8');
        const result = spawnSync(process.execPath, ['run', file, marker], {
            encoding: 'utf8',
            timeout: 60_000,
        });
        return {
            status: result.status,
            stdout: String(result.stdout ?? ''),
            stderr: String(result.stderr ?? ''),
            marker: existsSync(marker) ? readFileSync(marker, 'utf8') : null,
        };
    } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
}
