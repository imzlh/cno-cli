import { deepStrictEqual } from 'node:assert';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

Deno.test('fs: recursive readdir preserves platform paths and literal POSIX backslashes', async () => {
    for (const suffix of process.platform === 'win32' ? [''] : ['', '\\']) {
        const temp = mkdtempSync(join(tmpdir(), 'cno-readdir-path-'));
        const root = join(temp, `root${suffix}`);
        const nested = `nested${suffix}`;
        try {
            mkdirSync(join(root, nested), { recursive: true });
            writeFileSync(join(root, nested, 'child'), 'contents');
            const expected = [nested, join(nested, 'child')].sort();
            deepStrictEqual(readdirSync(root, { recursive: true }).sort(), expected);
            deepStrictEqual((await readdir(root, { recursive: true })).sort(), expected);
        } finally {
            rmSync(temp, { recursive: true, force: true });
        }
    }
});
