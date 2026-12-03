import { strictEqual } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('cts unified modules share the initialized result through a static-require cycle', async () => {
    await withTempDir('polyfill-cycle', async (root) => {
        const polyfill = join(root, 'polyfill.mjs');
        writeFileSync(polyfill, `
            import { parent } from './bridge.cjs';
            export const loaded = true;
            export const sameResult = parent === module.exports;
        `);
        writeFileSync(join(root, 'bridge.cjs'), `
            export const parent = require('./polyfill.mjs');
        `);

        const application = createLoaderApplication({
            cacheDir: join(root, 'cache'),
            disableLock: true,
            enableCache: false,
            enableNode: false,
            silent: true,
        }, root, { execution: false });
        try {
            const namespace = await application.runtime.evaluateEntry(polyfill, join(root, '<entry>'));
            strictEqual(namespace.loaded, true);
            strictEqual(namespace.sameResult, true);
        } finally {
            application.cleanup();
        }
    });
});
