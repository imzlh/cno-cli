import { deepStrictEqual, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';

Deno.test({ name: 'bun cli: a relocated offline jspack retains unknown-entry source and imported asset semantics', timeout: 110000 }, async () => {
    await withTempDir('bun-pack-relocated', async (root) => {
        const project = join(root, 'project');
        const relocated = join(root, 'relocated');
        const projectCache = join(root, 'pack-cache');
        const offlineCache = join(root, 'offline-cache');
        prepareCache(projectCache);
        prepareCache(offlineCache);
        Deno.mkdirSync(project, { recursive: true });
        Deno.mkdirSync(relocated, { recursive: true });
        await Deno.writeTextFile(join(project, 'bunfig.toml'), 'jsx = "react"\njsxFactory = "create"\n');
        await Deno.writeTextFile(join(project, 'payload.ts'), `export const marker = 'PACK_BUN_OK';\n`);
        const assetSource = 'throw new Error("packed asset executed");';
        await Deno.writeTextFile(join(project, 'payload.weird'), assetSource);
        await Deno.writeTextFile(join(project, 'entry.weird'), `
            import Bun, { sleep } from 'bun';
            import { marker } from './payload.ts';
            import asset from './payload.weird';
            const create = (tag: string, props: unknown) => [tag, props];
            const view = <output marker={marker as string} />;
            await sleep(2);
            console.log('BUN_PACK:' + JSON.stringify({
                marker, view, identity: Bun === globalThis.Bun,
                asset: asset instanceof Uint8Array && new TextDecoder().decode(asset) === ${JSON.stringify(assetSource)},
            }));
        `);
        const pack = join(project, 'app.jspack');
        const packed = await runCno([
            'pack',
            '--bun',
            '--silent',
            '--cached-only',
            '--no-http',
            '--no-jsr',
            '--no-node',
            '--no-lock',
            '--no-oxc',
            `--cache-dir=${projectCache}`,
            `--out=${pack}`,
            join(project, 'entry.weird'),
        ], project, projectCache);
        strictEqual(packed.code, 0, outputOf(packed));
        strictEqual(Deno.statSync(pack).isFile, true);

        const relocatedPack = join(relocated, 'app.jspack');
        Deno.copyFileSync(pack, relocatedPack);
        Deno.removeSync(project, { recursive: true });

        for (const disableCache of [false, true]) {
            const cacheDir = disableCache ? join(root, 'offline-cache-second-run') : offlineCache;
            if (disableCache) prepareCache(cacheDir);
            const run = await runCno([
                'run',
                '--cached-only',
                ...(disableCache ? ['--disable-cache'] : []),
                '--no-http',
                '--no-jsr',
                '--no-node',
                '--no-lock',
                '--no-oxc',
                relocatedPack,
            ], relocated, cacheDir);
            strictEqual(run.code, 0, outputOf(run));
            const probe = jsonLine(run, 'BUN_PACK:');
            strictEqual(probe.marker, 'PACK_BUN_OK');
            strictEqual(probe.identity, true);
            strictEqual(probe.asset, true);
            deepStrictEqual(probe.view, ['output', { marker: 'PACK_BUN_OK' }]);
        }
    });
});

Deno.test({ name: 'bun cli: packed unknown-extension asset entries retain their configured loaders offline', timeout: 90000 }, async () => {
    await withTempDir('bun-pack-asset-entry', async (root) => {
        const project = join(root, 'project');
        const projectCache = join(root, 'pack-cache');
        const offlineCache = join(root, 'offline-cache');
        prepareCache(projectCache);
        prepareCache(offlineCache);
        Deno.mkdirSync(project);
        const entry = join(project, 'entry.weird');
        await Deno.writeTextFile(entry, 'import "./missing.ts"; throw new Error("asset entry executed");');
        const options = ['--silent', '--cached-only', '--no-http', '--no-jsr', '--no-node', '--no-lock', '--no-oxc'];
        for (const loader of ['text', 'file']) {
            const pack = join(root, loader + '.jspack');
            const packed = await runCno([
                'pack', '--bun', ...options, '--loader=.weird:' + loader, '--out=' + pack, entry,
            ], project, projectCache);
            strictEqual(packed.code, 0, outputOf(packed));
        }
        Deno.removeSync(project, { recursive: true });
        for (const loader of ['text', 'file']) {
            const run = await runCno(['run', ...options, join(root, loader + '.jspack')], root, offlineCache);
            strictEqual(run.code, 0, outputOf(run));
            strictEqual(run.stdout.trim(), '', outputOf(run));
        }
    });
});
