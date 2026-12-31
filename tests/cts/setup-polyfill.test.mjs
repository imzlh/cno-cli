// Run with: node --test tests/cts/setup-polyfill.test.mjs
// Exercise setup's real filesystem transactions with offline GitHub responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const REVISION_A = '0123456789abcdef0123456789abcdef01234567';
const REVISION_B = 'fedcba9876543210fedcba9876543210fedcba98';
const bundledSources = new Map();

async function compile(revision) {
    const key = revision ?? 'source';
    if (!bundledSources.has(key)) {
        bundledSources.set(key, build({
            absWorkingDir: repository,
            entryPoints: ['src/commands/setup.ts', 'src/cli.ts'],
            outdir: 'test-bundle', bundle: true, write: false, format: 'cjs', platform: 'node',
            define: {
                'import.meta.use': '__test_use__',
                ...(revision ? { __CNO_POLYFILL_REVISION__: JSON.stringify(revision) } : {}),
            },
            plugins: [{
                name: 'setup-host',
                setup(plugin) {
                    const exports = {
                        '../../cno/src/main': [],
                        '../../cno/src/webapi/fetch': ['fetchAsync'],
                        '../../cno/src/utils/fs-path': ['ensureDirectorySync'],
                        '../../cno/src/utils/path': ['normalize', 'resolvePath', 'pathParents', 'dirname', 'join', 'toPosixPath'],
                        '../utils/path': ['dirname'],
                        '../../cts/src/utils/log': ['log'],
                        '../../cts/src/utils/misc': ['isRecord'],
                        '../../cts/src/utils/yield': ['yieldEventLoop'],
                        '../env': ['readEnv'],
                    };
                    plugin.onResolve({ filter: /./ }, args => Object.hasOwn(exports, args.path)
                        ? { path: args.path, namespace: 'setup-host' } : undefined);
                    plugin.onLoad({ filter: /./, namespace: 'setup-host' }, args => ({
                        contents: args.path === '../../cno/src/main'
                            ? '__setup_host__.bootstrapWebRuntime();'
                            : exports[args.path].map(name => `export const ${name} = __setup_host__.${name};`).join('\n'),
                    }));
                },
            }],
        }));
    }
    return bundledSources.get(key);
}

