import { deepStrictEqual, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { buildCacheConfig, collectSpecifiers } from '../../src/commands/cache-utils.ts';
import type { ConfigOptions } from '../../cts/src/types.ts';
import { joinPaths, toFileUrl } from '../../cts/src/utils/path.ts';
import { LockStore } from '../../cts/src/lock.ts';

const decoder = new TextDecoder();

function copyPolyfillSource(src: string, dst: string): void {
    mkdirSync(dst, { recursive: true });
    for (const entry of Deno.readDirSync(src)) {
        const srcPath = join(src, entry.name);
        const dstPath = join(dst, entry.name);
        if (entry.isDirectory) copyPolyfillSource(srcPath, dstPath);
        else if (entry.isFile && entry.name.endsWith('.ts')) writeFileSync(dstPath, readFileSync(srcPath));
    }
}

function prepareLocalSetupSource(root: string): void {
    for (const name of ['node', 'bun', 'utils']) {
        copyPolyfillSource(join(Deno.cwd(), 'cno', 'src', name), join(root, 'cno', 'src', name));
    }
}

// Thin wrapper over the shared fixture helper so the seeded content stays
// byte-identical to what this file always wrote (package.json carries `main`).
function seedCachedPackage(cacheDir: string, name: string, version: string, main = 'index.js'): Promise<string> {
    return writeCachedNpmPackage(cacheDir, name, version, { main }, { [main]: 'module.exports = 1;\n' });
}

async function runCacheCommand(
    root: string,
    cacheDir: string,
    entries: string[] = [],
    lockDir = root,
    env: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
    prepareLocalSetupSource(root);
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    const output = await new Deno.Command(execPath, {
        args: [
            'cache',
            '--silent',
            '--no-oxc',
            `--cache-dir=${cacheDir}`,
            `--lock-dir=${lockDir}`,
            ...entries,
        ],
        cwd: root,
        env: {
            ALL_PROXY: '',
            HTTPS_PROXY: '',
            HTTP_PROXY: '',
            all_proxy: '',
            https_proxy: '',
            http_proxy: '',
            NO_PROXY: '*',
            no_proxy: '*',
            ...env,
        },
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    return {
        code: output.code,
        output: decoder.decode(output.stdout) + decoder.decode(output.stderr),
    };
}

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

Deno.test('cache command: collectSpecifiers merges deno imports and package dependency groups', () => {
    const root = makePosixTempDir('cache-specs');
    try {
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
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cache command: entry-mode specifier collection can exclude deno import-map aliases', () => {
    const root = makePosixTempDir('cache-entry-specs');
    try {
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
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cache command: subdirectories rebuild older locks and preserve newer or unused locks', async () => {
    const root = makePosixTempDir('cache-nested-legacy-lock');
    const project = join(root, 'project');
    const nested = join(project, 'src');
    const cacheDir = join(root, 'cache');
    const lockPath = join(project, 'cts.lock');
    const backupPath = lockPath + '.bak';
    const dependency = joinPaths(project, 'dependency.ts');
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    try {
        mkdirSync(nested, { recursive: true });
        prepareLocalSetupSource(nested);
        writeFileSync(join(project, 'deno.json'), JSON.stringify({ imports: { dependency: './dependency.ts' } }));
        writeFileSync(dependency, 'export const value = 1;\n');
        const seed = new LockStore(project, false);
        seed.setModule({ specPath: 'npm:legacy@1.0.0/index.js', localPath: dependency, fileKind: 'source' });
        seed.close();
        const original = readFileSync(lockPath);
        original.writeUInt32BE(0, 60);
        writeFileSync(lockPath, original);

        const cache = async () => {
            const output = await new Deno.Command(execPath, {
                args: ['cache', '--silent', '--no-oxc', '--ignore-scripts', `--cache-dir=${cacheDir}`],
                cwd: nested,
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            return { code: output.code, text: decoder.decode(output.stdout) + decoder.decode(output.stderr) };
        };
        const rebuilt = await cache();
        strictEqual(rebuilt.code, 0, rebuilt.text);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);
        strictEqual(existsSync(join(nested, 'cts.lock')), false);
        const lock = new LockStore(project, true);
        try {
            strictEqual(lock.findModuleSpecsByPrefix('file:').some(spec => lock.getModule(spec)?.localPath === dependency), true);
        } finally {
            lock.close();
        }
        const reopened = await cache();
        strictEqual(reopened.code, 0, reopened.text);
        strictEqual(reopened.text.includes('unsupported lock schema'), false, reopened.text);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);

        const future = readFileSync(lockPath);
        const expectedVersion = future.readUInt32BE(60);
        future.writeUInt32BE(expectedVersion + 1, 60);
        writeFileSync(lockPath, future);
        const newer = await cache();
        strictEqual(newer.code, 1, newer.text);
        strictEqual(newer.text.includes(`found ${expectedVersion + 1}, expected ${expectedVersion}`), true, newer.text);
        strictEqual(newer.text.includes('use a newer cno'), true, newer.text);
        strictEqual(Buffer.compare(readFileSync(lockPath), future), 0);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);

        writeFileSync(join(project, 'deno.json'), '{}\n');
        writeFileSync(lockPath, original);
        const empty = await cache();
        strictEqual(empty.code, 1, empty.text);
        strictEqual(empty.text.includes('No imports'), true, empty.text);
        strictEqual(Buffer.compare(readFileSync(lockPath), original), 0);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cache command: absolute entry discovers its project config and runs frozen outside the invocation cwd', async () => {
    const root = makePosixTempDir('cache-absolute-entry-config');
    const caller = join(root, 'caller');
    const project = join(root, 'project');
    const cacheDir = join(root, 'cache');
    const entry = join(project, 'src', 'main.ts');
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    try {
        mkdirSync(caller, { recursive: true });
        mkdirSync(join(project, 'src'), { recursive: true });
        writeFileSync(join(caller, 'deno.json'), JSON.stringify({
            imports: { 'configured-dependency': './wrong-dependency.ts' },
        }));
        writeFileSync(join(project, 'deno.json'), JSON.stringify({
            imports: { 'configured-dependency': './dependency.ts' },
        }));
        writeFileSync(join(project, 'dependency.ts'), 'export const configured = true;\n');
        writeFileSync(join(project, 'src', 'relative.ts'), 'export const relative = true;\n');
        writeFileSync(entry, `
            import { createRequire } from 'node:module';
            import { configured } from 'configured-dependency';
            import { relative } from './relative.ts';
            const lexical = require('configured-dependency');
            const request = 'configured-dependency';
            const required = createRequire(import.meta.url)(request);
            console.log('FROZEN:' + (configured && relative && lexical === required));
        `);
        const linkedEntry = join(caller, 'linked #entry.ts');
        const linkedSuffix = '?cache=1#entry';
        const cacheEntries = [entry];
        let linked = false;
        try {
            symlinkSync(entry, linkedEntry, 'file');
            linked = true;
        } catch (error) {
            if (Deno.build.os !== 'windows') throw error;
        }
        if (linked) cacheEntries.unshift(linkedEntry, toFileUrl(linkedEntry) + linkedSuffix);

        const output = await new Deno.Command(execPath, {
            args: ['cache', '--silent', '--no-oxc', `--cache-dir=${cacheDir}`, ...cacheEntries],
            cwd: caller,
            env: {
                ALL_PROXY: '', HTTPS_PROXY: '', HTTP_PROXY: '',
                all_proxy: '', https_proxy: '', http_proxy: '',
                NO_PROXY: '*', no_proxy: '*',
            },
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);

        strictEqual(output.code, 0, text);
        strictEqual(existsSync(join(project, 'cts.lock')), true, 'lock belongs to the entry project');
        strictEqual(existsSync(join(caller, 'cts.lock')), false, 'invocation cwd does not own the entry lock');
        if (linked) {
            const lock = new LockStore(project, true);
            try {
                strictEqual(lock.getModule(toFileUrl(Deno.realPathSync(entry)) + linkedSuffix) !== undefined, true,
                    'file URL entries retain query/hash identity at the real source path');
                strictEqual(lock.getModule(toFileUrl(linkedEntry)), undefined,
                    'the symlink must not create a separate execution identity');
            } finally {
                lock.close();
            }
        }

        const run = (target = entry) => new Deno.Command(execPath, {
            args: ['run', '--silent', '--no-oxc', '--frozen', `--cache-dir=${cacheDir}`, target],
            cwd: caller,
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const frozen = await run();
        strictEqual(frozen.code, 0, decoder.decode(frozen.stderr));
        strictEqual(decoder.decode(frozen.stdout).trim(), 'FROZEN:true');
        if (linked) {
            for (const target of [linkedEntry, toFileUrl(linkedEntry) + linkedSuffix, toFileUrl(entry) + linkedSuffix]) {
                const frozenLink = await run(target);
                strictEqual(frozenLink.code, 0, decoder.decode(frozenLink.stderr));
                strictEqual(decoder.decode(frozenLink.stdout).trim(), 'FROZEN:true');
            }
        }

        writeFileSync(entry, `import ${JSON.stringify(join(project, 'dependency.ts'))};\n`);
        const missingEdge = await run();
        strictEqual(missingEdge.code, 1, decoder.decode(missingEdge.stdout) + decoder.decode(missingEdge.stderr));
        strictEqual(decoder.decode(missingEdge.stderr).includes('Resolved edge not in lock'), true,
            decoder.decode(missingEdge.stderr));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cache command: rejects local entries from different project config roots', async () => {
    const root = makePosixTempDir('cache-cross-project-entries');
    const caller = join(root, 'caller');
    const firstProject = join(root, 'first-project');
    const secondProject = join(root, 'second-project');
    const cacheDir = join(root, 'cache');
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    try {
        mkdirSync(caller, { recursive: true });
        mkdirSync(firstProject, { recursive: true });
        mkdirSync(secondProject, { recursive: true });
        for (const project of [firstProject, secondProject]) {
            writeFileSync(join(project, 'deno.json'), JSON.stringify({
                imports: { 'project-dependency': './dependency.ts' },
            }));
            writeFileSync(join(project, 'dependency.ts'), 'export const value = true;\n');
            writeFileSync(join(project, 'main.ts'), 'export { value } from "project-dependency";\n');
        }

        for (const secondConfigured of [true, false]) {
            if (!secondConfigured) rmSync(join(secondProject, 'deno.json'));
            for (const projects of [[firstProject, secondProject], [secondProject, firstProject]]) {
                const output = await new Deno.Command(execPath, {
                    args: [
                        'cache', '--silent', '--no-oxc', `--cache-dir=${cacheDir}`,
                        ...projects.map(project => join(project, 'main.ts')),
                    ],
                    cwd: caller,
                    env: {
                        ALL_PROXY: '', HTTPS_PROXY: '', HTTP_PROXY: '',
                        all_proxy: '', https_proxy: '', http_proxy: '',
                        NO_PROXY: '*', no_proxy: '*',
                    },
                    stdout: 'piped',
                    stderr: 'piped',
                }).output();
                const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);

                strictEqual(output.code, 1, text);
                strictEqual(text.includes('different project config roots'), true, text);
                strictEqual(text.includes(firstProject), true, text);
                strictEqual(text.includes(secondProject), true, text);
                strictEqual(text.includes('Run cno cache separately for each project.'), true, text);
                strictEqual(existsSync(join(firstProject, 'cts.lock')), false, 'must fail before writing the first project lock');
                strictEqual(existsSync(join(secondProject, 'cts.lock')), false, 'must fail before writing the second project lock');
                strictEqual(existsSync(cacheDir), false, 'must reject mixed contexts before installing polyfills');
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: remote entry targets do not seed project package dependencies', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-remote-entry-only');
    try {
        const cacheDir = joinPaths(root, 'cache');
        await seedCachedPackage(cacheDir, 'remote-entry-fixture', '1.0.0');
        await seedCachedPackage(cacheDir, 'project-only-fixture', '1.0.0');
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: {
                'project-only-fixture': '1.0.0',
            },
        }));

        const result = await runCacheCommand(root, cacheDir, ['npm:remote-entry-fixture@1.0.0']);

        strictEqual(result.code, 0, result.output);
        const lock = new LockStore(root, true);
        try {
            strictEqual(lock.getModule('npm:remote-entry-fixture@1.0.0/index.js') !== undefined, true);
            strictEqual(lock.getModule('npm:project-only-fixture@1.0.0/index.js'), undefined);
        } finally {
            lock.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: executes lifecycle scripts for cached npm packages', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-lifecycle-run');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-fixture@1.0.0');
        const nestedDir = joinPaths(pkgDir, 'nested');
        const scripts = {
            install: 'cd nested && export SESSION_VALUE=install && unset PARENT_ONLY && node ../capture.js',
            postinstall: 'node capture.js',
        };
        mkdirSync(nestedDir, { recursive: true });
        writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
        writeFileSync(join(pkgDir, 'capture.js'), `
            const os = import.meta.use('os');
            const env = os.environ();
            const record = {
                event: env.npm_lifecycle_event,
                script: env.npm_lifecycle_script,
                name: env.npm_package_name,
                version: env.npm_package_version,
                packageJson: env.npm_package_json,
                cwd: os.cwd.replace(/\\\\/g, '/'),
                session: env.SESSION_VALUE ?? null,
                parent: env.PARENT_ONLY ?? null,
            };
            const output = record.packageJson.slice(0, -'package.json'.length) + record.event + '.json';
            import.meta.use('fs').writeFile(output,
                import.meta.use('engine').encodeString(JSON.stringify(record)));
        `);
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'native-fixture',
            version: '1.0.0',
            main: 'index.js',
            scripts,
        }));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'native-fixture': '1.0.0' },
        }));
        const lock = new LockStore(root, false);
        lock.setModule({
            specPath: 'npm:native-fixture@1.0.0',
            localPath: joinPaths(pkgDir, 'index.js'),
            fileKind: 'source',
        });
        lock.flush();
        lock.close();

        const result = await runCacheCommand(root, cacheDir, [], root, {
            npm_lifecycle_event: 'parent-build',
            npm_lifecycle_script: 'parent-command',
            npm_package_name: 'parent-project',
            npm_package_version: '9.9.9',
            npm_package_json: joinPaths(root, 'package.json'),
            SESSION_VALUE: 'parent',
            PARENT_ONLY: 'parent',
        });

        strictEqual(result.code, 0, result.output);
        for (const lifecycle of ['install', 'postinstall'] as const) {
            deepStrictEqual(JSON.parse(readFileSync(join(pkgDir, lifecycle + '.json'), 'utf8')), {
                event: lifecycle,
                script: scripts[lifecycle],
                name: 'native-fixture',
                version: '1.0.0',
                packageJson: joinPaths(pkgDir, 'package.json'),
                cwd: lifecycle === 'install' ? nestedDir : pkgDir,
                session: lifecycle === 'install' ? 'install' : 'parent',
                parent: lifecycle === 'install' ? null : 'parent',
            });
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: retries missing native build outputs after lifecycle scripts', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-lifecycle-native-output');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-output-fixture@1.0.0');
        const buildDir = joinPaths(pkgDir, 'build', 'Release');
        const addon = joinPaths(buildDir, 'native_output.node');
        mkdirSync(buildDir, { recursive: true });
        writeFileSync(join(pkgDir, 'index.js'), `module.exports = require('./build/Release/native_output.node');\n`);
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'native-output-fixture',
            version: '1.0.0',
            main: 'index.js',
            scripts: {
                install: `node -e "import.meta.use('fs').writeFile('${addon}', import.meta.use('engine').encodeString('node'))"`,
            },
        }));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'native-output-fixture': '1.0.0' },
        }));

        const result = await runCacheCommand(root, cacheDir);

        strictEqual(result.code, 0, result.output);
        strictEqual(existsSync(addon), true);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: fails when a lifecycle script exits non-zero', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-lifecycle-fail');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-failure@1.0.0');
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'native-failure',
            version: '1.0.0',
            main: 'index.js',
            scripts: {
                install: `node -e "import.meta.use('os').exit(7)"`,
            },
        }));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'native-failure': '1.0.0' },
        }));

        const result = await runCacheCommand(root, cacheDir);

        strictEqual(result.code, 1, result.output);
        strictEqual(/install native-failure@1\.0\.0 exited with code 7/.test(result.output), true, result.output);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: runs remaining lifecycle scripts after a failure', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-lifecycle-multi-fail');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const okDir = joinPaths(cacheDir, 'npm', 'ok-pkg@1.0.0');
        const okMarker = joinPaths(okDir, 'lifecycle-ok.txt');
        for (const [name, code] of [['fail-a', 3], ['ok-pkg', 0], ['fail-b', 9]] as const) {
            const pkgDir = joinPaths(cacheDir, 'npm', `${name}@1.0.0`);
            mkdirSync(pkgDir, { recursive: true });
            writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
                name,
                version: '1.0.0',
                main: 'index.js',
                scripts: {
                    install: code === 0
                        ? `node -e "import.meta.use('fs').writeFile('${okMarker}', import.meta.use('engine').encodeString('ran'))"`
                        : `node -e "import.meta.use('os').exit(${code})"`,
                },
            }));
        }
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: {
                'fail-a': '1.0.0',
                'ok-pkg': '1.0.0',
                'fail-b': '1.0.0',
            },
        }));

        const result = await runCacheCommand(root, cacheDir);

        strictEqual(result.code, 1, result.output);
        strictEqual(/2 lifecycle script\(s\) failed/.test(result.output), true, result.output);
        strictEqual(/install fail-a@1\.0\.0 exited with code 3/.test(result.output), true, result.output);
        strictEqual(/install fail-b@1\.0\.0 exited with code 9/.test(result.output), true, result.output);
        // Successful scripts still run even when earlier packages fail.
        strictEqual(existsSync(okMarker), true, result.output);
        strictEqual(readFileSync(okMarker, 'utf8'), 'ran');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// Host PATH without node must still run `node install.js` via cno rewrite / PATH shim.
