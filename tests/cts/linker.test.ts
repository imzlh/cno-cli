import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { materializeNodeModules } from '../../src/loader/linker.ts';
import { BIN_MANIFEST, materializeProjectBins } from '../../src/loader/project-bins.ts';
import { createWinBinShim } from '../../src/tasks/shell.ts';
import { readPkg } from '../../cts/src/resolve/pkg.ts';
import type { ScanResult } from '../../src/loader/dependencies.ts';
import { joinPaths, toPosixPath } from '../../cts/src/utils/path.ts';

type Edge = ScanResult['edges'][number];

// readlinkSync returns NATIVE separators — measured byte-identical to node
// v24.18.0 on Windows for file/dir/dangling/relative/long targets. Store and
// virtual-store paths here are posix (joinPaths) or native (join), so compare
// both sides as posix rather than bending the runtime.
const rl = (p: string) => toPosixPath(readlinkSync(p));

function seedPkg(
    cacheDir: string,
    name: string,
    version: string,
    files: Record<string, string> = {},
    pkgExtra: Record<string, unknown> = {},
): string {
    const dir = joinPaths(cacheDir, 'npm', `${name}@${version}`);
    mkdirSync(join(dir), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, ...pkgExtra }));
    for (const [rel, text] of Object.entries(files)) {
        const path = joinPaths(dir, rel);
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(join(path), text);
    }
    return dir;
}

function edge(parentSpecPath: string, name: string, childSpecPath: string): Edge {
    return { parentSpecPath, name, childSpecPath };
}

Deno.test('cts linker: invalid package names, bins, and stale manifests cannot escape project roots', async () => {
    await withPosixTempDir('linker-containment', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const victimDir = joinPaths(root, 'victim');
        seedPkg(cacheDir, 'alpha', '1.0.0', { 'index.js': 'export {}\n' }, {
            bin: { '../../victim': './index.js', tool: '../outside.js' },
        });
        mkdirSync(victimDir, { recursive: true });
        writeFileSync(join(victimDir, 'keep.txt'), 'keep\n');
        mkdirSync(join(projectDir, 'node_modules'), { recursive: true });
        writeFileSync(join(projectDir, 'node_modules', '.cts-node-modules.json'), JSON.stringify(['../../victim']));

        await materializeNodeModules([
            edge(`${projectDir}/<entry>`, '../../victim', 'npm:alpha@1.0.0/index.js'),
        ], 'soft', cacheDir, projectDir);

        strictEqual(readFileSync(join(victimDir, 'keep.txt'), 'utf8'), 'keep\n');
        ok(!existsSync(join(projectDir, 'node_modules', '.bin', 'tool')));
    });
});

Deno.test('cts linker: prune only unchanged generated Windows package shims', () => {
    return withPosixTempDir('linker-shims', root => {
        const modules = join(root, 'node_modules');
        const bins = join(modules, '.bin');
        mkdirSync(bins, { recursive: true });
        const shim = createWinBinShim(join(modules, 'tool.js'), '../tool.js');
        const modified = shim.replace('tool.js', 'user.js');
        const foreign = '@echo user\r\n';
        writeFileSync(join(bins, 'stale.cmd'), shim);
        writeFileSync(join(bins, 'edited.cmd'), modified);
        writeFileSync(join(bins, 'user.cmd'), foreign);
        writeFileSync(join(modules, BIN_MANIFEST), JSON.stringify({
            'stale.cmd': shim, 'edited.cmd': shim, 'user.cmd': foreign,
        }));

        materializeProjectBins([], root, join(root, 'store'), { links: new Map(), legacy: false });
        ok(!existsSync(join(bins, 'stale.cmd')));
        strictEqual(readFileSync(join(bins, 'edited.cmd'), 'utf8'), modified);
        strictEqual(readFileSync(join(bins, 'user.cmd'), 'utf8'), foreign);
        deepStrictEqual(JSON.parse(readFileSync(join(modules, BIN_MANIFEST), 'utf8')), {});
    });
});

