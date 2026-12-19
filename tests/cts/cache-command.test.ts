import { deepStrictEqual, strictEqual } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { buildCacheConfig, collectSpecifiers } from '../../src/commands/cache-utils.ts';
import type { ConfigOptions } from '../../cts/src/types.ts';

Deno.test('cache command: buildCacheConfig forces writable lock and applies cache flags', () => {
    const fileCfg: Partial<ConfigOptions> = {
        disableLock: true,
        persistLock: false,
        silent: false,
        enableOxc: true,
        ignoreScripts: false,
        nodeModulesMode: 'soft',
        cacheDir: '/old-cache',
        lockDir: '/old-lock',
    };

    const cfg = buildCacheConfig(fileCfg, {
        silent: true,
        'no-oxc': true,
        'ignore-scripts': true,
        'npm-mode': 'hard',
        'cache-dir': '/new-cache',
        'lock-dir': '/new-lock',
    });

    strictEqual(cfg.disableLock, false);
    strictEqual(cfg.persistLock, true);
    strictEqual(cfg.silent, true);
    strictEqual(cfg.enableOxc, false);
    strictEqual(cfg.ignoreScripts, true);
    strictEqual(cfg.nodeModulesMode, 'hard');
    strictEqual(cfg.cacheDir, '/new-cache');
    strictEqual(cfg.lockDir, '/new-lock');
});

Deno.test('cache command: invalid npm-mode flag does not clobber file config', () => {
    const cfg = buildCacheConfig({ nodeModulesMode: 'soft' }, { 'npm-mode': 'linked' });
    strictEqual(cfg.nodeModulesMode, 'soft');
    strictEqual(cfg.disableLock, false);
    strictEqual(cfg.persistLock, true);
});

Deno.test('cache command: collectSpecifiers merges deno imports and package dependency groups', () =>
    withPosixTempDir('cache-specs', root => {
        deepStrictEqual([...collectSpecifiers(root)], []);
        for (const name of ['deno.json', 'deno.jsonc', 'package.json']) {
            writeFileSync(join(root, name), '{invalid');
        }
        deepStrictEqual([...collectSpecifiers(root)], []);
        writeFileSync(join(root, 'deno.jsonc'), `{
            // comments are accepted
            "imports": {
                "std/": "https://deno.land/std@0.224.0/",
                "@/": "./",
                "local": "./local.ts",
                "blank": "   ",
                "bad": { "target": "./bad.ts" }
            }
        }`);
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: {
                alpha: '^1.0.0',
                alias: 'npm:real-package@^5.0.0',
                localWorkspace: 'workspace:./packages/local',
                localFile: 'file:../local-file',
                gitDep: 'https://github.com/example/pkg.git',
                xlsx: 'https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz',
                ignored: false,
            },
            devDependencies: {
                beta: '2.0.0',
            },
            optionalDependencies: {
                '@scope/gamma': '~3.1.0',
            },
            peerDependencies: {
                peer: '4.0.0',
            },
        }));

        // Trailing-slash targets ("std/", "@/") are directory prefixes, not
        // modules: precaching them verbatim asks the resolver for a directory
        // and fails the whole scan. Reachable subpaths come via the entry graph.
        deepStrictEqual([...collectSpecifiers(root)].sort(), [
            './local.ts',
            'npm:@scope/gamma@~3.1.0',
            'npm:alpha@^1.0.0',
            'npm:beta@2.0.0',
            'npm:real-package@^5.0.0',
            'npm:xlsx@https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz',
        ]);
    }));

Deno.test('cache command: entry-mode specifier collection can exclude deno import-map aliases', () =>
    withPosixTempDir('cache-entry-specs', root => {
        writeFileSync(join(root, 'deno.json'), JSON.stringify({
            imports: {
                '@std/assert': 'jsr:@std/assert@1',
            },
        }));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            devDependencies: {
                tsx: '^4.0.0',
            },
        }));

        deepStrictEqual([...collectSpecifiers(root, { denoImports: false })], [
            'npm:tsx@^4.0.0',
        ]);
    }));