async function fixture(t, revision = REVISION_A, root, options = {}) {
    if (!root) {
        root = fs.mkdtempSync(path.join(tmpdir(), 'cno-setup-pin-'));
        t.after(() => {
            assert.equal(path.dirname(root), path.resolve(tmpdir()));
            assert.ok(path.basename(root).startsWith('cno-setup-pin-'));
            fs.rmSync(root, { recursive: true, force: true });
        });
    }
    const cacheDir = path.join(root, 'cache');
    const requests = [];
    const logs = [];
    const errors = [];
    let failDownload = false;
    let failRawPath = options.failRawPath ?? null;
    let failPublishRename = false;
    let failCleanupAfter = null;
    let cleanupMutations = 0;
    let cleanupFaultAfterMutation = false;
    let lockHeld = false;
    let webRuntimeReady = false;
    let webRuntimeBoots = 0;
    const stat = value => ({
        size: value.size, isFile: value.isFile(), isDirectory: value.isDirectory(), isSymbolicLink: value.isSymbolicLink(),
    });
    const native = {
        os: {
            cwd: root, homeDir: root, exePath: options.exePath, platform: options.platform ?? process.platform,
            pid: process.pid, args: ['cno'],
            uname: () => ({ sysname: process.platform === 'win32' ? 'Windows_NT' : 'Linux' }),
        },
        console: {
            log: (...values) => logs.push(values.join(' ')),
            error: (...values) => {
                options.onConsoleError?.(...values);
                errors.push(values.join(' '));
            },
        },
        fs: {
            stat: value => stat(fs.statSync(value)), lstat: value => stat(fs.lstatSync(value)),
            readFile: fs.readFileSync, writeFile: fs.writeFileSync, readdir: fs.readdirSync,
            unlink(value) {
                const cleanupMutation = failCleanupAfter !== null
                    && value.includes(`${path.sep}.setup-publish${path.sep}`);
                if (cleanupMutation && !cleanupFaultAfterMutation && cleanupMutations++ === failCleanupAfter) {
                    failCleanupAfter = null;
                    throw new Error('injected committed cleanup failure');
                }
                fs.unlinkSync(value);
                if (cleanupMutation && cleanupFaultAfterMutation && cleanupMutations++ === failCleanupAfter) {
                    failCleanupAfter = null;
                    throw new Error('injected committed cleanup failure');
                }
            },
            rmdir(value) {
                const cleanupMutation = failCleanupAfter !== null
                    && (value.includes(`${path.sep}.setup-publish${path.sep}`)
                        || value.endsWith(`${path.sep}.setup-publish`));
                if (cleanupMutation && !cleanupFaultAfterMutation && cleanupMutations++ === failCleanupAfter) {
                    failCleanupAfter = null;
                    throw new Error('injected committed cleanup failure');
                }
                fs.rmdirSync(value);
                if (cleanupMutation && cleanupFaultAfterMutation && cleanupMutations++ === failCleanupAfter) {
                    failCleanupAfter = null;
                    throw new Error('injected committed cleanup failure');
                }
            },
            rename(from, to) {
                // Fail only at the live-tree publication seam, not while staging files.
                if (failPublishRename
                    && path.basename(from) === 'bun'
                    && path.basename(path.dirname(from)) === 'next') {
                    failPublishRename = false;
                    throw new Error('injected publish rename failure');
                }
                return fs.renameSync(from, to);
            },
            open: fs.openSync, close: fs.closeSync,
            flock(_fd, operation) {
                if (!options.strictLock) return;
                if (operation === 2) {
                    if (lockHeld) throw new Error('lock contention');
                    lockHeld = true;
                } else if (operation === 8) {
                    lockHeld = false;
                }
            }, LOCK_EX: 2, LOCK_UN: 8,
        },
        engine: { decodeString: value => new TextDecoder().decode(value), encodeString: value => Buffer.from(value) },
        algorithm: { bytesEqual: (actual, expected) => Buffer.from(actual).equals(Buffer.from(expected)) },
        crypto: {
            randomUUID,
            sha256: value => new Uint8Array(createHash('sha256').update(value).digest()),
            createSha256() {
                const hash = createHash('sha256');
                return {
                    update(value) { hash.update(value); },
                    digest() { return new Uint8Array(hash.digest()); },
                };
            },
            hexEncode: value => Buffer.from(value).toString('hex'),
        },
        error: { errno: { ENOENT: 'ENOENT', EEXIST: 'EEXIST' } },
    };
    if (options.darwinVarAlias) {
        const lstat = native.fs.lstat;
        native.fs.lstat = value => value === '/var'
            ? { size: 0, isFile: false, isDirectory: false, isSymbolicLink: true }
            : lstat(value);
    }
    const host = {
        ...path,
        resolvePath: (value, cwd) => path.resolve(cwd, value),
        toPosixPath: value => value.replaceAll('\\', '/'),
        *pathParents(value) {
            if (options.darwinVarAlias) yield '/var';
            const parsed = path.parse(value);
            const relative = value.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
            let current = parsed.root;
            for (const part of relative) {
                current = path.join(current, part);
                yield current;
            }
        },
        ensureDirectorySync: (value, mode) => fs.mkdirSync(value, { recursive: true, mode }),
        isRecord: value => typeof value === 'object' && value !== null && !Array.isArray(value),
        readEnv: () => null,
        log: { debug() {} },
        yieldEventLoop: () => Promise.resolve(),
        bootstrapWebRuntime() {
            options.onBootstrap?.();
            webRuntimeReady = true;
            webRuntimeBoots++;
        },
        async fetchAsync(url) {
            assert.equal(webRuntimeReady, true, 'remote setup must bootstrap Web globals before fetch');
            if (options.fetchDelayMs) await new Promise(resolve => setTimeout(resolve, options.fetchDelayMs));
            requests.push(url);
            if (url.startsWith('https://api.github.com/')) {
                return { ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify({
                    tree: (options.files ?? [
                        'src/node/fs/index.ts', 'src/node/path.ts', 'src/bun/index.ts',
                        'src/bun/sqlite/index.ts', 'src/utils/path.ts', 'src/webapi/ignored.ts',
                    ]).map(path => ({ type: 'blob', path })),
                })) };
            }
            if (options.fetchSource) return options.fetchSource(url);
            const failed = failDownload || (failRawPath !== null && url.endsWith(`/${failRawPath}`));
            return { ok: !failed, status: failed ? 503 : 200, arrayBuffer: async () => Buffer.from(`// ${url}\n`) };
        },
    };
    const output = await compile(revision);
    const modules = Object.fromEntries(output.outputFiles.map(file => {
        const module = { exports: {} };
        runInNewContext(file.text, {
            module, exports: module.exports, __setup_host__: host,
            __test_use__: name => name === 'evbus' ? { get() {}, set() {} } : native[name],
        });
        return [path.basename(file.path, '.js'), module.exports];
    }));
    return {
        ...modules.setup, cli: modules.cli, root, cacheDir, requests, logs, errors,
        webRuntimeBoots: () => webRuntimeBoots,
        flags: { 'cache-dir': cacheDir },
        metadata: () => JSON.parse(fs.readFileSync(path.join(cacheDir, 'node/.cno-setup-ready'), 'utf8')),
        failDownload: () => { failDownload = true; },
        failRaw: file => { failRawPath = file; },
        failPublishRename: () => { failPublishRename = true; },
        failCommittedCleanupAfter: (count, afterMutation = false) => {
            failCleanupAfter = count;
            cleanupMutations = 0;
            cleanupFaultAfterMutation = afterMutation;
        },
    };
}