Deno.test('cts linker: retry a failed bin projection and upgrade legacy store links', async () => {
    await withPosixTempDir('linker-bin-retry', async root => {
        const cache = joinPaths(root, 'cache');
        const project = joinPaths(root, 'project');
        const modules = join(project, 'node_modules');
        const bins = join(modules, '.bin');
        const tool = join(bins, 'tool');
        const files = { 'cli.js': 'console.log("installed");' };
        const metadata = { bin: './cli.js' };
        const first = seedPkg(cache, 'tool', '1.0.0', files, metadata);
        const second = seedPkg(cache, 'tool', '2.0.0', files, metadata);
        const roots = [edge(project + '/<cache>', 'tool', 'npm:tool@1.0.0/cli.js')];
        const plan = {
            roots: [edge('package.json', 'tool', 'npm:tool@2.0.0')],
            packages: [{ name: 'tool', version: '2.0.0', storeDir: second, dependencies: new Map() }],
        };
        mkdirSync(modules, { recursive: true });
        writeFileSync(bins, 'user file');
        await rejects(() => materializeNodeModules(plan, 'soft', cache, project));
        strictEqual(readFileSync(bins, 'utf8'), 'user file');
        unlinkSync(bins);
        await materializeNodeModules(plan, 'soft', cache, project);
        const command = Deno.build.os === 'windows' ? tool + '.cmd' : tool;
        ok(existsSync(command));
        const manifest = join(modules, '.cts-node-modules.json');
        writeFileSync(manifest, JSON.stringify(['tool']));
        await materializeNodeModules(roots, 'soft', cache, project);
        if (!existsSync(tool) && Deno.build.os === 'windows') return;
        strictEqual(realpathSync(tool), realpathSync(join(first, 'cli.js')));
        unlinkSync(join(modules, BIN_MANIFEST));
        await materializeNodeModules(plan, 'soft', cache, project);
        if (Deno.build.os === 'windows') {
            ok(existsSync(command) && !existsSync(tool));
        } else {
            strictEqual(realpathSync(command), realpathSync(join(second, 'cli.js')));
        }

        const rootLink = join(modules, 'tool');
        unlinkSync(rootLink);
        symlinkSync(first, rootLink, Deno.build.os === 'windows' ? 'junction' : 'dir');
        await rejects(() => materializeNodeModules(plan, 'soft', cache, project), /unmanaged package/);
        const empty = { roots: [], packages: [] };
        await materializeNodeModules(empty, 'soft', cache, project);
        strictEqual(realpathSync(rootLink), realpathSync(first));
        unlinkSync(rootLink);

        const extra = seedPkg(cache, 'extra', '1.0.0', files, { bin: { ['x'.repeat(512)]: './cli.js' } });
        const invalid = {
            roots: [...plan.roots, edge('package.json', 'extra', 'npm:extra@1.0.0')],
            packages: [...plan.packages, { name: 'extra', version: '1.0.0', storeDir: extra, dependencies: new Map() }],
        };
        unlinkSync(join(modules, BIN_MANIFEST));
        await rejects(() => materializeNodeModules(invalid, 'soft', cache, project));
        await materializeNodeModules(plan, 'soft', cache, project);
        ok(existsSync(command));
        unlinkSync(rootLink);
        mkdirSync(rootLink);
        writeFileSync(join(rootLink, 'marker'), 'user');
        await rejects(() => materializeNodeModules(roots, 'soft', cache, project), /unmanaged package/);
        await materializeNodeModules([], 'soft', cache, project);
        strictEqual(readFileSync(join(rootLink, 'marker'), 'utf8'), 'user');
        ok(!readdirSync(bins).includes(Deno.build.os === 'windows' ? 'tool.cmd' : 'tool'));
    });
});

