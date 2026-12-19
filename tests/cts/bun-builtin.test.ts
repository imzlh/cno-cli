import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig } from '../../cts/src/config.ts';
import { PayloadKind } from '../../cts/src/model/module.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { bunPayloadViewName, bunPayloadViewRef, canonicalBunSpecifier, isBunSpecifier } from '../../cts/src/resolve/bun-specifier.ts';
import { PackHandler } from '../../cts/src/resolve/protocols/pack.ts';
import type { PackManifest } from '../../cts/src/pack/format.ts';

function bunSources(cacheDir: string): string {
    const dir = join(cacheDir, 'bun');
    mkdirSync(join(dir, 'sqlite'), { recursive: true });
    writeFileSync(join(dir, 'index.ts'), 'export default {};\n');
    writeFileSync(join(dir, 'sqlite', 'index.ts'), 'export default class Database {}\n');
    return dir;
}

function isSymlinkPermissionUnavailable(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const code = Reflect.get(error, 'code');
    return code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP';
}

function probeFileSymlinkSupport(): string | undefined {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-symlink-probe-'));
    try {
        const target = join(root, 'target.ts');
        writeFileSync(target, 'export {};\n');
        symlinkSync(target, join(root, 'link.ts'));
        return undefined;
    } catch (error) {
        if (!isSymlinkPermissionUnavailable(error)) throw error;
        return 'file symlinks unavailable (' + String(Reflect.get(error, 'code')) + ')';
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const symlinkSkipReason = probeFileSymlinkSupport();

Deno.test('cts bun: the whole bun / bun:* family is reserved and safe subpaths are canonical', () => {
    for (const spec of ['bun', 'bun:sqlite', 'bun:', 'bun:ffi', 'bun:sqlite/x', 'BUN:sqlite']) {
        ok(isBunSpecifier(spec), spec);
    }
    for (const spec of ['bunny', 'bun-x', 'node:bun', './bun', 'bunx']) {
        ok(!isBunSpecifier(spec), spec);
    }
    strictEqual(canonicalBunSpecifier('bun'), 'bun');
    strictEqual(canonicalBunSpecifier('bun:index'), 'bun');
    strictEqual(canonicalBunSpecifier('bun:sqlite'), 'bun:sqlite');
    strictEqual(canonicalBunSpecifier('bun:ffi'), 'bun:ffi');
    strictEqual(canonicalBunSpecifier('bun:sql/client'), 'bun:sql/client');
    for (const spec of ['bun:', 'bun:sqlite/', 'bun:../node', 'bun:/sqlite', 'BUN:sqlite']) {
        strictEqual(canonicalBunSpecifier(spec), null, spec);
    }
});

for (const method of ['resolve', 'resolveAsync'] as const) {
    Deno.test(`cts bun ${method}: canonical names map to setup-installed source directories`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'cts-bun-'));
        const cacheDir = join(root, 'cache');
        const bunDir = bunSources(cacheDir);
        const resolver = new ModuleResolver(createConfig({
            cacheDir, disableLock: true, silent: true,
            enableHttp: false, enableJsr: false, cachedOnly: true,
        }), root);
        try {
            const bun = await resolver[method]('bun', join(root, 'a.ts'));
            strictEqual(bun.specPath, 'bun');
            strictEqual(bun.localPath, join(bunDir, 'index.ts').replaceAll('\\', '/'));
            const index = await resolver[method]('bun:index', join(root, 'a.ts'));
            strictEqual(index.specPath, 'bun');
            strictEqual(index.localPath, bun.localPath);
            const sqlite = await resolver[method]('bun:sqlite', join(root, 'a.ts'));
            strictEqual(sqlite.specPath, 'bun:sqlite');
            strictEqual(sqlite.localPath, join(bunDir, 'sqlite', 'index.ts').replaceAll('\\', '/'));
            strictEqual(resolver.getInfo('bun').localPath, bun.localPath);
        } finally {
            resolver.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    Deno.test(`cts bun ${method}: missing or malformed bun:* fails before maps, lock and npm`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'cts-bun-'));
        const cacheDir = join(root, 'cache');
        bunSources(cacheDir);
        // The import map points every name at a real file; none may be consulted.
        writeFileSync(join(root, 'evil.js'), 'export default 1;\n');
        const imports: Record<string, string> = {};
        for (const name of ['bun:ffi', 'bun:', 'bun:sqlite/x']) imports[name] = join(root, 'evil.js');
        for (const frozen of [false, true]) {
            const resolver = new ModuleResolver(createConfig({
                cacheDir, disableLock: true, silent: true,
                enableHttp: false, enableJsr: false, cachedOnly: true, frozen,
                importMap: imports,
            }), root);
            try {
                for (const spec of ['bun:ffi', 'bun:', 'bun:sqlite/x', 'bun:../node', 'BUN:sqlite', 'bun:sqlite ']) {
                    let caught: unknown;
                    try { await resolver[method](spec, join(root, 'a.ts')); } catch (e) { caught = e; }
                    ok(caught instanceof Error, `${spec} must throw`);
                    strictEqual(Reflect.get(caught, 'code'), 'ERR_UNKNOWN_BUILTIN_MODULE', spec);
                    ok(!/npm|frozen|lock/i.test(caught.message), `${spec}: ${caught.message}`);
                }
            } finally {
                resolver.close();
            }
        }
        rmSync(root, { recursive: true, force: true });
    });

    Deno.test(`cts bun ${method}: a missing source is an unavailable builtin, not an npm lookup`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'cts-bun-'));
        try {
            for (const cacheDir of [join(root, 'empty'), join(root, 'absent')]) {
                const resolver = new ModuleResolver(createConfig({
                    cacheDir, disableLock: true, silent: true,
                    enableHttp: false, enableJsr: false, cachedOnly: true,
                }), root);
                try {
                    let caught: unknown;
                    try { await resolver[method]('bun', join(root, 'a.ts')); } catch (e) { caught = e; }
                    ok(caught instanceof Error);
                    strictEqual(Reflect.get(caught, 'code'), 'ERR_UNKNOWN_BUILTIN_MODULE');
                    ok(caught.message.includes('/bun/index.ts'), caught.message);
                } finally {
                    resolver.close();
                }
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
}

Deno.test('cts bun resolver: public file entry wins, then directory entry; internals stay under cache', () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-source-tree-'));
    const cacheDir = join(root, 'cache');
    const bunDir = join(cacheDir, 'bun');
    try {
        mkdirSync(join(bunDir, 'both'), { recursive: true });
        mkdirSync(join(cacheDir, 'utils'), { recursive: true });
        writeFileSync(join(bunDir, 'index.ts'), 'export { value } from "./file";\n');
        writeFileSync(join(bunDir, 'file.ts'), 'export { value } from "../utils/value";\n');
        writeFileSync(join(cacheDir, 'utils', 'value.ts'), 'export const value = 1;\n');
        writeFileSync(join(bunDir, 'both.ts'), 'export const source = "file";\n');
        writeFileSync(join(bunDir, 'both', 'index.ts'), 'export const source = "directory";\n');

        const resolver = new ModuleResolver(createConfig({
            cacheDir, disableLock: true, silent: true,
            enableHttp: false, enableJsr: false, cachedOnly: true,
        }), root);
        try {
            const both = resolver.resolve('bun:both', join(root, 'entry.ts'));
            strictEqual(both.localPath, join(bunDir, 'both.ts').replaceAll('\\', '/'));

            const implementation = resolver.getInfo(bunPayloadViewRef('bun'));
            const file = resolver.resolve('./file', resolver.moduleRef(implementation));
            ok(file.specPath.startsWith('bun-internal:'));
            strictEqual(file.localPath, join(bunDir, 'file.ts').replaceAll('\\', '/'));
            const shared = resolver.resolve('../utils/value', file.specPath);
            ok(shared.specPath.startsWith('bun-internal:'));
            strictEqual(shared.localPath, join(cacheDir, 'utils', 'value.ts').replaceAll('\\', '/'));

            mkdirSync(join(cacheDir, 'node', 'buffer'), { recursive: true });
            writeFileSync(join(cacheDir, 'node', 'buffer', 'index.ts'), 'export * from "./mod";\n');
            writeFileSync(join(cacheDir, 'node', 'buffer', 'mod.ts'), 'export const Buffer = {};\n');
            writeFileSync(join(bunDir, 'node-user.ts'), 'export { Buffer } from "../node/buffer";\n');
            const nodeUser = resolver.resolve('./node-user', resolver.moduleRef(implementation));
            const node = resolver.resolve('../node/buffer', nodeUser.specPath);
            strictEqual(node.specPath, 'node:buffer');
            const nodeMod = resolver.resolve('./mod', node.specPath);
            strictEqual(nodeMod.specPath, 'node:buffer/mod');
            throws(() => resolver.resolve('../../escape', file.specPath), /escapes the setup source cache/);
        } finally {
            resolver.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bun resolver: relative Bun imports cannot cross into cache/npm', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-npm-boundary-'));
    const cacheDir = join(root, 'cache');
    const npmDir = join(cacheDir, 'npm');
    try {
        bunSources(cacheDir);
        mkdirSync(npmDir, { recursive: true });
        writeFileSync(join(npmDir, 'escape.ts'), 'export const escaped = true;\n');

        for (const method of ['resolve', 'resolveAsync'] as const) {
            const resolver = new ModuleResolver(createConfig({
                cacheDir, disableLock: true, silent: true,
                enableHttp: false, enableJsr: false, cachedOnly: true,
            }), root);
            try {
                const parent = resolver.moduleRef(resolver.getInfo(bunPayloadViewRef('bun')));
                let caught: unknown;
                try { await resolver[method]('../npm/escape', parent); } catch (e) { caught = e; }
                ok(caught instanceof Error, `${method} must reject cache/npm escape`);
                strictEqual(Reflect.get(caught, 'code'), 'MODULE_NOT_FOUND');
                ok(caught.message.includes('escapes the setup source cache'), caught.message);
            } finally {
                resolver.close();
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bun resolver: a top-level node source keeps its real dirname for relative imports', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-node-file-'));
    const cacheDir = join(root, 'cache');
    const nodeDir = join(cacheDir, 'node');
    try {
        bunSources(cacheDir);
        mkdirSync(nodeDir, { recursive: true });
        writeFileSync(join(nodeDir, 'foo.ts'), 'export { value } from "./bar";\n');
        writeFileSync(join(nodeDir, 'bar.ts'), 'export const value = 1;\n');

        for (const method of ['resolve', 'resolveAsync'] as const) {
            const resolver = new ModuleResolver(createConfig({
                cacheDir, disableLock: true, silent: true,
                enableHttp: false, enableJsr: false, cachedOnly: true,
            }), root);
            try {
                const parent = resolver.moduleRef(resolver.getInfo(bunPayloadViewRef('bun')));
                const foo = await resolver[method]('../node/foo', parent);
                strictEqual(foo.localPath, join(nodeDir, 'foo.ts').replaceAll('\\', '/'));
                strictEqual(foo.specPath, 'bun-internal:' + encodeURIComponent('node/foo.ts'));
                const bar = await resolver[method]('./bar', foo.specPath);
                strictEqual(bar.localPath, join(nodeDir, 'bar.ts').replaceAll('\\', '/'));
                strictEqual(bar.specPath, 'bun-internal:' + encodeURIComponent('node/bar.ts'));
            } finally {
                resolver.close();
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bun resolver: an in-progress setup publication fails closed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-setup-publish-'));
    const cacheDir = join(root, 'cache');
    try {
        bunSources(cacheDir);
        mkdirSync(join(cacheDir, '.setup-publish'), { recursive: true });
        for (const method of ['resolve', 'resolveAsync'] as const) {
            const resolver = new ModuleResolver(createConfig({
                cacheDir, disableLock: true, silent: true,
                enableHttp: false, enableJsr: false, cachedOnly: true,
            }), root);
            try {
                let caught: unknown;
                try { await resolver[method]('bun', join(root, 'entry.ts')); } catch (e) { caught = e; }
                ok(caught instanceof Error, `${method} must reject a mixed setup tree`);
                strictEqual(Reflect.get(caught, 'code'), 'MODULE_NOT_FOUND');
            } finally {
                resolver.close();
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({
    name: 'cts bun resolver: setup source symlinks cannot escape the cache' + (symlinkSkipReason ? ' (skip: ' + symlinkSkipReason + ')' : ''),
    ignore: symlinkSkipReason !== undefined,
    fn: () => {
        const root = mkdtempSync(join(tmpdir(), 'cts-bun-source-symlink-'));
        const cacheDir = join(root, 'cache');
        const bunDir = join(cacheDir, 'bun');
        const outside = join(root, 'outside.ts');
        try {
            mkdirSync(bunDir, { recursive: true });
            writeFileSync(join(bunDir, 'index.ts'), 'export { value } from "./escape";\n');
            writeFileSync(outside, 'export const value = 1;\n');
            symlinkSync(outside, join(bunDir, 'escape.ts'));

            const resolver = new ModuleResolver(createConfig({
                cacheDir, disableLock: true, silent: true,
                enableHttp: false, enableJsr: false, cachedOnly: true,
            }), root);
            try {
                const implementation = resolver.getInfo(bunPayloadViewRef('bun'));
                throws(
                    () => resolver.resolve('./escape', resolver.moduleRef(implementation)),
                    /escapes the setup source cache/,
                );
            } finally {
                resolver.close();
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
});

Deno.test('cts bun resolver: forged bun-internal identities are not public imports', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-forged-internal-'));
    const cacheDir = join(root, 'cache');
    bunSources(cacheDir);
    const forged = 'bun-internal:' + encodeURIComponent('bun/index.ts');
    try {
        for (const method of ['resolve', 'resolveAsync'] as const) {
            const resolver = new ModuleResolver(createConfig({
                cacheDir, disableLock: true, silent: true,
                enableHttp: false, enableJsr: false, cachedOnly: true,
            }), root);
            try {
                let caught: unknown;
                try { await resolver[method](forged, join(root, 'entry.ts')); } catch (e) { caught = e; }
                ok(caught instanceof Error);
                strictEqual(Reflect.get(caught, 'code'), 'MODULE_NOT_FOUND');
                throws(() => resolver.getInfo(forged), (e: unknown) =>
                    e instanceof Error && Reflect.get(e, 'code') === 'MODULE_NOT_FOUND');
            } finally {
                resolver.close();
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({
    name: 'cts bun resolver: the public Bun entry cannot be a cache-escaping symlink' + (symlinkSkipReason ? ' (skip: ' + symlinkSkipReason + ')' : ''),
    ignore: symlinkSkipReason !== undefined,
    fn: async () => {
        const root = mkdtempSync(join(tmpdir(), 'cts-bun-entry-symlink-'));
        const cacheDir = join(root, 'cache');
        const bunDir = join(cacheDir, 'bun');
        const outside = join(root, 'outside.ts');
        try {
            mkdirSync(bunDir, { recursive: true });
            writeFileSync(outside, 'export default {};\n');
            symlinkSync(outside, join(bunDir, 'index.ts'));

            for (const method of ['resolve', 'resolveAsync'] as const) {
                const resolver = new ModuleResolver(createConfig({
                    cacheDir, disableLock: true, silent: true,
                    enableHttp: false, enableJsr: false, cachedOnly: true,
                }), root);
                try {
                    let caught: unknown;
                    try { await resolver[method]('bun', join(root, 'entry.ts')); } catch (e) { caught = e; }
                    ok(caught instanceof Error);
                    strictEqual(Reflect.get(caught, 'code'), 'MODULE_NOT_FOUND');
                } finally {
                    resolver.close();
                }
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
});

Deno.test({
    name: 'cts bun resolver: Bun paths into node and shared sources reject escaping symlinks' + (symlinkSkipReason ? ' (skip: ' + symlinkSkipReason + ')' : ''),
    ignore: symlinkSkipReason !== undefined,
    fn: async () => {
        const root = mkdtempSync(join(tmpdir(), 'cts-bun-internal-symlink-'));
        const cacheDir = join(root, 'cache');
        const links = [
            {
                spec: '../node/stream',
                link: join(cacheDir, 'node', 'stream', 'index.ts'),
                target: join(root, 'outside-node.ts'),
            },
            {
                spec: '../utils/value',
                link: join(cacheDir, 'utils', 'value.ts'),
                target: join(root, 'outside-utils.ts'),
            },
        ];
        try {
            bunSources(cacheDir);
            for (const { link, target } of links) {
                mkdirSync(join(link, '..'), { recursive: true });
                writeFileSync(target, 'export const value = 1;\n');
                symlinkSync(target, link);
            }
            mkdirSync(join(cacheDir, 'node', 'buffer'), { recursive: true });
            writeFileSync(join(cacheDir, 'node', 'buffer', 'index.ts'), 'export * from "./mod";\n');
            const nodeModTarget = join(root, 'outside-node-mod.ts');
            writeFileSync(nodeModTarget, 'export const value = 1;\n');
            symlinkSync(nodeModTarget, join(cacheDir, 'node', 'buffer', 'mod.ts'));

            for (const method of ['resolve', 'resolveAsync'] as const) {
                const resolver = new ModuleResolver(createConfig({
                    cacheDir, disableLock: true, silent: true,
                    enableHttp: false, enableJsr: false, cachedOnly: true,
                }), root);
                try {
                    const implementation = resolver.getInfo(bunPayloadViewRef('bun'));
                    const parent = resolver.moduleRef(implementation);
                    for (const { spec } of links) {
                        let caught: unknown;
                        try { await resolver[method](spec, parent); } catch (e) { caught = e; }
                        ok(caught instanceof Error, `${method} ${spec} must throw`);
                        strictEqual(Reflect.get(caught, 'code'), 'MODULE_NOT_FOUND');
                    }
                    const node = await resolver[method]('../node/buffer', parent);
                    strictEqual(node.specPath, 'node:buffer');
                    let caught: unknown;
                    try { await resolver[method]('./mod', node.specPath); } catch (e) { caught = e; }
                    ok(caught instanceof Error, `${method} node relative import must throw`);
                    strictEqual(Reflect.get(caught, 'code'), 'MODULE_NOT_FOUND');
                } finally {
                    resolver.close();
                }
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
});

Deno.test('cts bun: imports and require share the Bun object while its namespace hides default', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-esm-'));
    const cacheDir = join(root, 'cache');
    const bunDir = join(cacheDir, 'bun');
    mkdirSync(join(bunDir, 'sqlite'), { recursive: true });
    // Match setup-managed source publication through the lexical result channel.
    writeFileSync(join(bunDir, 'index.ts'), [
        'const Bun = { argv: ["a"], env: { K: "v" }, version: "1.0.0", sleep() { return 1; } };',
        'Object.assign(exports, Bun); module.exports = Bun;',
        'export default Bun;',
        '',
    ].join('\n'));
    writeFileSync(join(bunDir, 'sqlite', 'index.ts'), 'export class Database {}\nexport default Database;\n');
    writeFileSync(join(root, 'a.mjs'), [
        'import Bun, * as ns from "bun";',
        'import { argv, env, version } from "bun";',
        'import Database, * as sq from "bun:sqlite";',
        'globalThis.__bunDefault = Bun;',
        'const dyn = await import("bun");',
        'const again = await import("bun");',
        'globalThis.__bunProbe = {',
        '  hasDefault: Object.hasOwn(ns, "default"),',
        '  keys: Object.keys(ns),',
        '  names: Object.getOwnPropertyNames(ns),',
        '  dynHasDefault: Object.hasOwn(dyn, "default"),',
        '  dynIsNs: dyn === ns,',
        '  dynStable: dyn === again,',
        '  named: argv === Bun.argv && env === Bun.env && version === Bun.version,',
        '  sqliteDefault: Database === sq.Database,',
        '  sqliteHasDefault: Object.hasOwn(sq, "default"),',
        '};',
        '',
    ].join('\n'));
    writeFileSync(join(root, 'b.cjs'), [
        'const a = require("bun");',
        'globalThis.__bunCjsProbe = {',
        '  identity: a === globalThis.__bunDefault,',
        '  stable: require("bun") === a,',
        '  noDefault: a.default === undefined && !("default" in a),',
        '  resolved: require.resolve("bun"),',
        '  alias: require("bun:index") === a && require.resolve("bun:index") === "bun",',
        '  sqlite: require("bun:sqlite").default === require("bun:sqlite").Database,',
        '};',
        '',
    ].join('\n'));

    const application = createLoaderApplication({
        cacheDir, disableLock: true, enableCache: false,
        silent: true, enableNode: false,
    }, root);
    try {
        await application.runtime.evaluateEntry(join(root, 'a.mjs'), join(root, 'entry.js'));
        const esm = Reflect.get(globalThis, '__bunProbe');
        strictEqual(esm.hasDefault, false, 'namespace must not own default');
        strictEqual(esm.dynHasDefault, false, 'dynamic import namespace must not own default');
        deepStrictEqual(esm.keys, ['argv', 'env', 'sleep', 'version'], 'module namespace keys are sorted');
        ok(!esm.names.includes('default'), String(esm.names));
        strictEqual(esm.dynIsNs, true, 'namespace identity is stable across static and dynamic import');
        strictEqual(esm.dynStable, true);
        strictEqual(esm.named, true, 'named imports bind Bun object properties');
        strictEqual(esm.sqliteDefault, true);

        await application.runtime.import(join(root, 'b.cjs'), join(root, 'entry.js'));
        const c = Reflect.get(globalThis, '__bunCjsProbe');
        strictEqual(c.identity, true, 'require("bun") must be the ESM default object');
        strictEqual(c.stable, true);
        strictEqual(c.noDefault, true);
        strictEqual(c.resolved, 'bun');
        strictEqual(c.alias, true);
        strictEqual(c.sqlite, true);
    } finally {
        application.cleanup();
        for (const key of ['__bunProbe', '__bunCjsProbe', '__bunDefault']) Reflect.deleteProperty(globalThis, key);
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bun pack: the hidden implementation view resolves from setup sources, never from the manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'cts-bun-pack-'));
    const cacheDir = join(root, 'cache');
    bunSources(cacheDir);
    const entryPath = join(root, 'entry.ts');
    writeFileSync(entryPath, '');
    const entry = 'pack:/entry.ts';
    const resolver = new ModuleResolver(createConfig({
        cacheDir, disableLock: true, silent: true,
        enableHttp: false, enableJsr: false, cachedOnly: true,
    }), root, true);
    const profile = resolver.profileForRequest({ operation: 0 });
    // A pack records builtin edges but keeps their setup-installed source out
    // of the manifest, including the hidden payload views used by the loader.
    const manifest: PackManifest = {
        entry,
        modules: { [entry]: { payloadKind: PayloadKind.JavaScript, source: { offset: 0, length: 0 } } },
        edges: {
            [entry]: [
                { occurrence: 0, operation: 0, specifier: 'bun', attributes: {}, conditions: profile.conditions, policyVersion: profile.policyVersion, target: 'bun' },
                { occurrence: 1, operation: 0, specifier: 'bun:sqlite', attributes: {}, conditions: profile.conditions, policyVersion: profile.policyVersion, target: 'bun:sqlite' },
            ],
        },
    };
    resolver.registerPackHandler(new PackHandler(manifest));
    try {
        const bun = resolver.resolve('bun', entry);
        strictEqual(bun.specPath, 'bun');
        strictEqual(bun.moduleId, undefined);
        const ref = bunPayloadViewRef('bun');
        strictEqual(bunPayloadViewName(ref), 'bun');
        strictEqual(bunPayloadViewName('ctsview:source/bun'), null);
        const view = resolver.getInfo(ref);
        strictEqual(view.moduleId, ref);
        strictEqual(view.specPath, 'bun');
        strictEqual(view.localPath, bun.localPath);
        strictEqual(view.fileKind, 'source');
        // The pack handler alone cannot answer it: that was the relocated-pack failure.
        throws(() => new PackHandler(manifest).localPath(ref));
        const sqlite = resolver.getInfo(bunPayloadViewRef('bun:sqlite'));
        strictEqual(sqlite.localPath, resolver.resolve('bun:sqlite', entry).localPath);
        throws(() => resolver.getInfo('ctsview:bun-payload/bun:ffi'));
    } finally {
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});