function writeLocalSources(sourceRoot) {
    for (const relative of ['node/fs/index.ts', 'bun/index.ts', 'bun/sqlite/index.ts', 'utils/path.ts']) {
        const file = path.join(sourceRoot, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '// local');
    }
}

function snapshotPolyfillTree(cacheDir) {
    const snapshot = new Map();
    const visit = (full, relative) => {
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) {
            for (const name of fs.readdirSync(full).sort()) visit(path.join(full, name), path.join(relative, name));
        } else {
            snapshot.set(relative, fs.readFileSync(full));
        }
    };
    for (const name of ['node', 'bun', 'utils']) {
        const full = path.join(cacheDir, name);
        if (fs.existsSync(full)) visit(full, name);
    }
    return snapshot;
}

function assertSameSnapshot(actual, expected) {
    assert.deepEqual([...actual.keys()], [...expected.keys()]);
    for (const [relative, bytes] of expected) assert.deepEqual(actual.get(relative), bytes, relative);
}

function sourceDigest(cacheDir, files) {
    const hash = createHash('sha256');
    for (const relative of files) {
        hash.update(Buffer.from(relative));
        hash.update(Buffer.from([0]));
        hash.update(fs.readFileSync(path.join(cacheDir, relative)));
        hash.update(Buffer.from([0]));
    }
    return hash.digest('hex');
}

function assertNoRemoteTransactionTrees(cacheDir) {
    assert.deepEqual(
        fs.readdirSync(cacheDir).filter(name => name.startsWith('.setup-download-') || name === '.setup-publish'),
        [],
    );
}

function setupProgress() {
    const pending = new Map();
    const completed = [];
    const collapsed = [];
    let clears = 0;
    return {
        pending, completed, collapsed,
        get clears() { return clears; },
        startTask(key, label) {
            assert.equal(pending.has(key), false, 'setup task is already active');
            pending.set(key, label);
        },
        finishTask(key, error, detail) {
            assert.equal(pending.has(key), true, 'setup task was not started');
            completed.push({
                label: pending.get(key), error,
                ...(detail === undefined ? {} : { detail }),
            });
            pending.delete(key);
        },
        collapseRetained(label, detail) { collapsed.push({ label, detail }); },
        clearForOutput() { clears++; },
    };
}

function controlledDownloads(files) {
    const started = [];
    const pending = new Map();
    const arrivals = new Map();
    let draining = false;
    let peak = 0;
    return {
        files, started, pending,
        get peak() { return peak; },
        waitFor(count) {
            return started.length >= count ? Promise.resolve() : new Promise(resolve => arrivals.set(count, resolve));
        },
        fetchSource(url) {
            const gate = Promise.withResolvers();
            pending.set(url, gate);
            started.push(url);
            peak = Math.max(peak, pending.size);
            arrivals.get(started.length)?.();
            return {
                ok: true,
                async arrayBuffer() {
                    try {
                        if (!draining) await gate.promise;
                        return Buffer.from(`// ${url}\n`);
                    } finally {
                        pending.delete(url);
                    }
                },
            };
        },
        drain() {
            draining = true;
            for (const gate of pending.values()) gate.resolve();
        },
    };
}

