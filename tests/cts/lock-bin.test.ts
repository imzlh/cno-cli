import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import { createConfig } from '../../cts/src/config.ts';
import { ErrorKind } from '../../cts/src/errors.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { BinResolver } from '../../src/tasks/index.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';

Deno.test('cts lock: flush opens a fresh writable DB and persists pending entries', () => {
    const root = makePosixTempDir('lock-persist');
    try {
        const store = new LockStore(root, false);
        store.setModule({
            specPath: 'npm:pkg@1.0.0/mod.ts',
            localPath: joinPaths(root, 'cache', 'pkg', 'mod.ts'),
            fileKind: 'source',
        });
        store.setSource('pkg', '/project/main.ts', 'npm:pkg@1.0.0/mod.ts');
        store.setSourceByKey('custom\0key', 'npm:custom@1.0.0/index.ts');
        store.setImports('npm:pkg@1.0.0/mod.ts', ['./dep.ts', 'node:fs']);
        store.addBin('pkg-cli', joinPaths(root, 'cache', 'pkg', 'cli.js'), 'pkg@1.0.0');
        strictEqual(store.dirtyCount, 5);
        store.flush();
        strictEqual(store.dirtyCount, 0);
        store.close();

        strictEqual(LockStore.existsAt(root), true);
        const read = new LockStore(root, true);
        try {
            deepStrictEqual(read.getModule('npm:pkg@1.0.0/mod.ts'), {
                specPath: 'npm:pkg@1.0.0/mod.ts',
                localPath: joinPaths(root, 'cache', 'pkg', 'mod.ts'),
                fileKind: 'source',
            });
            strictEqual(read.getSource('pkg', '/project/main.ts'), 'npm:pkg@1.0.0/mod.ts');
            strictEqual(read.getSourceByKey('custom\0key'), 'npm:custom@1.0.0/index.ts');
            deepStrictEqual(read.getImports('npm:pkg@1.0.0/mod.ts'), ['./dep.ts', 'node:fs']);
            deepStrictEqual(read.getBin('pkg-cli'), {
                path: joinPaths(root, 'cache', 'pkg', 'cli.js'),
                pkg: 'pkg@1.0.0',
            });
            strictEqual(read.size, 1);
        } finally {
            read.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts lock: flushLock publishes pending entries before resolver close', () => {
    const root = makePosixTempDir('lock-single-flush');
    let resolver: ModuleResolver | null = null;
    try {
        const store = new LockStore(root, false);
        store.setModule({
            specPath: 'file:///single.ts',
            localPath: joinPaths(root, 'single.ts'),
            fileKind: 'source',
        });
        store.flush();
        store.close();

        resolver = new ModuleResolver(createConfig({
            cacheDir: joinPaths(root, 'cache'),
            enableOxc: false,
            silent: true,
        }), root, false);
        // Same path precache uses after scan: flushLock must persist.
        resolver.lockStore.setModule({
            specPath: 'file:///via-resolver.ts',
            localPath: joinPaths(root, 'via-resolver.ts'),
            fileKind: 'source',
        });
        resolver.flushLock();
        const again = new LockStore(root, true);
        try {
            ok(again.getModule('file:///single.ts'));
            ok(again.getModule('file:///via-resolver.ts'));
        } finally {
            again.close();
        }
    } finally {
        // SQLite's Win32 VFS omits FILE_SHARE_DELETE, so the resolver's lock
        // handle must be closed before the dir can be removed.
        try { resolver?.close(); } catch {}
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts lock: close persists pending entries before the DB is opened', () => {
    const root = makePosixTempDir('lock-close-persist');
    try {
        const store = new LockStore(root, false);
        store.setModule({
            specPath: 'npm:close@1.0.0/mod.ts',
            localPath: joinPaths(root, 'cache', 'close', 'mod.ts'),
            fileKind: 'source',
        });
        strictEqual(store.dirtyCount, 1);
        store.close();

        const read = new LockStore(root, true);
        try {
            deepStrictEqual(read.getModule('npm:close@1.0.0/mod.ts'), {
                specPath: 'npm:close@1.0.0/mod.ts',
                localPath: joinPaths(root, 'cache', 'close', 'mod.ts'),
                fileKind: 'source',
            });
        } finally {
            read.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts lock: removeBinsForPackage hides pending and persisted bins', () => {
    const root = makePosixTempDir('lock-remove-bins');
    try {
        const store = new LockStore(root, false);
        store.addBin('a', '/tmp/a.js', 'pkg');
        store.addBin('b', '/tmp/b.js', 'pkg');
        store.addBin('c', '/tmp/c.js', 'other');
        store.flush();
        store.removeBinsForPackage('pkg');
        strictEqual(store.getBin('a'), undefined);
        strictEqual(store.getBin('b'), undefined);
        deepStrictEqual(store.getBin('c'), { path: '/tmp/c.js', pkg: 'other' });
        store.close();

        const read = new LockStore(root, true);
        try {
            strictEqual(read.getBin('a'), undefined);
            strictEqual(read.getBin('b'), undefined);
            deepStrictEqual(read.getBin('c'), { path: '/tmp/c.js', pkg: 'other' });
        } finally {
            read.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts lock: findModuleSpecsByPrefix merges pending and persisted specs', () => {
    const root = makePosixTempDir('lock-prefix');
    try {
        const store = new LockStore(root, false);
        store.setModule({ specPath: 'npm:a@1.0.0/index.ts', localPath: '/a.ts', fileKind: 'source' });
        store.flush();
        store.setModule({ specPath: 'npm:a@1.0.0/sub.ts', localPath: '/sub.ts', fileKind: 'source' });
        store.setModule({ specPath: 'npm:b@1.0.0/index.ts', localPath: '/b.ts', fileKind: 'source' });

        deepStrictEqual(store.findModuleSpecsByPrefix('npm:a@1.0.0/').sort(), [
            'npm:a@1.0.0/index.ts',
            'npm:a@1.0.0/sub.ts',
        ]);
        store.closeFast();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts runtime lock: discovers project lock read-only and --no-lock skips it', () => {
    const root = makePosixTempDir('lock-runtime-target');
    try {
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'lock-runtime-target' }));
        const store = new LockStore(root, false);
        store.setModule({ specPath: 'npm:a@1.0.0/index.ts', localPath: '/a.ts', fileKind: 'source' });
        store.flush();
        store.close();

        const cfg = createConfig({
            cacheDir: joinPaths(root, 'cache'),
            enableOxc: false,
            silent: true,
        });
        const runtime = createLoaderApplication(cfg, joinPaths(root, 'src'), { execution: false });
        try {
            strictEqual(runtime.resolver.lockPath, joinPaths(root, 'cts.lock'));
            strictEqual(runtime.resolver.lockStore.writable, false);
            ok(runtime.resolver.lockStore.getModule('npm:a@1.0.0/index.ts'));
        } finally {
            runtime.cleanup();
        }

        const noLock = createLoaderApplication({
            cacheDir: joinPaths(root, 'cache'),
            disableLock: true,
            enableOxc: false,
            silent: true,
        }, joinPaths(root, 'src'), { execution: false });
        try {
            ok(noLock.resolver.lockPath !== joinPaths(root, 'cts.lock'));
            strictEqual(noLock.resolver.lockStore.enabled, false);
            strictEqual(noLock.resolver.lockStore.getModule('npm:a@1.0.0/index.ts'), undefined);
        } finally {
            noLock.cleanup();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver lock: frozen rejects modules missing from the lock', () => {
    const root = makePosixTempDir('lock-frozen');
    const resolver = new ModuleResolver(createConfig({
        cacheDir: joinPaths(root, 'cache'),
        frozen: true,
        enableOxc: false,
        silent: true,
    }), root, true);
    try {
        writeFileSync(join(root, 'main.ts'), 'import "./dep.ts";\n');
        writeFileSync(join(root, 'dep.ts'), 'export const value = 1;\n');

        throws(
            () => resolver.resolve('./dep.ts', joinPaths(root, 'main.ts')),
            (error: unknown) => {
                strictEqual((error as { kind?: unknown }).kind, ErrorKind.LockFrozen);
                ok(String((error as Error).message).includes('Resolved edge not in lock'));
                return true;
            },
        );
        throws(
            () => resolver.resolve(joinPaths(root, 'dep.ts'), joinPaths(root, '<entry>')),
            (error: unknown) => {
                strictEqual((error as { kind?: unknown }).kind, ErrorKind.LockFrozen);
                ok(String((error as Error).message).includes('Module not in lock'));
                return true;
            },
        );
    } finally {
        resolver.close();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bin resolver: prefers local node_modules bin over lock index', () => {
    const root = makePosixTempDir('bin-local-first');
    try {
        const localBin = joinPaths(root, 'node_modules', '.bin', 'tool');
        const localEntry = joinPaths(root, 'node_modules', 'tool', 'bin', 'tool.js');
        const lockedEntry = joinPaths(root, 'cache', 'locked.js');
        mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
        mkdirSync(join(root, 'node_modules', 'tool', 'bin'), { recursive: true });
        mkdirSync(join(root, 'cache'), { recursive: true });
        writeFileSync(localEntry, 'console.log("local");\n');
        writeFileSync(localBin, [
            '#!/bin/sh',
            'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
            'exec "$basedir/../tool/bin/tool.js" "$@"',
            '',
        ].join('\n'));
        writeFileSync(lockedEntry, 'console.log("locked");\n');

        const lock = new LockStore(root, false);
        try {
            lock.addBin('tool', lockedEntry, 'locked');
            lock.flush();
            const resolved = new BinResolver(lock).resolve('tool', root);
            ok(resolved);
            strictEqual(resolved!.entry, localEntry);
            strictEqual(resolved!.fallback, false);
            // `reason` is platform-specific by design. The fixture writes a POSIX
            // `#!/bin/sh` shim into node_modules/.bin with no .cmd/.bat sibling.
            // On Windows resolveEntry() takes the documented fallback at
            // src/tasks/index.ts:276 ('win-posix-shim-entry'); on POSIX it takes the
            // branch at :280 ('unix-shim-entry'). `entry` and `fallback` — the
            // parts that actually matter — are identical on both.
            strictEqual(
                resolved!.reason,
                Deno.build.os === 'windows' ? 'win-posix-shim-entry' : 'unix-shim-entry',
            );
        } finally {
            lock.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bin resolver: rejects path-like names and resolves direct JS lock bins', () => {
    const root = makePosixTempDir('bin-lock-direct');
    try {
        const entry = joinPaths(root, 'cache', 'cli.mjs');
        mkdirSync(join(root, 'cache'), { recursive: true });
        writeFileSync(entry, 'console.log("cli");\n');
        const lock = new LockStore(root, false);
        try {
            lock.addBin('cli', entry, 'pkg');
            lock.addBin('.hidden-cli', entry, 'pkg');
            lock.flush();
            const resolver = new BinResolver(lock);
            strictEqual(resolver.resolve('./cli', root), null);
            strictEqual(resolver.resolve('.hidden-cli', root), null);
            strictEqual(resolver.resolve('pkg/cli', root), null);
            strictEqual(resolver.resolve('--flag', root), null);
            deepStrictEqual(resolver.resolve('cli', root), {
                entry,
                binPath: entry,
                fallback: false,
                reason: 'direct-js',
            });
        } finally {
            lock.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bin resolver: resolves npm specifier bins from an explicit cache dir', () => {
    const root = makePosixTempDir('bin-npm-spec-cache');
    const cacheDir = joinPaths(root, 'cache');
    try {
        const binDir = joinPaths(cacheDir, 'npm', '@denotest', 'bin@1.0.0');
        const singleDir = joinPaths(cacheDir, 'npm', '@denotest', 'single-bin@1.0.0');
        const specialDir = joinPaths(cacheDir, 'npm', '@denotest', 'special-chars-in-bin-name@1.0.0');
        const noBinDir = joinPaths(cacheDir, 'npm', '@denotest', 'esm-basic@1.0.0');
        mkdirSync(join(binDir), { recursive: true });
        mkdirSync(join(singleDir), { recursive: true });
        mkdirSync(join(specialDir), { recursive: true });
        mkdirSync(join(noBinDir), { recursive: true });
        writeFileSync(join(binDir, 'package.json'), JSON.stringify({
            name: '@denotest/bin',
            version: '1.0.0',
            bin: {
                'cli-esm': './cli.mjs',
                'cli-no-ext': './cli-no-ext',
                'cli-cjs': './cli-cjs.js',
            },
        }));
        writeFileSync(join(binDir, 'cli.mjs'), 'console.log("esm");\n');
        writeFileSync(join(binDir, 'cli-cjs.js'), 'console.log("cjs");\n');
        writeFileSync(join(binDir, 'cli-no-ext'), 'console.log("no-ext");\n');
        writeFileSync(join(singleDir, 'package.json'), JSON.stringify({
            name: '@denotest/single-bin',
            version: '1.0.0',
            bin: './main.mjs',
        }));
        writeFileSync(join(singleDir, 'main.mjs'), 'console.log("single");\n');
        writeFileSync(join(specialDir, 'package.json'), JSON.stringify({
            name: '@denotest/special-chars-in-bin-name',
            version: '1.0.0',
            type: 'module',
            bin: { '\\foo"': './main.mjs' },
        }));
        writeFileSync(join(specialDir, 'main.mjs'), 'console.log("special");\n');
        writeFileSync(join(noBinDir, 'package.json'), JSON.stringify({
            name: '@denotest/esm-basic',
            version: '1.0.0',
            type: 'module',
            main: './main.mjs',
        }));
        writeFileSync(join(noBinDir, 'main.mjs'), 'console.log("main");\n');

        const lock = new LockStore(root, true);
        try {
            const resolver = new BinResolver(lock, { cacheDir });
            strictEqual(resolver.resolve('npm:@denotest/bin@1.0.0/cli-cjs', root)?.entry, joinPaths(binDir, 'cli-cjs.js'));
            strictEqual(resolver.resolve('npm:@denotest/bin@1.0.0/cli-esm', root)?.entry, joinPaths(binDir, 'cli.mjs'));
            strictEqual(resolver.resolve('npm:@denotest/bin@1.0.0/cli-no-ext', root)?.entry, joinPaths(binDir, 'cli-no-ext'));
            strictEqual(resolver.resolve('npm:@denotest/single-bin@1.0.0', root)?.entry, joinPaths(singleDir, 'main.mjs'));
            strictEqual(resolver.resolve('npm:@denotest/special-chars-in-bin-name@1.0.0/\\foo"', root)?.entry, joinPaths(specialDir, 'main.mjs'));
            strictEqual(resolver.resolve('npm:@denotest/esm-basic@1.0.0', root), null);
            strictEqual(resolver.resolve('npm:@denotest/bin@1.0.0/missing', root), null);
            ok(resolver.explain('npm:@denotest/esm-basic@1.0.0')?.includes("executable entry"));
            ok(resolver.explain('npm:@denotest/bin@1.0.0/missing')?.includes('Available bins:'));
        } finally {
            lock.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bin resolver: global lookup ignores local bins and lock bins', () => {
    const root = makePosixTempDir('bin-global-cache-only');
    const cacheDir = joinPaths(root, 'cache');
    const cachedDir = joinPaths(cacheDir, 'npm', 'tool@1.0.0');
    const cachedEntry = joinPaths(cachedDir, 'cli.mjs');
    const localBin = joinPaths(root, 'node_modules', '.bin', 'tool');
    const lockedEntry = joinPaths(root, 'locked.mjs');
    try {
        mkdirSync(cachedDir, { recursive: true });
        mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
        writeFileSync(join(cachedDir, 'package.json'), JSON.stringify({
            name: 'tool', version: '1.0.0', bin: { tool: './cli.mjs' },
        }));
        writeFileSync(cachedEntry, 'console.log("cache");\n');
        writeFileSync(localBin, '#!/bin/sh\necho local\n');
        writeFileSync(lockedEntry, 'console.log("lock");\n');

        const lock = new LockStore(root, false);
        try {
            lock.addBin('tool', lockedEntry, 'project');
            lock.flush();
            const resolver = new BinResolver(lock, { cacheDir });
            strictEqual(resolver.resolve('tool', root, { global: true })?.entry, cachedEntry);
        } finally {
            lock.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bin resolver: direct package bins beat earlier custom bin matches and honor aliases', () => {
    const root = makePosixTempDir('bin-cache-priority');
    const cacheDir = joinPaths(root, 'cache');
    const customDir = joinPaths(cacheDir, 'npm', 'custom-package@1.0.0');
    const directDir = joinPaths(cacheDir, 'npm', 'chosen-tool@1.0.0');
    const customEntry = joinPaths(customDir, 'custom.js');
    const directEntry = joinPaths(directDir, 'direct.js');
    try {
        mkdirSync(customDir, { recursive: true });
        mkdirSync(directDir, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'custom-package': '1.0.0' },
            devDependencies: { 'chosen-tool': '1.0.0' },
        }));
        writeFileSync(join(customDir, 'package.json'), JSON.stringify({
            name: 'custom-package', version: '1.0.0', bin: { 'chosen-tool': './custom.js' },
        }));
        writeFileSync(customEntry, 'console.log("custom");\n');
        writeFileSync(join(directDir, 'package.json'), JSON.stringify({
            name: 'chosen-tool', version: '1.0.0', bin: { 'chosen-tool': './direct.js' },
        }));
        writeFileSync(directEntry, 'console.log("direct");\n');

        const lock = new LockStore(root, true);
        try {
            const resolver = new BinResolver(lock, { cacheDir });
            strictEqual(resolver.resolve('chosen-tool', root)?.entry, directEntry);
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                devDependencies: { alias: 'npm:chosen-tool@^1.0.0' },
            }));
            strictEqual(resolver.resolve('chosen-tool', root)?.entry, directEntry);
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                optionalDependencies: { 'chosen-tool': 'npm:custom-package@^1.0.0' },
            }));
            strictEqual(resolver.resolve('chosen-tool', root)?.entry, customEntry);
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                dependencies: { alias: 'npm:chosen-tool@^2.0.0' },
            }));
            strictEqual(resolver.resolve('chosen-tool', root), null);
        } finally {
            lock.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts bin resolver: automatic cache specs preserve package identity', () => {
    const root = makePosixTempDir('bin-cache-spec');
    const lock = new LockStore(root, true);
    try {
        const resolver = new BinResolver(lock);
        strictEqual(resolver.npmPackageSpecifier('tsc'), 'npm:tsc@latest');
        strictEqual(resolver.npmPackageSpecifier('npm:typescript@6.0.3/tsc'), 'npm:typescript@6.0.3');
        for (const [specifier, expected] of [
            ['npm:typescript/tsc@beta', 'npm:typescript@latest'],
            ['npm:@scope/tool', 'npm:@scope/tool@latest'],
            ['npm:@scope/tool/build', 'npm:@scope/tool@latest'],
            ['npm:@scope/tool@1.2.3/build', 'npm:@scope/tool@1.2.3'],
            ['npm:////@scope/tool@1.2.3/build', 'npm:@scope/tool@1.2.3'],
            ['npm:@scope/tool/build@beta', 'npm:@scope/tool@latest'],
        ] as const) {
            strictEqual(resolver.npmPackageSpecifier(specifier), expected, specifier);
        }
        for (const specifier of [
            'npm:', 'npm:@scope', 'npm:@/tool', 'npm:@scope/',
            'npm:tool@', 'npm:@scope/tool@', 'npm:tool/', 'npm:@scope/tool/',
            'npm:tool@/build', 'npm:@scope/tool@/build',
            'npm:tool/build/more', 'npm:@scope/tool/build/more',
            'npm:tool@1\\2/build', 'npm:@scope/tool@1:2/build',
        ]) {
            strictEqual(resolver.npmPackageSpecifier(specifier), null, specifier);
        }
        strictEqual(resolver.npmPackageSpecifier('typescript/tsc'), null);
        strictEqual(resolver.npmPackageSpecifier('./tsc'), null);
        strictEqual(resolver.npmPackageSpecifier('.hidden-tool'), null);
    } finally {
        lock.close();
        rmSync(root, { recursive: true, force: true });
    }
});