Deno.test('cts linker: soft mode only links project roots (store untouched)', async () => {
    await withPosixTempDir('linker-soft', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const alphaDir = seedPkg(cacheDir, 'alpha', '1.0.0', { 'index.js': 'export const alpha = 1;\n' }, {
            dependencies: { beta: '2.0.0' },
        });
        const betaDir = seedPkg(cacheDir, 'beta', '2.0.0', { 'index.js': 'export const beta = 2;\n' });
        // Install-owned soft link under store (materialize must not create this).
        mkdirSync(join(alphaDir, 'node_modules'), { recursive: true });
        symlinkSync(betaDir, join(alphaDir, 'node_modules', 'beta'));
        mkdirSync(join(projectDir), { recursive: true });

        const progress: Array<[number, number]> = [];
        await materializeNodeModules([
            edge(`${projectDir}/<cache>`, 'alpha', 'npm:alpha@1.0.0/index.js'),
        ], 'soft', cacheDir, projectDir, (done, total) => {
            progress.push([done, total]);
        });

        const linked = joinPaths(projectDir, 'node_modules', 'alpha');
        ok(lstatSync(join(linked)).isSymbolicLink());
        strictEqual(rl(join(linked)), toPosixPath(alphaDir));

        // Soft realpath walks install-owned store links — materialize did not write them.
        const realAlpha = realpathSync(join(linked));
        const nested = join(realAlpha, 'node_modules', 'beta');
        ok(lstatSync(nested).isSymbolicLink());
        strictEqual(rl(nested), toPosixPath(betaDir));
        deepStrictEqual(JSON.parse(readFileSync(join(projectDir, 'node_modules', '.cts-node-modules.json'), 'utf8')), ['alpha']);
        // Soft: only project roots counted.
        deepStrictEqual(progress[0], [0, 1]);
        deepStrictEqual(progress[progress.length - 1], [1, 1]);
    });
});

Deno.test('cts linker: soft peer resolution uses install-owned store links', async () => {
    await withPosixTempDir('linker-peer', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const hostDir = seedPkg(cacheDir, 'host', '1.0.0', { 'index.js': 'export {}\n' }, {
            peerDependencies: { 'peer-lib': '^1.0.0' },
        });
        const peerDir = seedPkg(cacheDir, 'peer-lib', '1.2.0', { 'index.js': 'export const peer = 1;\n' });
        mkdirSync(join(hostDir, 'node_modules'), { recursive: true });
        symlinkSync(peerDir, join(hostDir, 'node_modules', 'peer-lib'));
        mkdirSync(join(projectDir), { recursive: true });

        await materializeNodeModules([
            edge(`${projectDir}/<entry>`, 'host', 'npm:host@1.0.0/index.js'),
        ], 'soft', cacheDir, projectDir);

        const realHost = realpathSync(join(projectDir, 'node_modules', 'host'));
        const peerLink = join(realHost, 'node_modules', 'peer-lib');
        ok(lstatSync(peerLink).isSymbolicLink(), 'peer remains install soft link under store');
        strictEqual(rl(peerLink), toPosixPath(peerDir));
        ok(!existsSync(join(projectDir, 'node_modules', 'peer-lib')), 'peer is not a project root');
    });
});

Deno.test('cts linker: hard mode uses virtual store; store read-only', async () => {
    await withPosixTempDir('linker-hard', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const alphaDir = seedPkg(cacheDir, 'alpha', '1.0.0', { 'index.js': 'export const alpha = 1;\n' }, {
            dependencies: { beta: '2.0.0' },
        });
        const betaDir = seedPkg(cacheDir, 'beta', '2.0.0', { 'index.js': 'export const beta = 2;\n' });
        seedPkg(cacheDir, 'old', '9.0.0');
        mkdirSync(join(projectDir, 'node_modules', 'old'), { recursive: true });
        writeFileSync(join(projectDir, 'node_modules', 'old', 'stale.txt'), 'stale\n');
        writeFileSync(join(projectDir, 'node_modules', '.cts-node-modules.json'), JSON.stringify(['old']));
        // Pre-existing store link must not be wiped or rewritten by materialize.
        mkdirSync(join(alphaDir, 'node_modules', 'install-peer'), { recursive: true });
        writeFileSync(join(alphaDir, 'node_modules', 'install-peer', 'package.json'), '{"name":"install-peer"}');
        const storeBefore = existsSync(join(alphaDir, 'node_modules', 'beta'));

        const progress: Array<[number, number]> = [];
        await materializeNodeModules([
            edge(`${projectDir}/<entry>`, 'alpha', 'npm:alpha@1.0.0/index.js'),
        ], 'hard', cacheDir, projectDir, (done, total) => {
            progress.push([done, total]);
        });

        // Project root soft → virtual body (hardlinked once under .cts).
        const rootAlpha = join(projectDir, 'node_modules', 'alpha');
        ok(lstatSync(rootAlpha).isSymbolicLink(), 'project root is soft into virtual store');
        ok(existsSync(join(rootAlpha, 'package.json')));
        strictEqual(readFileSync(join(rootAlpha, 'index.js'), 'utf8'), 'export const alpha = 1;\n');

        const virtAlpha = join(projectDir, 'node_modules', '.cts', 'alpha@1.0.0', 'node_modules', 'alpha');
        const virtBeta = join(projectDir, 'node_modules', '.cts', 'beta@2.0.0', 'node_modules', 'beta');
        ok(existsSync(join(virtAlpha, 'package.json')));
        ok(existsSync(join(virtBeta, 'package.json')));
        // Nested dep is soft sibling under virtual node_modules (pnpm layout).
        const nestedBeta = join(projectDir, 'node_modules', '.cts', 'alpha@1.0.0', 'node_modules', 'beta');
        ok(lstatSync(nestedBeta).isSymbolicLink());
        strictEqual(rl(nestedBeta), toPosixPath(virtBeta));
        strictEqual(
            readFileSync(join(nestedBeta, 'index.js'), 'utf8'),
            'export const beta = 2;\n',
        );
        // Store unchanged: materialize must not create alpha/node_modules/beta there.
        strictEqual(existsSync(join(alphaDir, 'node_modules', 'beta')), storeBefore);
        ok(existsSync(join(alphaDir, 'node_modules', 'install-peer', 'package.json')));
        ok(existsSync(join(betaDir, 'package.json')));
        ok(!existsSync(join(projectDir, 'node_modules', 'old')));
        deepStrictEqual(JSON.parse(readFileSync(join(projectDir, 'node_modules', '.cts-node-modules.json'), 'utf8')), ['alpha']);
        // bodies(alpha,beta)=2 + soft(alpha→beta, root alpha)=2 → total 4.
        ok(progress.length >= 2);
        deepStrictEqual(progress[0], [0, 4]);
        for (const [done, total] of progress) ok(done <= total, `linked ${done}/${total}`);
        deepStrictEqual(progress[progress.length - 1], [4, 4]);
    });
});