test('remote setup downloads the tree and all sources at the bundled commit', { timeout: 10000 }, async t => {
    const progress = setupProgress();
    const f = await fixture(t, REVISION_A, undefined, {
        onBootstrap() {
            assert.equal(progress.pending.get('setup:Remote polyfills'), 'Remote polyfills');
            assert.equal(progress.completed.length, 0);
        },
    });
    await f.runSetup(f.flags, progress);
    assert.equal(f.webRuntimeBoots(), 1);
    assert.equal(f.requests[0], `https://api.github.com/repos/imzlh/cno/git/trees/${REVISION_A}?recursive=1`);
    assert.deepEqual(f.requests.slice(1).sort(), [
        'src/node/fs/index.ts', 'src/node/path.ts',
        'src/bun/index.ts', 'src/bun/sqlite/index.ts', 'src/utils/path.ts',
    ].map(file => `https://raw.githubusercontent.com/imzlh/cno/${REVISION_A}/${file}`).sort());
    assert.equal(f.metadata().revision, REVISION_A);
    assert.deepEqual(progress.completed, [{
        label: 'Remote polyfills', error: undefined,
        detail: '5 sources @0123456789ab → …/cache/{node,bun,utils}',
    }]);
    assert.equal(progress.pending.size, 0);
    assert.deepEqual(f.logs, []);
    await f.ensureNodePolyfills(f.cacheDir, progress);
    assert.equal(f.requests.length, 6, 'same CLI reuses the complete installation');
    assert.equal(progress.completed.length, 1, 'ready cache does not restart setup tasks');

    const downloads = controlledDownloads([
        ...f.metadata().files.map(file => `src/${file}`),
        ...Array.from({ length: 12 }, (_, index) => `src/node/extra-${index}.ts`),
    ]);
    const rolling = await fixture(t, REVISION_A, undefined, downloads);
    const running = rolling.runSetup(rolling.flags, setupProgress());
    t.after(async () => { downloads.drain(); await running.catch(() => {}); });
    await downloads.waitFor(8);
    const held = downloads.started[0];
    downloads.pending.get(downloads.started[1]).resolve();
    await downloads.waitFor(9);
    assert.equal(downloads.pending.has(held), true, 'one slow source must not block the next download');
    assert.equal(downloads.peak, 8);
    assert.equal(fs.existsSync(path.join(rolling.cacheDir, 'node/.cno-setup-ready')), false);
    downloads.drain();
    await running;
    const ordered = downloads.files.map(file => file.slice('src/'.length)).sort((left, right) => left.localeCompare(right));
    assert.deepEqual(downloads.started.map(url => url.split('/src/')[1]), ordered);
    assert.equal(downloads.pending.size, 0);
    assert.equal(downloads.peak, 8);
    assert.deepEqual(rolling.metadata().files, ordered);
    assert.equal(rolling.metadata().digest, sourceDigest(rolling.cacheDir, ordered));
    assertNoRemoteTransactionTrees(rolling.cacheDir);

    const before = snapshotPolyfillTree(f.cacheDir);
    const bootstrapError = '';
    const failedProgress = setupProgress();
    const failed = await fixture(t, REVISION_A, f.root, {
        onBootstrap() { throw bootstrapError; },
    });
    await assert.rejects(
        failed.runSetup({ ...failed.flags, 'polyfill-revision': REVISION_B }, failedProgress),
        error => error === bootstrapError,
    );
    assert.equal(failed.requests.length, 0);
    assert.equal(failedProgress.pending.size, 0);
    assert.deepEqual(failedProgress.completed, [{ label: 'Remote polyfills', error: '' }]);
    assert.equal(failedProgress.clears, 1);
    assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), before);
    assertNoRemoteTransactionTrees(f.cacheDir);
});

