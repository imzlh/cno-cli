import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { Worker } from 'node:worker_threads';
import { WORKER_RUNTIME_CONFIG_KEYS } from '../../src/config.ts';

const evbus = import.meta.use('evbus');

/**
 * Reads the raw worker bootstrap record from inside a worker. This is the record
 * as it crossed the thread boundary, before worker_threads/mod.ts filters
 * INTERNAL_KEYS out of the user-visible workerData.
 */
function readWireRecord(): Promise<Record<string, unknown>> {
    const worker = new Worker(
        `const wt = require('node:worker_threads');
         const raw = import.meta.use('worker').workerData;
         wt.parentPort.postMessage({
             keys: Object.keys(raw),
             cfg: raw.__cts_runtime_config ?? null,
         });`,
        { eval: true },
    );
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            worker.terminate();
            reject(new Error('worker did not report its bootstrap record in time'));
        }, 20000);
        worker.on('message', (msg: Record<string, unknown>) => {
            clearTimeout(timer);
            worker.terminate();
            resolve(msg);
        });
        worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
}

Deno.test({
    name: 'worker_threads: raw bootstrap record preserves populated runtime config and allowed keys',
    timeout: 30000,
}, async () => {
    const { keys, cfg } = await readWireRecord();
    ok(Array.isArray(keys));
    ok(
        keys.includes('__cts_runtime_config'),
        `node worker bootstrap record must carry __cts_runtime_config, got: ${keys.join(',')}`,
    );
    // The key being enumerable is not enough: an object literal that assigns
    // `undefined` still lists the key, so assert a real value came across too.
    ok(cfg !== null && cfg !== undefined, '__cts_runtime_config must carry a value, not undefined');
    ok(typeof cfg === 'object', 'inherited runtime config must be an object');
    ok(Object.keys(cfg).length > 0, 'inherited runtime config must not be empty');
    ok('cacheDir' in cfg);
    const cacheDir = cfg.cacheDir;
    ok(typeof cacheDir === 'string', 'cacheDir must be inherited as a string');
    ok(cacheDir.length > 0, 'cacheDir must not be empty');
    // Node builtins resolve from `${cacheDir}/node`, so a relative value here
    // would make the worker resolve polyfills against its own cwd.
    ok(
        /^([a-zA-Z]:[\\/]|\/)/.test(cacheDir),
        `cacheDir must be absolute so polyfill resolution is cwd-independent, got ${cacheDir}`,
    );
    ok(typeof cfg.npmConfigDir === 'string' && /^([a-zA-Z]:[\\/]|\/)/.test(cfg.npmConfigDir));
    const parentConfig = evbus.get('cno.runtime', 'workerRuntimeConfig') as Record<string, unknown>;
    strictEqual(cfg.npmConfigDir, parentConfig.npmConfigDir, 'workers must inherit the application npm configuration directory');
    // Without this the worker silently disagrees with the parent about whether
    // TS goes through oxc or the interpreted Sucrase fallback. Sucrase compiles
    // `namespace N { export const x = 1 }` to `";"`, so the use site throws
    // ReferenceError — a miscompile, not just a slowdown.
    ok('enableOxc' in cfg);
    strictEqual(typeof cfg.enableOxc, 'boolean', 'enableOxc must be inherited as a boolean');
    // A worker gets its own JSRuntime with mem_limit = 0 (unlimited) until the
    // inherited value is applied, which is how a 16MB cap allowed 500MB.
    ok('memoryLimit' in cfg && typeof cfg.memoryLimit === 'number', 'memoryLimit must be inherited as a number');
    ok('maxStackSize' in cfg && typeof cfg.maxStackSize === 'number', 'maxStackSize must be inherited as a number');
    ok(cfg.memoryLimit >= 0, 'memoryLimit must be non-negative');
    ok(cfg.maxStackSize >= 0, 'maxStackSize must be non-negative');
    // A key may legitimately be absent when the parent never set it (the wire
    // record is JSON-shaped, so undefined values drop out). What must not happen
    // is an unexpected key appearing, which would mean the publisher and this
    // list have drifted apart.
    const known = new Set<string>(WORKER_RUNTIME_CONFIG_KEYS);
    const unexpected = Object.keys(cfg).filter((k) => !known.has(k));
    deepStrictEqual(unexpected, [], `unexpected keys on the wire: ${unexpected.join(',')}`);
});

Deno.test({
    name: 'worker_threads: internal bootstrap keys are hidden from user workerData',
    timeout: 30000,
}, async () => {
    // The inherited config must not leak into the user's workerData object —
    // it is transport, not user payload.
    const worker = new Worker(
        `const wt = require('node:worker_threads');
         wt.parentPort.postMessage({
             keys: Object.keys(wt.workerData ?? {}),
             userValue: (wt.workerData ?? {}).mine ?? null,
         });`,
        { eval: true, workerData: { mine: 'payload' } },
    );
    const msg = await new Promise<{ keys: string[]; userValue: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('timeout')); }, 20000);
        worker.on('message', (m: { keys: string[]; userValue: unknown }) => {
            clearTimeout(timer); worker.terminate(); resolve(m);
        });
        worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    strictEqual(msg.userValue, 'payload', 'user workerData must survive intact');
    ok(
        !msg.keys.includes('__cts_runtime_config'),
        `__cts_runtime_config must not be visible in workerData, got: ${msg.keys.join(',')}`,
    );
    ok(
        !msg.keys.some((k) => k.startsWith('__cts_') || k.startsWith('__node_')),
        `no internal bootstrap key may leak into workerData, got: ${msg.keys.join(',')}`,
    );
});