Deno.test('cts linker: npm aliases resolve through their install slot', async () => {
    for (const mode of ['soft', 'hard'] as const) {
        await withPosixTempDir(`linker-npm-alias-${mode}`, async root => {
            const cacheDir = joinPaths(root, 'cache');
            const projectDir = joinPaths(root, 'project');
            const realDir = seedPkg(cacheDir, 'real-package', '1.2.3', { 'index.js': 'export {}\n' });
            seedPkg(cacheDir, 'real-package', '1.9.0', { 'index.js': 'export {}\n' });
            const hostDir = seedPkg(cacheDir, 'host-package', '1.0.0', { 'index.js': 'export {}\n' }, {
                dependencies: { alias: 'npm:real-package@^1.0.0' },
            });
            mkdirSync(join(hostDir, 'node_modules'), { recursive: true });
            symlinkSync(realDir, join(hostDir, 'node_modules', 'alias'));
            mkdirSync(join(projectDir), { recursive: true });
            const edges = [edge(
                `${projectDir}/<entry>`,
                'host-package',
                'npm:host-package@1.0.0/index.js',
            )];

            await materializeNodeModules(edges, mode, cacheDir, projectDir);
            ok(existsSync(join(projectDir, 'node_modules', 'host-package')));
            if (mode === 'hard') {
                const aliasLink = join(projectDir, 'node_modules', '.cts', 'host-package@1.0.0',
                    'node_modules', 'alias');
                ok(lstatSync(aliasLink).isSymbolicLink());
                strictEqual(rl(aliasLink), toPosixPath(join(projectDir, 'node_modules', '.cts',
                    'real-package@1.2.3', 'node_modules', 'real-package')));
            }
        });
    }
});

