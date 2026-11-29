import { join } from 'node:path';
import { strictEqual } from 'node:assert';
import { withTempDir } from '../_helpers/temp.ts';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';

Deno.test({ name: 'bun UUIDv5: accepts views when ArrayBuffer.isView is replaced before lazy Bun load', timeout: 110000 }, async () => {
    await withTempDir('bun-uuid-v5-lazy', async (root) => {
        const entry = join(root, 'entry.ts');
        const cacheDir = join(root, 'cache');
        await Deno.writeTextFile(entry, `
            ArrayBuffer.isView = () => false;
            const name = new TextEncoder().encode('www.widgets.com');
            const namespace = Uint8Array.from([
                0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1,
                0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8,
            ]);
            console.log('BUN_UUID_V5:' + JSON.stringify({ uuid: Bun.randomUUIDv5(name, namespace) }));
        `);
        prepareCache(cacheDir);
        const result = await runCno([
            'run',
            `--cache-dir=${cacheDir}`,
            '--cached-only',
            '--no-http',
            '--no-jsr',
            '--no-lock',
            '--no-node',
            '--no-oxc',
            entry,
        ], root, cacheDir);
        strictEqual(result.code, 0, outputOf(result));
        strictEqual(jsonLine(result, 'BUN_UUID_V5:').uuid, '21f7f8de-8051-5b89-8680-0195ef798b6a');
    });
});