for (const [name, fail, error, diagnostic] of [
    ['a failed raw download leaves the previous remote tree and marker byte-for-byte intact', f => f.failRaw('src/node/path.ts'), /Some files failed to download/, /FAIL.*node\/path\.ts: HTTP 503/],
    ['a publish rename failure rolls back all live trees and the old marker', f => f.failPublishRename(), /injected publish rename failure/],
]) {
    test(name, { timeout: 10000 }, async t => {
        const f = await fixture(t);
        await f.runSetup(f.flags);
        const before = snapshotPolyfillTree(f.cacheDir);
        const logsBefore = f.logs.length;
        const progress = setupProgress();

        fail(f);
        await assert.rejects(
            f.runSetup({ ...f.flags, 'polyfill-revision': REVISION_B }, progress),
            error,
        );

        assert.equal(progress.pending.size, 0);
        assert.equal(progress.completed.length, 1);
        assert.match(progress.completed[0].error, error);
        assert.ok(progress.clears > 0, 'setup failure clears the progress region for diagnostics');
        assert.deepEqual(f.logs.slice(logsBefore), [], 'failed setup does not print a ready message');
        if (diagnostic) assert.match(f.errors.join('\n'), diagnostic);
        assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), before);
        assertNoRemoteTransactionTrees(f.cacheDir);

        if (diagnostic) {
            for (const [channel, reason] of [['console', undefined], ['console', null], ['reporter', Object.freeze({ failure: 'reporter' })]]) {
                const downloads = controlledDownloads([
                    ...f.metadata().files.map(file => `src/${file}`),
                    ...Array.from({ length: 12 }, (_, index) => `src/node/extra-${index}.ts`),
                ]);
                const diagnosed = Promise.withResolvers();
                let diagnostics = 0;
                const escape = () => {
                    if (diagnostics++ < 2) {
                        diagnosed.resolve();
                        throw diagnostics === 1 ? reason : 'later diagnostic failure';
                    }
                };
                const aborted = await fixture(t, REVISION_A, f.root, {
                    ...downloads, onConsoleError: channel === 'console' ? escape : undefined,
                });
                const abortedProgress = setupProgress();
                if (channel === 'reporter') abortedProgress.clearForOutput = escape;
                let settled = false;
                const running = aborted.runSetup({ ...aborted.flags, 'polyfill-revision': REVISION_B }, abortedProgress);
                const result = running.then(
                    () => { settled = true; return { succeeded: true }; },
                    error => { settled = true; return { error }; },
                );
                t.after(async () => { downloads.drain(); await result; });
                await downloads.waitFor(8);
                downloads.pending.get(downloads.started[0]).reject(new Error('source body failed'));
                await diagnosed.promise;
                downloads.pending.get(downloads.started[1]).reject(new Error('another body failed'));
                assert.equal(downloads.started.length, 8, 'escaping diagnostics stop new claims');
                assert.equal(settled, false, 'started bodies must settle before cleanup');
                assert.equal(fs.readdirSync(f.cacheDir).filter(name => name.startsWith('.setup-download-')).length, 1);
                assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), before);
                downloads.drain();
                const outcome = await result;
                assert.equal(Object.hasOwn(outcome, 'error'), true);
                assert.equal(outcome.error, reason, 'preserve the first thrown value');
                assert.equal(downloads.started.length, 8);
                assert.equal(downloads.pending.size, 0);
                assert.equal(downloads.peak, 8);
                assert.equal(abortedProgress.pending.size, 0);
                assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), before);
                assertNoRemoteTransactionTrees(f.cacheDir);
            }
        }
    });
}

test('a successful remote refresh publishes every source, prunes stale bytecode, and keeps unmanaged files', async t => {
    const f = await fixture(t);
    await f.runSetup(f.flags);

    const stale = path.join(f.cacheDir, 'node', 'stale.ts');
    fs.writeFileSync(stale, '// stale');
    fs.writeFileSync(`${stale}.jsc`, '// stale bytecode');
    fs.writeFileSync(`${stale}.jsc.mt`, '// stale metadata');
    fs.writeFileSync(path.join(f.cacheDir, 'bun', 'stale.ts'), '// stale');
    fs.writeFileSync(path.join(f.cacheDir, 'utils', 'stale.ts.jsc'), '// stale bytecode');
    fs.writeFileSync(path.join(f.cacheDir, 'node', 'fs', 'index.ts.jsc'), '// current bytecode');
    fs.writeFileSync(path.join(f.cacheDir, 'node', 'fs', 'index.ts.jsc.mt'), '// current metadata');
    const unmanaged = path.join(f.cacheDir, 'node', 'keep.data');
    fs.writeFileSync(unmanaged, 'do not remove');
    const unmanagedBytecode = path.join(f.cacheDir, 'utils', 'keep.ts.jsc.mt.extra');
    fs.writeFileSync(unmanagedBytecode, 'not a managed bytecode suffix');
    const emptyDirectory = path.join(f.cacheDir, 'bun', 'empty.ts');
    fs.mkdirSync(emptyDirectory);

    await f.runSetup({ ...f.flags, 'polyfill-revision': REVISION_B });
    const requestsAfterRefresh = f.requests.length;
    const expectedFiles = [
        'bun/index.ts', 'bun/sqlite/index.ts',
        'node/fs/index.ts', 'node/path.ts', 'utils/path.ts',
    ];
    const metadata = f.metadata();
    assert.equal(metadata.version, 3);
    assert.equal(metadata.revision, REVISION_B);
    assert.equal(metadata.bundledRevision, REVISION_A);
    assert.deepEqual(metadata.files, expectedFiles);
    assert.match(metadata.digest, /^[0-9a-f]{64}$/);
    assert.equal(metadata.digest, sourceDigest(f.cacheDir, metadata.files));
    for (const relative of expectedFiles) {
        assert.equal(
            fs.readFileSync(path.join(f.cacheDir, relative), 'utf8'),
            `// https://raw.githubusercontent.com/imzlh/cno/${REVISION_B}/src/${relative}\n`,
        );
    }
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(`${stale}.jsc`), false);
    assert.equal(fs.existsSync(`${stale}.jsc.mt`), false);
    assert.equal(fs.existsSync(path.join(f.cacheDir, 'bun', 'stale.ts')), false);
    assert.equal(fs.existsSync(path.join(f.cacheDir, 'utils', 'stale.ts.jsc')), false);
    assert.equal(fs.existsSync(path.join(f.cacheDir, 'node', 'fs', 'index.ts.jsc')), false);
    assert.equal(fs.existsSync(path.join(f.cacheDir, 'node', 'fs', 'index.ts.jsc.mt')), false);
    assert.equal(fs.readFileSync(unmanaged, 'utf8'), 'do not remove');
    assert.equal(fs.readFileSync(unmanagedBytecode, 'utf8'), 'not a managed bytecode suffix');
    assert.equal(fs.statSync(emptyDirectory).isDirectory(), true);
    assertNoRemoteTransactionTrees(f.cacheDir);

    await f.ensureNodePolyfills(f.cacheDir);
    assert.equal(f.requests.length, requestsAfterRefresh, 'valid v3 digest avoids duplicate requests');
});

