import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { isAbsolute } from 'node:path';
import { WORKER_RUNTIME_CONFIG_KEYS } from '../../src/config.ts';
import { nextWorkerMessage, withEvalWorker } from '../_helpers/node-worker.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const evbus = import.meta.use('evbus');

Deno.test({ name: 'worker_threads: workers inherit CLI configuration separately from workerData', timeout: 30000 }, () => withEvalWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const raw = import.meta.use('worker').workerData;
    parentPort.postMessage({ config: raw.__cts_runtime_config, workerData });
`, async worker => {
    const { config, workerData } = await withTimeout(nextWorkerMessage<{
        config: Record<string, unknown>;
        workerData: unknown;
    }>(worker), 20000, 'worker bootstrap');
    deepStrictEqual(workerData, { mine: 'payload' });
    const parent = evbus.get<Record<string, unknown>>('cno.runtime', 'workerRuntimeConfig')!;
    for (const key of ['cacheDir', 'npmConfigDir']) {
        const path = config[key];
        ok(typeof path === 'string' && isAbsolute(path), key);
        strictEqual(path, parent[key], key);
    }
    strictEqual(typeof config.enableOxc, 'boolean');
    strictEqual(config.enableOxc, parent.enableOxc);
    for (const key of ['memoryLimit', 'maxStackSize']) {
        const limit = config[key];
        ok(typeof limit === 'number' && limit >= 0, key);
        strictEqual(limit, parent[key], key);
    }
    const known = new Set<string>(WORKER_RUNTIME_CONFIG_KEYS);
    deepStrictEqual(Object.keys(config).filter(key => !known.has(key)), []);
}, { workerData: { mine: 'payload' } }));