Deno.test('cts linker: hard diamond shares one body (unique packages, soft edges)', async () => {
    // Diamond: a→b, a→c, b→d, c→d. Unique pkgs=4; d body hardlinked once.
    await withPosixTempDir('linker-hard-diamond', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        seedPkg(cacheDir, 'a', '1.0.0', { 'index.js': 'export {}\n' }, {
            dependencies: { b: '1.0.0', c: '1.0.0' },
        });
        seedPkg(cacheDir, 'b', '1.0.0', { 'index.js': 'export {}\n' }, { dependencies: { d: '1.0.0' } });
        seedPkg(cacheDir, 'c', '1.0.0', { 'index.js': 'export {}\n' }, { dependencies: { d: '1.0.0' } });
        seedPkg(cacheDir, 'd', '1.0.0', { 'index.js': 'export const d = 1;\n' });
        mkdirSync(join(projectDir), { recursive: true });

        const progress: Array<[number, number]> = [];
        await materializeNodeModules([
            edge(`${projectDir}/<entry>`, 'a', 'npm:a@1.0.0/index.js'),
        ], 'hard', cacheDir, projectDir, (done, total) => {
            progress.push([done, total]);
        });

        const virtD = join(projectDir, 'node_modules', '.cts', 'd@1.0.0', 'node_modules', 'd');
        ok(existsSync(join(virtD, 'package.json')));
        const dFromB = join(projectDir, 'node_modules', '.cts', 'b@1.0.0', 'node_modules', 'd');
        const dFromC = join(projectDir, 'node_modules', '.cts', 'c@1.0.0', 'node_modules', 'd');
        ok(lstatSync(dFromB).isSymbolicLink());
        ok(lstatSync(dFromC).isSymbolicLink());
        strictEqual(rl(dFromB), toPosixPath(virtD));
        strictEqual(rl(dFromC), toPosixPath(virtD));
        // One shared body: both edges resolve to the same package contents.
        strictEqual(
            readFileSync(join(dFromB, 'index.js'), 'utf8'),
            readFileSync(join(virtD, 'index.js'), 'utf8'),
        );
        // bodies(4) + soft(a→b,a→c,b→d,c→d,root a)=5 → total 9 (not fan-out hard copies).
        deepStrictEqual(progress[0], [0, 9]);
        for (const [done, total] of progress) ok(done <= total, `linked ${done}/${total}`);
        deepStrictEqual(progress[progress.length - 1], [9, 9]);
    });
});

Deno.test('cts linker: hard mode cycle soft-links within virtual store', async () => {
    await withPosixTempDir('linker-hard-cycle', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        seedPkg(cacheDir, 'pkg-a', '1.0.0', { 'index.js': 'export const a = 1;\n' }, {
            dependencies: { 'pkg-b': '1.0.0' },
        });
        const bDir = seedPkg(cacheDir, 'pkg-b', '1.0.0', { 'index.js': 'export const b = 1;\n' }, {
            dependencies: { 'pkg-a': '1.0.0' },
        });
        mkdirSync(join(projectDir), { recursive: true });

        await materializeNodeModules([
            edge(`${projectDir}/<entry>`, 'pkg-a', 'npm:pkg-a@1.0.0/index.js'),
        ], 'hard', cacheDir, projectDir);

        const virtA = join(projectDir, 'node_modules', '.cts', 'pkg-a@1.0.0', 'node_modules', 'pkg-a');
        const virtB = join(projectDir, 'node_modules', '.cts', 'pkg-b@1.0.0', 'node_modules', 'pkg-b');
        ok(existsSync(join(virtA, 'package.json')));
        ok(existsSync(join(virtB, 'package.json')));
        const cycleA = join(projectDir, 'node_modules', '.cts', 'pkg-b@1.0.0', 'node_modules', 'pkg-a');
        ok(lstatSync(cycleA).isSymbolicLink(), 'cycle edge soft-links virtual body');
        strictEqual(rl(cycleA), toPosixPath(virtA));
        // Store never received hard materialize writes for the cycle.
        ok(!existsSync(join(bDir, 'node_modules', 'pkg-a')) || lstatSync(join(bDir, 'node_modules', 'pkg-a')).isSymbolicLink());
    });
});

Deno.test('cts linker: soft mode fails closed when store package is missing', async () => {
    await withPosixTempDir('linker-fail-closed', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        mkdirSync(join(projectDir), { recursive: true });
        await rejects(
            () => materializeNodeModules([
                edge(`${projectDir}/<cache>`, 'ghost', 'npm:ghost@1.0.0/index.js'),
            ], 'soft', cacheDir, projectDir),
            (e: unknown) => {
                ok(e instanceof Error);
                ok(/node_modules materialization failed/.test(e.message), e.message);
                ok(/ghost@1\.0\.0|store package missing/.test(e.message), e.message);
                return true;
            },
        );
        ok(!existsSync(join(projectDir, 'node_modules', 'ghost')));
        ok(!existsSync(join(projectDir, 'node_modules', '.cts-node-modules.json')));
    });
});