test('recovery distinguishes an interrupted prepare from an interrupted publish', async t => {
    for (const name of ['prepare', 'publish']) {
        const f = await fixture(t);
        await f.runSetup(f.flags);
        const before = snapshotPolyfillTree(f.cacheDir);

        // Model SIGKILL by constructing the durable transaction shape that the
        // next setup process must consume.
        const transaction = path.join(f.cacheDir, '.setup-publish');
        if (name === 'prepare') {
            fs.mkdirSync(path.join(transaction, 'next', 'node'), { recursive: true });
            fs.mkdirSync(path.join(transaction, 'backup'), { recursive: true });
            fs.writeFileSync(path.join(transaction, 'state.json'), JSON.stringify({
                version: 1, phase: 'prepared', original: ['node', 'bun', 'utils'],
            }));
        } else {
            fs.mkdirSync(path.join(transaction, 'next'), { recursive: true });
            fs.mkdirSync(path.join(transaction, 'backup'), { recursive: true });
            fs.renameSync(path.join(f.cacheDir, 'node'), path.join(transaction, 'backup', 'node'));
            fs.cpSync(path.join(f.cacheDir, 'bun'), path.join(transaction, 'backup', 'bun'), { recursive: true });
            fs.cpSync(path.join(f.cacheDir, 'utils'), path.join(transaction, 'backup', 'utils'), { recursive: true });
            fs.writeFileSync(path.join(transaction, 'state.json'), JSON.stringify({
                version: 1, phase: 'publishing', original: ['node', 'bun', 'utils'],
            }));
        }
        f.failDownload();
        await assert.rejects(f.runSetup(f.flags), /Some files failed to download/, name);
        assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), before);
        assertNoRemoteTransactionTrees(f.cacheDir);
    }
});

test('recovery keeps a committed live tree when transaction cleanup was interrupted', async t => {
    const f = await fixture(t);
    await f.runSetup(f.flags);
    const live = snapshotPolyfillTree(f.cacheDir);
    const transaction = path.join(f.cacheDir, '.setup-publish');
    fs.mkdirSync(path.join(transaction, 'backup'), { recursive: true });
    fs.mkdirSync(path.join(transaction, 'next'), { recursive: true });
    fs.writeFileSync(path.join(transaction, 'backup', 'partial'), 'old');
    fs.writeFileSync(path.join(transaction, 'next', 'partial'), 'next');
    fs.writeFileSync(path.join(transaction, 'committed'), 'committed\n');

    f.failDownload();
    await assert.rejects(f.runSetup(f.flags), /Some files failed to download/);
    assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), live);
    assertNoRemoteTransactionTrees(f.cacheDir);
});

