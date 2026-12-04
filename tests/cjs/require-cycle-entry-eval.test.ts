import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'cli: entry self-require observes the initial result without re-entry', timeout: 15000 }, async () => {
    await withTempDir('entry-self-require', async root => {
        const entry = join(root, 'entry.ts');
        await Deno.writeTextFile(entry, `
            const initial = module.exports;
            exports.runs = (exports.runs ?? 0) + 1;
            exports.before = 'ready';
            const partial = require('./entry.ts');
            if (partial !== initial || partial.runs !== 1 || partial.before !== 'ready') {
                throw new Error('entry self-require did not return its initialized result');
            }
            exports.after = 'done';
            export const value = 42;
            export const lexicalResult = () => module.exports;
            setTimeout(() => {
                const completed = require('./entry.ts');
                if (completed === initial || completed.value !== 42 || completed.runs !== 1 ||
                    completed.after !== 'done' || completed.lexicalResult() !== initial ||
                    lexicalResult() !== initial || require('./entry.ts') !== completed) {
                    throw new Error('completed entry did not retain its namespace and lexical result');
                }
                console.log('ENTRY_SELF_REQUIRE_OK');
            }, 0);
        `);

        const controller = new AbortController();
        const deadline = setTimeout(() => controller.abort(), 5000);
        try {
            const output = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
                args: ['run', '--no-lock', '--disable-cache', entry],
                cwd: root,
                stdout: 'piped',
                stderr: 'piped',
                signal: controller.signal,
                env: { CTS_SILENT: 'true' },
            }).output();
            const stdout = decodeUtf8(output.stdout);
            const stderr = decodeUtf8(output.stderr);
            strictEqual(output.code, 0, stdout + stderr);
            ok(stdout.includes('ENTRY_SELF_REQUIRE_OK'), stdout + stderr);
        } finally {
            clearTimeout(deadline);
        }
    });
});