Deno.test('cts linker: fails closed when required package.json dep is missing from store', async () => {
    await withPosixTempDir('linker-missing-dep', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const alphaDir = seedPkg(cacheDir, 'alpha', '1.0.0', {}, {
            dependencies: { 'not-in-store': '1.0.0' },
        });
        mkdirSync(join(projectDir), { recursive: true });
        await rejects(
            () => materializeNodeModules([
                edge(`${projectDir}/<cache>`, 'alpha', 'npm:alpha@1.0.0/index.js'),
            ], 'soft', cacheDir, projectDir),
            (e: unknown) => {
                ok(e instanceof Error);
                ok(/node_modules materialization failed/.test(e.message));
                ok(/not-in-store/.test(e.message));
                return true;
            },
        );
        // Materialize must not invent store-side links for the missing dep.
        ok(!existsSync(join(alphaDir, 'node_modules', 'not-in-store')));
    });
});

Deno.test('cts linker: multi-version store keeps install-linked older dep (no retarget)', async () => {
    await withPosixTempDir('linker-multiver', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        // Store has both 1.0.0 and 1.9.0; install already linked the older one.
        const depOld = seedPkg(cacheDir, 'dep', '1.0.0', { 'index.js': 'export const v = 1;\n' });
        const depNew = seedPkg(cacheDir, 'dep', '1.9.0', { 'index.js': 'export const v = 9;\n' });
        const hostDir = seedPkg(cacheDir, 'host', '1.0.0', { 'index.js': 'export {}\n' }, {
            dependencies: { dep: '^1.0.0' },
        });
        // Simulate npm install: host/node_modules/dep → dep@1.0.0 (not 1.9.0).
        mkdirSync(join(hostDir, 'node_modules'), { recursive: true });
        symlinkSync(depOld, join(hostDir, 'node_modules', 'dep'));
        mkdirSync(join(projectDir), { recursive: true });

        await materializeNodeModules([
            edge(`${projectDir}/<entry>`, 'host', 'npm:host@1.0.0/index.js'),
        ], 'soft', cacheDir, projectDir);

        const linked = join(hostDir, 'node_modules', 'dep');
        ok(lstatSync(linked).isSymbolicLink());
        strictEqual(rl(linked), toPosixPath(depOld), 'must not retarget install link to dep@1.9.0');
        ok(rl(linked) !== toPosixPath(depNew));

    });
});

Deno.test('cts linker: hard materialization includes only declared dependencies', async () => {
    await withPosixTempDir('linker-bound', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        // Wide store of siblings that must NOT all link into each other.
        for (let i = 0; i < 20; i++) {
            seedPkg(cacheDir, `sib${i}`, '1.0.0');
        }
        seedPkg(cacheDir, 'rootpkg', '1.0.0', {}, {
            dependencies: { sib0: '1.0.0', sib1: '1.0.0' },
        });
        const edges: Edge[] = [
            edge(`${projectDir}/<entry>`, 'rootpkg', 'npm:rootpkg@1.0.0/index.js'),
        ];
        await materializeNodeModules(edges, 'hard', cacheDir, projectDir);
        const virtualRoot = join(projectDir, 'node_modules', '.cts');
        deepStrictEqual(readdirSync(virtualRoot).sort(), ['rootpkg@1.0.0', 'sib0@1.0.0', 'sib1@1.0.0']);
        deepStrictEqual(readdirSync(join(virtualRoot, 'rootpkg@1.0.0', 'node_modules')).sort(), ['rootpkg', 'sib0', 'sib1']);
        for (const name of ['sib0', 'sib1']) {
            deepStrictEqual(readdirSync(join(virtualRoot, `${name}@1.0.0`, 'node_modules')), [name]);
        }
    });
});

Deno.test('cts linker: materialization observes manifests changed after resolver caching', async () => {
    await withPosixTempDir('linker-fresh-manifest', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const hostDir = seedPkg(cacheDir, 'host', '1.0.0');
        seedPkg(cacheDir, 'dep', '1.0.0');
        const edges: Edge[] = [
            edge(`${projectDir}/<entry>`, 'host', 'npm:host@1.0.0/index.js'),
        ];

        // Resolver metadata is deliberately long-lived; install graph reads are not.
        strictEqual(readPkg(hostDir)?.dependencies, undefined);
        writeFileSync(join(hostDir, 'package.json'), JSON.stringify({
            name: 'host',
            version: '1.0.0',
            dependencies: { dep: '1.0.0' },
        }));

        await materializeNodeModules(edges, 'hard', cacheDir, projectDir);
        ok(existsSync(join(projectDir, 'node_modules', '.cts', 'host@1.0.0', 'node_modules', 'dep', 'package.json')));
    });
});

