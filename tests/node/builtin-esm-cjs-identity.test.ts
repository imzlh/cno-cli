import { ok, strictEqual } from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Node builtins share one mutable default object between require() and ESM.

const BUILTINS = [
    'assert',
    'events',
    'fs',
    'module',
    'os',
    'path',
    'util',
    'buffer',
    'stream',
    'querystring',
    'string_decoder',
    'punycode',
    'perf_hooks',
    'v8',
    'vm',
    'readline',
    'repl',
    'tty',
    'dgram',
    'diagnostics_channel',
    'inspector',
    'trace_events',
] as const;

Deno.test('builtins: require() and ESM share the default object', async () => {
    for (const name of BUILTINS) {
        const cjs = require(name) as object;
        const ns = await import(`node:${name}`) as { default: object };
        strictEqual(cjs, ns.default,
            `require('${name}') must be the ESM default object`);
        strictEqual(Object.hasOwn(cjs, 'default'), false,
            `require('${name}') must not expose a synthetic default property`);
        strictEqual(require(name), cjs,
            `require('${name}') must return the same object`);
        strictEqual(require(`node:${name}`), cjs,
            `require('node:${name}') must share the cache with bare form`);
    }
});

Deno.test('builtins: require() returns an extensible ordinary object', () => {
    for (const name of BUILTINS) {
        const cjs = require(name) as object;
        ok(Object.isExtensible(cjs),
            `require('${name}') must be extensible`);
        ok(Object.prototype.toString.call(cjs) !== '[object Module]',
            `require('${name}') must not be a module namespace exotic object`);
    }
});

Deno.test('builtins: require() mutations are visible through the ESM default', async () => {
    for (const name of BUILTINS) {
        const cjs = require(name) as Record<string, unknown>;
        const ns = await import(`node:${name}`) as { default: Record<string, unknown> };
        const probe = `__cnoRequireCopyProbe_${name}`;
        cjs[probe] = 1;
        strictEqual(cjs[probe], 1,
            `require('${name}') must accept property assignment`);
        strictEqual(ns.default[probe], 1,
            `require('${name}') mutation must be visible through the ESM default`);
        delete cjs[probe];
    }
});