test('recovery finishes interrupted committed cleanup without rolling back the live tree', async t => {
    const f = await fixture(t);
    await f.runSetup(f.flags);

    f.failCommittedCleanupAfter(12);
    await assert.rejects(
        f.runSetup({ ...f.flags, 'polyfill-revision': REVISION_B }),
        /injected committed cleanup failure/,
    );
    const committedLive = snapshotPolyfillTree(f.cacheDir);
    assert.equal(f.metadata().revision, REVISION_B);
    assert.equal(fs.existsSync(path.join(f.cacheDir, '.setup-publish')), true);

    const requestsBeforeRecovery = f.requests.length;
    await f.ensureNodePolyfills(f.cacheDir);
    assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), committedLive);
    assert.equal(f.requests.length, requestsBeforeRecovery, 'recovery reuses the committed tree offline');
    assertNoRemoteTransactionTrees(f.cacheDir);
});

test('recovery accepts the final committed-marker and transaction-root cleanup boundaries', async t => {
    for (const afterMutation of [false, true]) {
        for (const offset of [0, 1]) {
            const f = await fixture(t);
            await f.runSetup(f.flags);
            const live = snapshotPolyfillTree(f.cacheDir);
            const transaction = path.join(f.cacheDir, '.setup-publish');
            fs.mkdirSync(transaction);
            fs.writeFileSync(path.join(transaction, 'committed'), 'committed\n');

            f.failCommittedCleanupAfter(offset, afterMutation);
            await assert.rejects(f.ensureNodePolyfills(f.cacheDir), /injected committed cleanup failure/);
            const requestsBeforeRecovery = f.requests.length;
            await f.ensureNodePolyfills(f.cacheDir);
            assertSameSnapshot(snapshotPolyfillTree(f.cacheDir), live);
            assert.equal(f.requests.length, requestsBeforeRecovery);
            assertNoRemoteTransactionTrees(f.cacheDir);
        }
    }
});

test('readiness rejects symlinked polyfill directories even with a valid marker', async t => {
    const f = await fixture(t);
    await f.runSetup(f.flags);
    const requestsBefore = f.requests.length;
    const realBun = path.join(f.cacheDir, 'bun-real');
    fs.renameSync(path.join(f.cacheDir, 'bun'), realBun);
    fs.symlinkSync(realBun, path.join(f.cacheDir, 'bun'), process.platform === 'win32' ? 'junction' : 'dir');

    await assert.rejects(f.ensureNodePolyfills(f.cacheDir), /Refusing symlink in setup cache path/);
    assert.equal(f.requests.length, requestsBefore, 'symlink rejection happens before network access');
});

test('setup accepts the fixed macOS /var system alias', async t => {
    const f = await fixture(t, REVISION_A, undefined, { platform: 'darwin', darwinVarAlias: true });
    await f.runSetup(f.flags);
    assert.equal(f.metadata().revision, REVISION_A);
});

test('setup serializes equivalent cache path spellings in one process', async t => {
    const f = await fixture(t, REVISION_A, undefined, { strictLock: true, fetchDelayMs: 5 });
    const alias = `${f.root}/./cache`;
    await Promise.race([
        Promise.all([
            f.runSetup({ ...f.flags, 'cache-dir': alias }),
            f.runSetup(f.flags),
        ]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('setup lock did not serialize')), 2000)),
    ]);
});

test('explicit SHA selects remote setup inside a checkout and remains installed for the same CLI', async t => {
    const f = await fixture(t);
    writeLocalSources(path.join(f.root, 'src'));
    const parsed = f.cli.parseArgv(['setup', '--polyfill-revision', REVISION_B.toUpperCase()]);
    assert.equal(f.cli.unknownFlags(parsed).length, 0);
    assert.equal(f.cli.missingFlagValues(parsed).length, 0);
    await f.runSetup({ ...f.flags, ...parsed.flags });
    assert.ok(f.requests.every(url => url.includes(REVISION_B)));
    assert.equal(f.metadata().revision, REVISION_B);
    await f.ensureNodePolyfills(f.cacheDir);
    assert.equal(f.requests.length, 6);
});

test('branch names, missing SHA values, and URL-like revisions fail before mutating a ready cache', async t => {
    const f = await fixture(t);
    await f.runSetup(f.flags);
    const before = f.metadata();
    for (const value of ['master', 'v1.0.0', '', true, '../master', REVISION_A + '?x=1']) {
        await assert.rejects(f.runSetup({ ...f.flags, 'polyfill-revision': value }), /40-character Git commit SHA/);
    }
    assert.deepEqual(f.metadata(), before);
    assert.equal(f.requests.length, 6);
    assert.deepEqual([...f.cli.missingFlagValues(f.cli.parseArgv(['setup', '--polyfill-revision']))], ['polyfill-revision']);
    assert.deepEqual([...f.cli.unknownFlags(f.cli.parseArgv(['cache', '--polyfill-revision', REVISION_A]))], ['--polyfill-revision']);
});