Deno.test({
    name: 'cache command: lifecycle node scripts work without host node on PATH',
    timeout: 30000,
    async fn() {
        const root = makePosixTempDir('cache-lifecycle-no-host-node');
        try {
            const cacheDir = joinPaths(root, 'cache');
            const pkgDir = joinPaths(cacheDir, 'npm', 'needs-node@1.0.0');
            const marker = joinPaths(pkgDir, 'ran.txt');
            mkdirSync(pkgDir, { recursive: true });
            // Exercise Node builtins from an actual install.js script.
            writeFileSync(join(pkgDir, 'install.js'), [
                "const fs = require('fs');",
                "const path = require('path');",
                `fs.writeFileSync(path.join(__dirname, 'ran.txt'), 'ok');`,
                '',
            ].join('\n'));
            writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
                name: 'needs-node',
                version: '1.0.0',
                main: 'index.js',
                scripts: { postinstall: 'node install.js' },
            }));
            // es5-ext style: failure then || exit 0 must not bare-spawn exit → 127.
            const softDir = joinPaths(cacheDir, 'npm', 'soft-exit@1.0.0');
            mkdirSync(softDir, { recursive: true });
            writeFileSync(join(softDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(softDir, 'package.json'), JSON.stringify({
                name: 'soft-exit',
                version: '1.0.0',
                main: 'index.js',
                scripts: {
                    postinstall: `node -e "process.exit(1)" || exit 0`,
                },
            }));
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                dependencies: { 'needs-node': '1.0.0', 'soft-exit': '1.0.0' },
            }));

            prepareLocalSetupSource(root);
            const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
            const output = await new Deno.Command(execPath, {
                args: [
                    'cache',
                    '--silent',
                    '--no-oxc',
                    `--cache-dir=${cacheDir}`,
                    `--lock-dir=${root}`,
                ],
                cwd: root,
                env: {
                    CTS_SILENT: 'true',
                    // Keep a minimal PATH so `sh` works for shell fallbacks, but no host node.
                    PATH: '/usr/bin:/bin',
                    HOME: root,
                },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);
            strictEqual(output.code, 0, text);
            strictEqual(existsSync(marker), true, text);
            strictEqual(readFileSync(marker, 'utf8'), 'ok');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
});