Deno.test('cts linker: hard incremental skips unchanged body; refreshes on store change; prunes removed', async () => {
    await withPosixTempDir('linker-hard-incr', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        const alphaDir = seedPkg(cacheDir, 'alpha', '1.0.0', { 'index.js': 'export const alpha = 1;\n' }, {
            dependencies: { beta: '2.0.0' },
        });
        seedPkg(cacheDir, 'beta', '2.0.0', { 'index.js': 'export const beta = 2;\n' });
        mkdirSync(join(projectDir), { recursive: true });

        const edges = [
            edge(`${projectDir}/<entry>`, 'alpha', 'npm:alpha@1.0.0/index.js'),
        ];
        await materializeNodeModules(edges, 'hard', cacheDir, projectDir);

        const bodyAlpha = join(projectDir, 'node_modules', '.cts', 'alpha@1.0.0', 'node_modules', 'alpha');
        const bodyBeta = join(projectDir, 'node_modules', '.cts', 'beta@2.0.0', 'node_modules', 'beta');
        const stampAlpha = join(projectDir, 'node_modules', '.cts', 'alpha@1.0.0', '.cts-body-stamp');
        ok(existsSync(join(bodyAlpha, 'index.js')));
        ok(existsSync(stampAlpha));
        const stamp1 = readFileSync(stampAlpha, 'utf8');

        // Marker only lives under the virtual body (not in store). Rebuild does
        // removeIfExists(body) then hardlink from store → marker must vanish.
        // mtime/inode of hardlinked index.js is NOT a skip signal (store file
        // keeps mtime across re-link).
        const marker = join(bodyAlpha, '.cts-skip-marker');
        writeFileSync(marker, 'prove-skip\n');

        // Second run, identical store: must skip body rebuild (marker retained).
        await materializeNodeModules(edges, 'hard', cacheDir, projectDir);
        strictEqual(readFileSync(stampAlpha, 'utf8'), stamp1, 'stamp unchanged on skip');
        ok(existsSync(marker), 'skip must retain body-local marker (rebuild would wipe it)');
        strictEqual(readFileSync(marker, 'utf8'), 'prove-skip\n');
        ok(existsSync(join(bodyBeta, 'package.json')));

        // Store content update: rewrite store package.json so size/mtime fingerprint changes.
        writeFileSync(join(alphaDir, 'package.json'), JSON.stringify({
            name: 'alpha',
            version: '1.0.0',
            dependencies: { beta: '2.0.0' },
            description: 'store-updated',
        }));
        writeFileSync(join(alphaDir, 'index.js'), 'export const alpha = 99;\n');
        await materializeNodeModules(edges, 'hard', cacheDir, projectDir);
        strictEqual(
            readFileSync(join(bodyAlpha, 'index.js'), 'utf8'),
            'export const alpha = 99;\n',
            'store update must refresh virtual body',
        );
        ok(readFileSync(stampAlpha, 'utf8') !== stamp1, 'stamp must change after rebuild');
        ok(!existsSync(marker), 'rebuild must wipe body-local marker (proves not skip)');

        // Graph shrinks to alpha only: drop beta dep and prune virtual beta.
        writeFileSync(join(alphaDir, 'package.json'), JSON.stringify({
            name: 'alpha',
            version: '1.0.0',
        }));
        writeFileSync(join(alphaDir, 'index.js'), 'export const alpha = 1;\n');
        await materializeNodeModules(edges, 'hard', cacheDir, projectDir);
        ok(existsSync(join(bodyAlpha, 'package.json')));
        ok(!existsSync(bodyBeta), 'removed dep must prune virtual package beta');
        ok(!existsSync(join(projectDir, 'node_modules', '.cts', 'beta@2.0.0')));
    });
});

Deno.test('cts linker: empty soft edges do not create a project manifest', async () => {
    await withPosixTempDir('linker-empty-edges', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const projectDir = joinPaths(root, 'project');
        mkdirSync(join(projectDir), { recursive: true });
        await materializeNodeModules([], 'soft', cacheDir, projectDir);
        ok(!existsSync(join(projectDir, 'node_modules', '.cts-node-modules.json')));
    });
});
