import { ok, strictEqual } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'cts unified modules share the initialized result through a static-require cycle', timeout: 15000 }, async () => {
    await withTempDir('polyfill-cycle', async (root) => {
        const polyfill = join(root, 'polyfill.mjs');
        writeFileSync(polyfill, `
            import { parent, bridgeRuns } from './bridge.cjs';
            exports.runs = (exports.runs ?? 0) + 1;
            export const loaded = true;
            export const sameResult = parent === module.exports;
            if (!sameResult || parent.runs !== 1 || bridgeRuns !== 1) {
                throw new Error('static-require cycle did not share one initialized result');
            }
            setTimeout(() => {
                const completed = require('./polyfill.mjs');
                if (completed.loaded !== true || completed.sameResult !== true || completed.runs !== 1 ||
                    completed === parent || parent !== module.exports || require('./polyfill.mjs') !== completed) {
                    throw new Error('completed static-require cycle lost its namespace or initial result');
                }
                console.log('STATIC_REQUIRE_CYCLE_OK');
            }, 0);
        `);
        writeFileSync(join(root, 'bridge.cjs'), `
            exports.runs = (exports.runs ?? 0) + 1;
            export const bridgeRuns = exports.runs;
            export const parent = require('./polyfill.mjs');
        `);

        const controller = new AbortController();
        const deadline = setTimeout(() => controller.abort(), 5000);
        try {
            const output = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
                args: ['run', `--cache-dir=${join(root, 'cache')}`, '--no-lock', '--disable-cache', polyfill],
                cwd: root,
                stdout: 'piped',
                stderr: 'piped',
                signal: controller.signal,
                env: { CTS_SILENT: 'true' },
            }).output();
            const stdout = decodeUtf8(output.stdout);
            const stderr = decodeUtf8(output.stderr);
            strictEqual(output.code, 0, stdout + stderr);
            ok(stdout.includes('STATIC_REQUIRE_CYCLE_OK'), stdout + stderr);
        } finally {
            clearTimeout(deadline);
        }
    });
});