// Missing binary: fail closed with argv/ENOENT diagnostic (not a silent bare 127).
Deno.test({
    name: 'cache command: missing lifecycle binary reports diagnostic',
    timeout: 30000,
    async fn() {
        const root = makePosixTempDir('cache-lifecycle-missing-bin');
        try {
            const cacheDir = joinPaths(root, 'cache');
            const pkgDir = joinPaths(cacheDir, 'npm', 'missing-bin@1.0.0');
            mkdirSync(pkgDir, { recursive: true });
            writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
                name: 'missing-bin',
                version: '1.0.0',
                main: 'index.js',
                scripts: {
                    install: 'cno-lifecycle-bin-that-does-not-exist-xyz',
                },
            }));
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                dependencies: { 'missing-bin': '1.0.0' },
            }));

            const result = await runCacheCommand(root, cacheDir);
            strictEqual(result.code, 1, result.output);
            // "command not found" is 127 from a POSIX shell; cmd.exe reports 1 for
            // the same condition (measured: cmd.exe /c <missing> => exit 1). The
            // behaviour under test is that the failure is reported with the failing
            // argv rather than swallowed, so accept either platform's code.
            const notFoundCode = Deno.build.os === 'windows' ? '(?:127|1)' : '127';
            strictEqual(
                new RegExp(`install missing-bin@1\\.0\\.0 exited with code ${notFoundCode}`).test(result.output),
                true,
                result.output,
            );
            strictEqual(
                /command:|not found|ENOENT|cno-lifecycle-bin-that-does-not-exist-xyz/i.test(result.output),
                true,
                result.output,
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
});