test('a new bundled revision refreshes an existing remote cache', async t => {
    const previous = await fixture(t);
    await previous.runSetup(previous.flags);
    const next = await fixture(t, REVISION_B, previous.root);
    await next.ensureNodePolyfills(next.cacheDir);
    assert.equal(next.requests.length, 6);
    assert.equal(next.metadata().revision, REVISION_B);
    assert.equal(next.metadata().bundledRevision, REVISION_B);
});

test('legacy readiness markers are refreshed and failed downloads preserve the previous marker', async t => {
    const f = await fixture(t);
    fs.mkdirSync(path.join(f.cacheDir, 'node/fs'), { recursive: true });
    fs.writeFileSync(path.join(f.cacheDir, 'node/fs/index.ts'), '// old');
    fs.writeFileSync(path.join(f.cacheDir, 'node/.cno-setup-ready'), 'ready\n');
    await f.ensureNodePolyfills(f.cacheDir);
    assert.equal(f.requests.length, 6);
    const markerBeforeFailure = fs.readFileSync(path.join(f.cacheDir, 'node/.cno-setup-ready'));
    f.failDownload();
    await assert.rejects(f.runSetup(f.flags), /Some files failed to download/);
    assert.deepEqual(fs.readFileSync(path.join(f.cacheDir, 'node/.cno-setup-ready')), markerBeforeFailure);
    assertNoRemoteTransactionTrees(f.cacheDir);
});

test('local setup finds checkout sources beside the staged executable from an unrelated cwd', async t => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'cno-setup-executable-source-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'unrelated-project');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(cwd, 'src', 'node'), { recursive: true });
    const exePath = path.join(workspace, 'build', 'stage', process.platform === 'win32' ? 'cno.exe' : 'cno');
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.writeFileSync(exePath, 'staged executable placeholder');
    const f = await fixture(t, REVISION_A, cwd, {
        exePath,
    });
    writeLocalSources(path.join(workspace, 'cno', 'src'));
    fs.mkdirSync(path.join(workspace, 'http'));
    fs.writeFileSync(path.join(workspace, 'http', 'package.json'), JSON.stringify({ name: '@cnojs/http', version: '1.2.3' }));
    fs.writeFileSync(path.join(workspace, 'http', 'index.ts'), 'export const local = true;\n');

    const progress = setupProgress();
    await f.runSetup(f.flags, progress);

    assert.equal(f.metadata().source, 'local');
    assert.equal(f.requests.length, 0);
    assert.equal(f.webRuntimeBoots(), 0, 'local setup does not need the Web runtime');
    assert.deepEqual(progress.completed, [
        { label: 'Node', error: undefined, detail: '1 copied, 0 up-to-date, 0 stale removed → …/cache/node' },
        { label: 'Bun', error: undefined, detail: '2 copied, 0 up-to-date, 0 stale removed → …/cache/bun' },
        { label: 'Shared', error: undefined, detail: '1 copied, 0 up-to-date, 0 stale removed → …/cache/utils' },
        { label: 'http store', error: undefined, detail: '2 copied, 0 up-to-date, 0 stale removed → …/@cnojs/http@1.2.3' },
    ]);
    assert.deepEqual(progress.collapsed, [{
        label: 'Polyfills',
        detail: '4 phases, 6 copied, 0 up-to-date, 0 stale removed → …/cache',
    }]);
    assert.equal(progress.pending.size, 0);
    assert.deepEqual(f.logs, []);
    assert.equal(fs.readFileSync(path.join(f.cacheDir, 'npm', '@cnojs/http@1.2.3', 'index.ts'), 'utf8'),
        'export const local = true;\n');
});

test('source-mode setup keeps local installs and requires an explicit commit for remote downloads', async t => {
    const f = await fixture(t, null);
    await assert.rejects(f.runSetup(f.flags), /40-character Git commit SHA/);
    assert.equal(f.requests.length, 0);
    writeLocalSources(path.join(f.root, 'src'));
    await f.runSetup(f.flags);
    assert.equal(f.metadata().source, 'local');
    assert.equal(f.requests.length, 0);
    await f.runSetup({ ...f.flags, 'polyfill-revision': REVISION_A });
    assert.equal(f.metadata().revision, REVISION_A);
    assert.equal(f.requests.length, 6);
});
