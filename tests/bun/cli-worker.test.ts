import { strictEqual } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { assertBunWorkerProbe, bunWorkerProbeSource, jsonLine, outputOf, prepareLocalSetupSource, runCno } from '../_helpers/bun-cli.ts';

Deno.test({ name: 'bun cli: worker contexts install an independent Bun object and module view', timeout: 110000 }, async () => {
    await withTempDir('bun-worker', async (root) => {
        // This test deliberately exercises node:worker_threads as well as the
        // runtime builtin. Seed setup from the checkout so the child remains
        // offline and does not depend on the parent test cache.
        prepareLocalSetupSource(root);
        const worker = join(root, 'worker.ts');
        const entry = join(root, 'entry.ts');
        await Deno.writeTextFile(worker, `
            import Bun, { argv, env, main, sleep, fetch as bunFetch, isMainThread } from 'bun';
            import { parentPort } from 'node:worker_threads';
            const marker = '__cno_bun_worker_marker';
            ${bunWorkerProbeSource}
            parentPort!.postMessage(readBunWorkerProbe());
        `);
        await Deno.writeTextFile(entry, `
            import Bun, { fetch as bunFetch, isMainThread } from 'bun';
            import { Worker } from 'node:worker_threads';

            const child = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
            const message = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    void child.terminate();
                    reject(new Error('Bun worker timed out'));
                }, 8000);
                child.once('message', (value) => { clearTimeout(timer); resolve(value); });
                child.once('error', (error) => { clearTimeout(timer); reject(error); });
                child.once('exit', (code) => {
                    if (code !== 0) { clearTimeout(timer); reject(new Error('Bun worker exited: ' + code)); }
                });
            });
            await child.terminate();
            console.log('BUN_WORKER:' + JSON.stringify({
                main: Bun === globalThis.Bun,
                threadAndFetch: isMainThread && isMainThread === Bun.isMainThread
                    && bunFetch === Bun.fetch && bunFetch !== globalThis.fetch,
                mainMarker: Reflect.get(Bun, '__cno_bun_worker_marker') === undefined,
                worker: message,
            }));
        `);

        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`], root, cacheDir);
        strictEqual(setup.code, 0, outputOf(setup));
        const result = await runCno([
            'run',
            '--no-lock',
            '--no-oxc',
            `--cache-dir=${cacheDir}`,
            entry,
        ], root, cacheDir);
        strictEqual(result.code, 0, outputOf(result));
        assertBunWorkerProbe(jsonLine(result, 'BUN_WORKER:'));
    });
});