Deno.test({ name: 'cache command: fails when dependency scanning reports errors', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-scan-fail');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const entry = join(root, 'entry.ts');
        writeFileSync(entry, `import './missing.ts';\n`);

        const result = await runCacheCommand(root, cacheDir, [entry]);

        strictEqual(result.code, 1, result.output);
        strictEqual(/Dependency scan failed with 1 error\(s\)/.test(result.output), true, result.output);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: rejects an unwritable lock destination without reporting success', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-lock-open-fail');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const entry = join(root, 'valid.json');
        const lockDir = joinPaths(root, 'not-a-directory');
        const original = 'preserve the blocking file\n';
        writeFileSync(entry, '{"value":42}\n');
        writeFileSync(lockDir, original);

        const result = await runCacheCommand(root, cacheDir, [entry], lockDir);

        strictEqual(result.code, 1, result.output);
        strictEqual(result.output.includes(joinPaths(lockDir, 'cts.lock')), true, result.output);
        strictEqual(/unable to open|open failed|failed to open|cannot open/i.test(result.output), true, result.output);
        strictEqual(result.output.includes('modules cached'), false, result.output);
        strictEqual(readFileSync(lockDir, 'utf8'), original);
        strictEqual(existsSync(join(lockDir, 'cts.lock')), false);

        const missingEntry = join(root, 'main.ts');
        writeFileSync(missingEntry, "import './missing.ts';\n");
        const failedScan = await runCacheCommand(root, cacheDir, [missingEntry], lockDir);
        strictEqual(failedScan.code, 1, failedScan.output);
        strictEqual(failedScan.output.includes('Dependency scan failed with 1 error(s)'), true, failedScan.output);
        strictEqual(failedScan.output.includes('modules cached'), false, failedScan.output);
        strictEqual(readFileSync(lockDir, 'utf8'), original);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: scans every provided entry file', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-multi-entry');
    try {
        const cacheDir = joinPaths(root, 'cache');
        const first = join(root, 'first.ts');
        const second = join(root, 'nested', 'second.ts');
        mkdirSync(join(root, 'nested'));
        writeFileSync(first, `export const ok = true;\n`);
        writeFileSync(second, `import './missing-from-second.ts';\n`);

        const result = await runCacheCommand(root, cacheDir, [first, second]);

        strictEqual(result.code, 1, result.output);
        strictEqual(result.output.includes('missing-from-second.ts'), true, result.output);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cache command: releases owned stores on success and every failure path', timeout: 30000 }, async () => {
    const root = makePosixTempDir('cache-command-cleanup');
    try {
        prepareLocalSetupSource(root);
        writeFileSync(join(root, 'valid.json'), '{"value":1}\n');
        const harness = join(root, 'cleanup.ts');
        // A second runtime replaces engine hooks. Isolate the command calls so
        // their teardown cannot disturb the test runner's runtime.
        writeFileSync(harness, `
            import { runCache } from ${JSON.stringify(new URL('../../src/commands/cache.ts', import.meta.url).href)};
            import { LockStore } from ${JSON.stringify(new URL('../../cts/src/lock.ts', import.meta.url).href)};
            const stores = Reflect.get(LockStore, 'openStores');
            if (!(stores instanceof Set)) throw new Error('LockStore registry is unavailable');
            const before = new Set(stores);
            const flags = {
                'cache-dir': ${JSON.stringify(joinPaths(root, 'cache'))},
                'lock-dir': ${JSON.stringify(root)},
                'no-oxc': true, 'silent': true, 'ignore-scripts': true,
            };
            const cases = [
                { files: [], error: 'CLI exited with code 1' },
                { files: ['missing-entry.ts'], error: 'CLI exited with code 1' },
                { files: [], scan: true, error: 'Dependency scan failed with 1 error(s)' },
                { files: ['valid.json'], error: '' },
            ];
            for (const testCase of cases) {
                if (testCase.scan) {
                    Deno.writeTextFileSync('deno.json', JSON.stringify({ imports: { missing: './missing-dependency.ts' } }));
                }
                let message = '';
                try { await runCache(testCase.files, flags); }
                catch (error) { message = error instanceof Error ? error.message : String(error); }
                if (testCase.scan) Deno.removeSync('deno.json');
                if (message !== testCase.error) throw new Error('Unexpected command result: ' + message);
                if ([...stores].some(store => !before.has(store))) {
                    throw new Error('Command retained a LockStore after ' + JSON.stringify(testCase.files));
                }
            }
            console.log('CACHE_CLEANUP_OK');
            // The source runtime has replaced the outer CLI's event hooks.
            // Stores were checked before exit; do not resume that outer runtime.
            import.meta.use('os').exit(0);
        `);
        const output = await new Deno.Command(Deno.execPath().replace(/ \(deleted\)$/, ''), {
            args: ['run', harness], cwd: root,
            env: { NODE_OPTIONS: '', CTS_SILENT: 'true' },
            stdout: 'piped', stderr: 'piped',
        }).output();
        const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);
        strictEqual(output.code, 0, text);
        strictEqual(text.includes('CACHE_CLEANUP_OK'), true, text);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
