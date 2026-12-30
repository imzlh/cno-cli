// @cno-host: false
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const available = command => spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0;
const generators = [
    ...(available('ninja') ? ['Ninja'] : []),
    ...(process.platform !== 'win32' && available('make') ? ['Unix Makefiles'] : []),
];

function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
        encoding: 'utf8', windowsHide: true, timeout: 20_000, ...options,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr + (result.error?.message ?? ''));
    return result.stdout.trim();
}

test('bundle tracks nested Git revisions and archive overrides without rebuilding unchanged inputs', {
    skip: !available('cmake') || !available('git') || !generators.length,
    timeout: 60_000,
}, t => {
    const directory = mkdtempSync(join(tmpdir(), 'cno-bundle-revision-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    for (const generator of generators) {
        const source = join(directory, generator, 'source');
        const build = join(directory, generator, 'build');
        const cno = join(source, 'cno');
        const environment = { ...process.env };
        delete environment.CNO_POLYFILL_REVISION;
        const write = (path, contents) => {
            mkdirSync(dirname(join(source, path)), { recursive: true });
            writeFileSync(join(source, path), contents);
        };
        write('CMakeLists.txt', readFileSync(join(repository, 'CMakeLists.txt'), 'utf8')
            .replace('project(cno-cli LANGUAGES C)', 'project(cno-cli LANGUAGES NONE)'));
        write('cmake/polyfill_revision.cmake', readFileSync(join(repository, 'cmake/polyfill_revision.cmake')));
        write('circu.js/CMakeLists.txt', [
            'add_library(libcjs INTERFACE)',
            'add_executable(cjs-cli IMPORTED GLOBAL)',
            `set_target_properties(cjs-cli PROPERTIES IMPORTED_LOCATION "${process.execPath.replaceAll('\\', '/')}")`,
        ].join('\n'));
        for (const path of ['package.json', 'cts/package.json', 'cts/deps/sucrase/package.json', 'cno/package.json', 'http/package.json']) {
            write(path, '{}\n');
        }
        write('cno/src/bun/_internal/inject.ts', 'export {};\n');
        write('scripts/bundle.mjs', '');
        write('cts/scripts/compiler-revision.mjs', '');
        write('run', [
            "const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');",
            "const { execFileSync } = require('node:child_process');",
            "const revision = (process.env.CNO_POLYFILL_REVISION ?? execFileSync('git', ['-C', 'cno', 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toLowerCase();",
            "mkdirSync('dist', { recursive: true });",
            "appendFileSync('bundles.log', revision + '\\n');",
            "writeFileSync('dist/cno-cli.js', revision + '\\n');",
        ].join('\n'));
        const git = (...args) => run('git', [
            '-C', cno, '-c', 'user.name=CNO fixture', '-c', 'user.email=ci@example.test',
            '-c', 'commit.gpgSign=false', '-c', `core.hooksPath=${join(directory, 'no-hooks')}`, ...args,
        ], { env: environment });
        const commit = message => {
            git('commit', '--allow-empty', '-m', message);
            return git('rev-parse', 'HEAD');
        };
        git('init', '-b', 'main');
        git('add', '.');
        const first = commit('initial');
        const configure = (target, extra = [], env = environment) => run('cmake', [
            '-S', source, '-B', target, '-G', generator, '-DBUILD_TESTING=OFF',
            '-DCMAKE_INSTALL_LIBDIR=lib', `-DPNPM_EXE=${process.execPath}`, `-DCJSC_PATH=${process.execPath}`, ...extra,
        ], { env });
        const bundle = (env = environment, target = build) => run('cmake', [
            '--build', target, '--target', 'cno-cli-bundle',
        ], { env });
        let expectedBuilds = 0;
        const expectBundle = (revision, changed = true, env = environment) => {
            bundle(env);
            if (changed) expectedBuilds++;
            assert.equal(readFileSync(join(source, 'dist/cno-cli.js'), 'utf8').trim(), revision, generator);
            assert.equal(readFileSync(join(source, 'bundles.log'), 'utf8').trim().split('\n').length, expectedBuilds, generator);
        };
        configure(build);
        const stub = join(build, 'cno_cli_blob.c');
        const stubSource = '#include "cno_cli_blob.h"\n';
        assert.equal(readFileSync(stub, 'utf8'), stubSource, generator);
        utimesSync(stub, 1_000_000_000, 1_000_000_000);
        const unchangedMtime = statSync(stub).mtimeMs;
        configure(build);
        assert.equal(statSync(stub).mtimeMs, unchangedMtime, generator);
        rmSync(stub);
        configure(build);
        assert.equal(readFileSync(stub, 'utf8'), stubSource, generator);
        writeFileSync(stub, 'stale include stub\n');
        configure(build);
        assert.equal(readFileSync(stub, 'utf8'), stubSource, generator);
        expectBundle(first);
        expectBundle(first, false);
        const second = commit('symbolic HEAD advances without source changes');
        expectBundle(second);
        git('checkout', '--detach', first);
        expectBundle(first);
        git('checkout', 'main');
        expectBundle(second);
        git('pack-refs', '--all', '--prune');
        expectBundle(second, false);
        const third = commit('packed branch advances');
        expectBundle(third);
        const mainRepo = join(directory, generator, 'git repository');
        renameSync(cno, mainRepo);
        run('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'linked', cno, 'main'], { env: environment });
        expectBundle(third);
        const linked = commit('worktree branch advances');
        expectBundle(linked);
        expectBundle(linked, false);
        rmSync(join(cno, '.git'));
        const archiveEnv = { ...environment, CNO_POLYFILL_REVISION: 'a'.repeat(40) };
        expectBundle(archiveEnv.CNO_POLYFILL_REVISION, true, archiveEnv);
        const overrideEnv = { ...environment, CNO_POLYFILL_REVISION: 'b'.repeat(40) };
        expectBundle(overrideEnv.CNO_POLYFILL_REVISION, true, overrideEnv);
        expectBundle(overrideEnv.CNO_POLYFILL_REVISION, false, overrideEnv);
        const prebuilt = join(source, 'prebuilt.js');
        writeFileSync(prebuilt, 'prebuilt bundle\n');
        const prebuiltBuild = join(directory, generator, 'prebuilt');
        const prebuiltEnv = { ...environment, CNO_POLYFILL_REVISION: 'invalid' };
        configure(prebuiltBuild, [`-DCNO_PREBUILT_BUNDLE=${prebuilt}`], prebuiltEnv);
        bundle(prebuiltEnv, prebuiltBuild);
        assert.equal(existsSync(join(prebuiltBuild, 'cno-polyfill-revision.txt')), false);
        assert.equal(readFileSync(prebuilt, 'utf8'), 'prebuilt bundle\n');
    }
});
