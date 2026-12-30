import { ensureDirectorySync } from '../../cno/src/utils/fs-path';
import { normalize, resolvePath, pathParents, dirname, join, toPosixPath } from '../../cno/src/utils/path';
import { hasExpectedContent } from '../../cts/src/pack/integrity';
import { log } from '../../cts/src/utils/log';
import { isRecord } from '../../cts/src/utils/misc';
import { yieldEventLoop } from '../../cts/src/utils/yield';
import { readEnv } from '../env';
import { bundledPolyfillRevision, requirePolyfillRevision } from '../polyfill-version';

const os = import.meta.use('os');
const console = import.meta.use('console');
const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');
const sysError = import.meta.use('error');

type GitHubTreeNode = { path: string; type: string };

type FetchAsync = typeof import('../../cno/src/webapi/fetch').fetchAsync;

export interface SetupReporter {
    startTask(key: string, label: string, retainFinished?: boolean): void;
    finishTask(key: string, error?: string, detail?: string): void;
    collapseRetained?(label: string, detail: string): void;
    clearForOutput(): void;
}

async function loadRemoteFetch(): Promise<FetchAsync> {
    await import('../../cno/src/main');
    return (await import('../../cno/src/webapi/fetch')).fetchAsync;
}

async function setupTask<T>(
    reporter: SetupReporter | null | undefined,
    label: string,
    run: () => T | Promise<T>,
    describe?: (result: T) => string,
): Promise<T> {
    const key = `setup:${label}`;
    reporter?.startTask(key, label, true);
    try {
        if (reporter) await yieldEventLoop();
        const result = await run();
        reporter?.finishTask(key, undefined, describe?.(result));
        return result;
    } catch (error) {
        reporter?.finishTask(key, error instanceof Error ? error.message : String(error));
        reporter?.clearForOutput();
        throw error;
    }
}

function hasErrorCode(value: unknown, name: CModuleError.ErrnoName): boolean {
    if (!isRecord(value)) return false;
    const code = value.code;
    return code === name || typeof code === 'number' && code === sysError.errno[name];
}

function symlinkRefused(path: string): Error {
    return new Error(`Refusing symlink in setup cache path: ${path}`);
}

function isDarwinSystemAlias(path: string): boolean {
    return (os.platform === 'darwin' || os.platform === 'macos')
        && (path === '/var' || path === '/tmp' || path === '/etc');
}

function assertNoSymlinkPath(path: string): CModuleFS.Stats | undefined {
    let stat: CModuleFS.Stats | undefined;
    for (const current of pathParents(path)) {
        stat = lstatIfPresent(current);
        if (!stat) return undefined;
        if (stat.isSymbolicLink && !isDarwinSystemAlias(current)) {
            throw symlinkRefused(current);
        }
    }
    return stat;
}

function assertNoSymlinksInTree(path: string): void {
    const stat = lstatIfPresent(path);
    if (!stat) return;
    if (stat.isSymbolicLink) throw symlinkRefused(path);
    if (!stat.isDirectory) return;
    for (const name of fs.readdir(path)) {
        assertNoSymlinksInTree(join(path, name));
    }
}

function unlinkIfPresent(path: string): boolean {
    try {
        fs.unlink(path);
        return true;
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) return false;
        throw error;
    }
}

function lstatIfPresent(path: string): CModuleFS.Stats | undefined {
    try {
        return fs.lstat(path);
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) return undefined;
        throw error;
    }
}

function removeTree(path: string): void {
    const stat = lstatIfPresent(path);
    if (!stat) return;
    if (stat.isDirectory && !stat.isSymbolicLink) {
        for (const name of fs.readdir(path)) removeTree(join(path, name));
        fs.rmdir(path);
        return;
    }
    fs.unlink(path);
}

function copyTree(src: string, dst: string): void {
    const stat = lstatIfPresent(src);
    if (!stat) {
        ensureDirectorySync(dst, 0o755);
        return;
    }
    if (stat.isSymbolicLink) throw symlinkRefused(src);
    if (!stat.isDirectory) throw new Error(`Setup cache tree is not a directory: ${src}`);
    ensureDirectorySync(dst, 0o755);
    for (const name of fs.readdir(src)) {
        const source = join(src, name);
        const target = join(dst, name);
        const entry = fs.lstat(source);
        if (entry.isSymbolicLink) throw symlinkRefused(source);
        if (entry.isDirectory) {
            copyTree(source, target);
        } else if (entry.isFile) {
            fs.writeFile(target, fs.readFile(source));
        } else {
            throw new Error(`Unsupported file in setup cache tree: ${source}`);
        }
    }
}

function clearSourceBytecode(path: string): void {
    unlinkIfPresent(path + '.jsc');
    unlinkIfPresent(path + '.jsc.mt');
}

function parseGitHubTreeResponse(raw: string): GitHubTreeNode[] {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error('GitHub tree response is not an object');
    const rawTree = parsed.tree;
    const tree = Array.isArray(rawTree)
        ? rawTree.filter((item): item is GitHubTreeNode =>
            isRecord(item) && typeof item.path === 'string' && typeof item.type === 'string')
        : undefined;
    const truncated = parsed.truncated === true;
    const message = typeof parsed.message === 'string' ? parsed.message : undefined;
    if (message) throw new Error(`GitHub API: ${message}`);
    if (!tree || truncated) throw new Error('GitHub tree truncated or missing');
    return tree;
}

const HOME = os.homeDir || ((os.platform === 'windows' || os.platform === 'win32') ? (readEnv('USERPROFILE') || '') : (readEnv('HOME') || '/root'));

function resolveCacheDir(flags: Record<string, string | boolean>): string {
    const flag = flags['cache-dir'] || flags['cacheDir'];
    const raw = typeof flag === 'string' && flag
        ? flag
        : (readEnv('CTS_CACHE_DIR') || join(HOME, '.cts'));
    const resolved = resolvePath(raw, os.cwd);
    if (resolved.length > 1 && !/^[A-Za-z]:[\\/]$/.test(resolved)) {
        return resolved.replace(/[\\/]+$/, '');
    }
    return resolved;
}

const setupLockQueue = new Map<string, Promise<void>>();

async function withSetupLock<T>(cacheDir: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = setupLockQueue.get(cacheDir);
    const { promise: turn, resolve: release } = Promise.withResolvers<void>();
    setupLockQueue.set(cacheDir, turn);
    if (previous) await previous;

    try {
        assertNoSymlinkPath(cacheDir);
        ensureDirectorySync(cacheDir, 0o755);
        const path = join(cacheDir, '.setup.lock');
        assertNoSymlinkPath(path);
        let fd: number;
        try {
            fd = fs.open(path, 'wx', 0o600);
        } catch (error) {
            if (!hasErrorCode(error, 'EEXIST')) throw error;
            assertNoSymlinkPath(path);
            fd = fs.open(path, 'r+');
        }
        try {
            fs.flock(fd, fs.LOCK_EX);
            try {
                cleanupRemoteDownloads(cacheDir);
                recoverRemotePublish(cacheDir);
                return await fn();
            } finally {
                fs.flock(fd, fs.LOCK_UN);
            }
        } finally {
            fs.close(fd);
        }
    } finally {
        release();
        if (setupLockQueue.get(cacheDir) === turn) setupLockQueue.delete(cacheDir);
    }
}

function commitFileTransaction(dst: string, bytes: Uint8Array): void {
    const parent = dirname(dst);
    if (!assertNoSymlinkPath(parent)?.isDirectory) {
        ensureDirectorySync(parent, 0o755);
        assertNoSymlinkPath(parent);
    }
    const target = lstatIfPresent(dst);
    if (target?.isSymbolicLink) throw symlinkRefused(dst);
    if (target?.isDirectory) throw new Error(`Cannot replace directory with file: ${dst}`);
    const temp = `${dst}.tmp-${crypto.randomUUID()}`;
    let written = false;
    try {
        fs.writeFile(temp, bytes);
        written = true;
        fs.rename(temp, dst);
    } catch (error) {
        try { fs.unlink(temp); } catch {}
        if (!written || !hasExpectedContent(dst, bytes)) throw error;
    }
}

function walkManagedSourceFiles(
    dir: string,
    managed: RegExp,
    skipDirectories?: ReadonlySet<string>,
): string[] {
    const out: string[] = [];
    const visit = (currentDir: string, prefix: string): void => {
        for (const name of fs.readdir(currentDir).sort()) {
            const full = join(currentDir, name);
            const rel = prefix ? join(prefix, name) : name;
            const stat = fs.lstat(full);
            if (stat.isSymbolicLink) continue;
            if (stat.isDirectory) {
                if (!skipDirectories?.has(name)) visit(full, rel);
            } else if (stat.isFile && managed.test(rel)) {
                out.push(rel);
            }
        }
    };
    visit(dir, '');
    return out;
}

function pruneStaleManagedFiles(
    dstBase: string,
    sourceFiles: readonly string[],
    managed: RegExp,
): number {
    const expected = new Set(sourceFiles.map(toPosixPath));
    let count = 0;
    const visit = (dir: string, prefix = ''): void => {
        for (const name of fs.readdir(dir)) {
            const full = join(dir, name);
            const rel = prefix ? join(prefix, name) : name;
            const key = toPosixPath(rel);
            const source = key.replace(/\.jsc(?:\.mt)?$/, '');
            try {
                const st = fs.lstat(full);
                if (st.isSymbolicLink) throw symlinkRefused(full);
                if (st.isDirectory) {
                    visit(full, rel);
                } else if (st.isFile && managed.test(source) && !expected.has(source)) {
                    if (unlinkIfPresent(full)) count++;
                }
            } catch (error) {
                if (hasErrorCode(error, 'ENOENT')) continue;
                throw error;
            }
        }
    };
    visit(dstBase);
    return count;
}

const POLYFILL_SOURCE = /[.]ts$/;
const HTTP_SOURCE = /[.](?:ts|js|json)$/;
const HTTP_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build']);

interface LocalPolyfillSource {
    root: string;
    node: string;
    bun: string | null;
    utils: string | null;
}

function findLocalPolyfillSource(start: string): LocalPolyfillSource | null {
    let dir = normalize(start);

    while (dir) {
        for (const rel of ['src', 'cno/src']) {
            const root = join(dir, rel);
            const candidate = join(root, 'node');
            try {
                if (fs.stat(candidate).isDirectory) {
                    const bun = join(root, 'bun');
                    const utils = join(root, 'utils');
                    let hasBun = false;
                    let hasUtils = false;
                    try { hasBun = fs.stat(bun).isDirectory; } catch {}
                    try { hasUtils = fs.stat(utils).isDirectory; } catch {}
                    return {
                        root,
                        node: candidate,
                        bun: hasBun ? bun : null,
                        utils: hasUtils ? utils : null,
                    };
                }
            } catch (error) {
                if (!hasErrorCode(error, 'ENOENT') && !hasErrorCode(error, 'ENOTDIR')) throw error;
            }
        }

        const up = dirname(dir);
        if (up === dir || up === '.') break;
        dir = up;
    }
    return null;
}

function findRuntimePolyfillSource(): LocalPolyfillSource | null {
    const fromCwd = findLocalPolyfillSource(os.cwd);
    if (fromCwd?.bun && fromCwd.utils) return fromCwd;

    const executable = typeof os.exePath === 'string' ? os.exePath.replace(/ \(deleted\)$/, '') : '';
    if (!executable) return fromCwd;
    const fromExecutable = findLocalPolyfillSource(dirname(executable));
    if (fromExecutable?.bun && fromExecutable.utils) return fromExecutable;
    return fromCwd;
}

function findLocalHttpPackage(sourceRoot: string): { dir: string; version: string } | null {
    for (const relative of ['../../http', '../http', '../../../http']) {
        const dir = join(sourceRoot, relative);
        try {
            const raw = engine.decodeString(fs.readFile(join(dir, 'package.json')));
            const pkg = JSON.parse(raw) as { name?: string; version?: string };
            if (pkg.name === '@cnojs/http') {
                return {
                    dir,
                    version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '1.0.0',
                };
            }
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) continue;
            throw new Error(`Cannot read local @cnojs/http package at ${dir}: ${error}`);
        }
    }
    return null;
}

interface InstallCounts {
    copied: number;
    upToDate: number;
    stale: number;
}

function formatCounts(counts: InstallCounts): string {
    return `${counts.copied} copied, ${counts.upToDate} up-to-date, ${counts.stale} stale removed`;
}

function shortCachePath(path: string, depth = 1): string {
    return toPosixPath(path).split('/').filter(Boolean).slice(-depth).join('/') || path;
}

function installLocalTree(srcBase: string, dstBase: string, http: boolean): InstallCounts {
    const managed = http ? HTTP_SOURCE : POLYFILL_SOURCE;
    const files = walkManagedSourceFiles(srcBase, managed, http ? HTTP_SKIP_DIRS : undefined);
    if (!files.length) throw new Error(http ? `@cnojs/http: no files under ${srcBase}` : `No .ts files found in ${srcBase}`);

    let copied = 0;
    for (const rel of files) {
        const dst = join(dstBase, rel);
        const bytes = new Uint8Array(fs.readFile(join(srcBase, rel)));
        if (hasExpectedContent(dst, bytes)) continue;
        commitFileTransaction(dst, bytes);
        clearSourceBytecode(dst);
        log.debug('setup', () => `  COPY  ${rel}`);
        copied++;
    }
    const stale = pruneStaleManagedFiles(dstBase, files, managed);
    return { copied, upToDate: files.length - copied, stale };
}

async function installLocalSources(source: LocalPolyfillSource, cacheDir: string, reporter?: SetupReporter | null): Promise<string> {
    unlinkIfPresent(nodePolyfillMarker(cacheDir));
    const { node, bun, utils } = source;
    if (!bun) throw new Error(`No Bun polyfill sources found beside ${node}`);
    if (!utils) throw new Error(`No shared polyfill sources found beside ${node}`);
    log.debug('setup', () => `Installing from local source: ${source.root}`);

    const total = { copied: 0, upToDate: 0, stale: 0 };
    let phases = 0;
    const sync = async (label: string, src: string, dst: string, httpVersion?: string) => {
        const counts = await setupTask(reporter, label, () => installLocalTree(src, dst, httpVersion !== undefined),
            result => `${formatCounts(result)} → …/${shortCachePath(dst, 2)}`);
        if (reporter === undefined) {
            if (httpVersion) console.log(`@cnojs/http@${httpVersion} store: ${formatCounts(counts)} → ${dst}`);
            else console.log(`${label} polyfills: ${formatCounts(counts)}`);
        }
        total.copied += counts.copied;
        total.upToDate += counts.upToDate;
        total.stale += counts.stale;
        phases++;
    };
    await sync('Node', node, join(cacheDir, 'node'));
    await sync('Bun', bun, join(cacheDir, 'bun'));
    await sync('Shared', utils, join(cacheDir, 'utils'));
    const http = findLocalHttpPackage(source.root);
    if (http) {
        const dst = join(cacheDir, 'npm', `@cnojs/http@${http.version}`);
        assertNoSymlinkPath(dst);
        ensureDirectorySync(dst, 0o755);
        await sync('http store', http.dir, dst, http.version);
    }
    writeNodePolyfillMarker(cacheDir, null);
    return `${phases} phases, ${formatCounts(total)} → …/${shortCachePath(cacheDir)}`;
}

interface RemoteInstall {
    stageRoot: string;
    files: string[];
    digest: string;
}

function sourceTreeDigest(root: string, files: readonly string[]): string {
    const hash = crypto.createSha256();
    const separator = new Uint8Array([0]);
    for (const relativeSource of files) {
        const path = engine.encodeString(relativeSource);
        const body = new Uint8Array(fs.readFile(join(root, relativeSource)));
        hash.update(path);
        hash.update(separator);
        hash.update(body);
        hash.update(separator);
    }
    return crypto.hexEncode(hash.digest());
}

function validateRemoteSourcePath(path: string): boolean {
    if (!/^(?:node|bun|utils)\/.+\.ts$/.test(path)) return false;
    const segments = path.split('/');
    return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

async function installRemote(cacheDir: string, revision: string, fetchAsync: FetchAsync, reporter?: SetupReporter | null): Promise<RemoteInstall> {
    const githubBase = `https://raw.githubusercontent.com/imzlh/cno/${revision}`;
    const githubTree = `https://api.github.com/repos/imzlh/cno/git/trees/${revision}?recursive=1`;
    log.debug('oxc', () => 'Fetching file list from GitHub...');
    const treeResp = await fetchAsync(githubTree);
    if (!treeResp.ok) throw new Error(`GitHub API error: ${treeResp.status}`);
    const treeJson = engine.decodeString(await treeResp.arrayBuffer());
    const tree = parseGitHubTreeResponse(treeJson);

    const polyfillFiles = tree.filter(n =>
        n.type === 'blob'
        && n.path.startsWith('src/')
        && validateRemoteSourcePath(n.path.slice('src/'.length)));
    if (!polyfillFiles.some(entry => entry.path.startsWith('src/node/'))
        || !polyfillFiles.some(entry => entry.path === 'src/bun/index.ts')
        || !polyfillFiles.some(entry => entry.path === 'src/bun/sqlite/index.ts')
        || !polyfillFiles.some(entry => entry.path === 'src/utils/path.ts')) {
        throw new Error('GitHub tree is missing required Node, Bun, or shared polyfill sources');
    }
    polyfillFiles.sort((left, right) => left.path.localeCompare(right.path));
    const files = polyfillFiles.map(entry => entry.path.slice('src/'.length));
    log.debug('oxc', () => `Found ${files.length} polyfill files, downloading with 8 concurrent workers...`);

    const stageRoot = join(cacheDir, `${SETUP_DOWNLOAD_PREFIX}${revision}-${crypto.randomUUID()}`);
    assertNoSymlinkPath(stageRoot);
    ensureDirectorySync(stageRoot, 0o755);
    let ok = 0, fail = 0;
    try {
        let next = 0;
        let failure: { error: unknown } | undefined;
        const worker = async () => {
            try {
                while (!failure && next < files.length) {
                    const relativeSource = files[next++]!;
                    const dst = join(stageRoot, relativeSource);
                    try {
                        log.debug('oxc', () => `  GET   ${relativeSource}`);
                        const response = await fetchAsync(githubBase + '/src/' + relativeSource);
                        if (!response.ok) {
                            throw new Error(`HTTP ${response.status}`);
                        }
                        const bytes = new Uint8Array(await response.arrayBuffer());
                        if (bytes.byteLength === 0) {
                            throw new Error('empty response body');
                        }
                        commitFileTransaction(dst, bytes);
                        ok++;
                    } catch (e) {
                        reporter?.clearForOutput();
                        console.error(`  FAIL  ${relativeSource}: ${e instanceof Error ? e.message : e}`);
                        fail++;
                    }
                }
            } catch (error) {
                failure ??= { error };
            }
        };
        await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
        if (failure) throw failure.error;
        log.debug('oxc', () => `\nRemote install: ${ok} downloaded, ${fail} failed`);
        if (fail > 0) throw new Error('Some files failed to download');
        return { stageRoot, files, digest: sourceTreeDigest(stageRoot, files) };
    } catch (error) {
        try {
            removeTree(stageRoot);
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Remote setup failed and its staging tree could not be removed');
        }
        throw error;
    }
}

const SETUP_PUBLISH_DIR = '.setup-publish';
const SETUP_DOWNLOAD_PREFIX = '.setup-download-';
const SETUP_PUBLISH_STATE = 'state.json';
const SETUP_PUBLISH_COMMITTED = 'committed';
const POLYFILL_TREE_NAMES = ['node', 'bun', 'utils'] as const;

interface PublishState {
    version: 1;
    phase: 'prepared' | 'publishing';
    original: string[];
}

function writePublishState(transactionRoot: string, state: PublishState): void {
    commitFileTransaction(
        join(transactionRoot, SETUP_PUBLISH_STATE),
        engine.encodeString(JSON.stringify(state) + '\n'),
    );
}

function readPublishState(transactionRoot: string): PublishState {
    let value: unknown;
    try {
        value = JSON.parse(engine.decodeString(fs.readFile(join(transactionRoot, SETUP_PUBLISH_STATE))));
    } catch (error) {
        throw new Error(`Cannot recover incomplete setup publication: ${error}`);
    }
    if (!isRecord(value)
        || value.version !== 1
        || (value.phase !== 'prepared' && value.phase !== 'publishing')
        || !Array.isArray(value.original)
        || value.original.some(name => typeof name !== 'string'
            || !(POLYFILL_TREE_NAMES as readonly string[]).includes(name))
        || new Set(value.original).size !== value.original.length) {
        throw new Error('Cannot recover incomplete setup publication: invalid transaction state');
    }
    return value as unknown as PublishState;
}

function cleanupRemoteDownloads(cacheDir: string): void {
    for (const name of fs.readdir(cacheDir)) {
        if (!name.startsWith(SETUP_DOWNLOAD_PREFIX)) continue;
        const path = join(cacheDir, name);
        assertNoSymlinksInTree(path);
        removeTree(path);
    }
}

function recoverRemotePublish(cacheDir: string): void {
    const transactionRoot = join(cacheDir, SETUP_PUBLISH_DIR);
    if (!lstatIfPresent(transactionRoot)) return;
    assertNoSymlinkPath(transactionRoot);
    assertNoSymlinksInTree(transactionRoot);
    if (lstatIfPresent(join(transactionRoot, SETUP_PUBLISH_COMMITTED))) {
        cleanupCommittedPublish(transactionRoot);
        return;
    }
    const statePath = join(transactionRoot, SETUP_PUBLISH_STATE);
    if (!lstatIfPresent(statePath)) {
        // Publication cannot start before the publishing state is durable. An
        // unmarked tree is either an interrupted prepare or finished cleanup.
        removeTree(transactionRoot);
        return;
    }
    const state = readPublishState(transactionRoot);
    const backupRoot = join(transactionRoot, 'backup');
    const nextRoot = join(transactionRoot, 'next');
    if (state.phase === 'prepared') {
        removeTree(transactionRoot);
        return;
    }
    const original = new Set(state.original);
    for (const name of POLYFILL_TREE_NAMES) {
        const backup = join(backupRoot, name);
        const live = join(cacheDir, name);
        const next = join(nextRoot, name);
        if (original.has(name)) {
            if (lstatIfPresent(backup)) {
                removeTree(live);
                fs.rename(backup, live);
            } else if (!lstatIfPresent(live)) {
                throw new Error(`Cannot recover incomplete setup publication: missing backup for ${name}`);
            }
        } else if (!lstatIfPresent(next)) {
            // This live tree did not exist before publication and was already
            // moved out of `next` when the process stopped.
            removeTree(live);
        }
    }
    removeTree(transactionRoot);
}

function cleanupCommittedPublish(transactionRoot: string): void {
    const committed = join(transactionRoot, SETUP_PUBLISH_COMMITTED);
    for (const name of fs.readdir(transactionRoot)) {
        if (name !== SETUP_PUBLISH_COMMITTED) removeTree(join(transactionRoot, name));
    }
    // Keep the commit decision durable until every other transaction entry is
    // gone. If the final rmdir is interrupted, recovery can discard the empty
    // unmarked directory without touching the published live trees.
    fs.unlink(committed);
    fs.rmdir(transactionRoot);
}

function publishRemoteInstall(cacheDir: string, revision: string, install: RemoteInstall): void {
    const transactionRoot = join(cacheDir, SETUP_PUBLISH_DIR);
    const nextRoot = join(transactionRoot, 'next');
    const backupRoot = join(transactionRoot, 'backup');
    const names = POLYFILL_TREE_NAMES;
    const movedLive: string[] = [];
    const published: string[] = [];
    let rollbackComplete = true;

    assertNoSymlinkPath(transactionRoot);
    ensureDirectorySync(nextRoot, 0o755);
    ensureDirectorySync(backupRoot, 0o755);
    writePublishState(transactionRoot, {
        version: 1,
        phase: 'prepared',
        original: names.filter(name => lstatIfPresent(join(cacheDir, name))),
    });
    try {
        for (const name of names) copyTree(join(cacheDir, name), join(nextRoot, name));
        for (const relativeSource of install.files) {
            const dst = join(nextRoot, relativeSource);
            commitFileTransaction(dst, new Uint8Array(fs.readFile(join(install.stageRoot, relativeSource))));
            clearSourceBytecode(dst);
        }
        for (const name of names) {
            const prefix = `${name}/`;
            const files = install.files
                .filter(path => path.startsWith(prefix))
                .map(path => path.slice(prefix.length));
            pruneStaleManagedFiles(join(nextRoot, name), files, POLYFILL_SOURCE);
        }
        writeNodePolyfillMarker(nextRoot, revision, install.files, install.digest);

        try {
            rollbackComplete = false;
            writePublishState(transactionRoot, {
                version: 1,
                phase: 'publishing',
                original: names.filter(name => lstatIfPresent(join(cacheDir, name))),
            });
            for (const name of names) {
                const live = join(cacheDir, name);
                if (!lstatIfPresent(live)) continue;
                fs.rename(live, join(backupRoot, name));
                movedLive.push(name);
            }
            for (const name of names) {
                fs.rename(join(nextRoot, name), join(cacheDir, name));
                published.push(name);
            }
            commitFileTransaction(
                join(transactionRoot, SETUP_PUBLISH_COMMITTED),
                engine.encodeString('committed\n'),
            );
        } catch (commitError) {
            const rollbackErrors: unknown[] = [];
            for (let i = published.length - 1; i >= 0; i--) {
                const name = published[i]!;
                try { removeTree(join(cacheDir, name)); } catch (error) { rollbackErrors.push(error); }
            }
            for (let i = movedLive.length - 1; i >= 0; i--) {
                const name = movedLive[i]!;
                try { fs.rename(join(backupRoot, name), join(cacheDir, name)); } catch (error) { rollbackErrors.push(error); }
            }
            rollbackComplete = rollbackErrors.length === 0;
            if (rollbackErrors.length > 0) {
                throw new AggregateError([commitError, ...rollbackErrors], 'Failed to publish setup sources and restore the previous tree');
            }
            throw commitError;
        }
        rollbackComplete = true;
    } finally {
        if (rollbackComplete) {
            if (lstatIfPresent(join(transactionRoot, SETUP_PUBLISH_COMMITTED))) {
                cleanupCommittedPublish(transactionRoot);
            } else {
                removeTree(transactionRoot);
            }
        }
        removeTree(install.stageRoot);
    }
}

// Written only after a complete setup pass. The legacy fs/index.ts probe can
// exist after a failed copy, so it is insufficient as a completion signal.
const NODE_POLYFILL_MARKER = '.cno-setup-ready';

function nodePolyfillMarker(cacheDir: string): string {
    return join(cacheDir, 'node', NODE_POLYFILL_MARKER);
}

function writeNodePolyfillMarker(cacheDir: string, revision: string | null, files?: readonly string[], digest?: string): void {
    const metadata = {
        version: 3,
        source: revision === null ? 'local' : 'github',
        revision,
        bundledRevision: bundledPolyfillRevision,
        ...(files ? { files: [...files], digest } : {}),
    };
    commitFileTransaction(nodePolyfillMarker(cacheDir), engine.encodeString(JSON.stringify(metadata) + '\n'));
}

function nodePolyfillsPresent(cacheDir: string): boolean {
    try {
        assertNoSymlinkPath(cacheDir);
        if (lstatIfPresent(join(cacheDir, SETUP_PUBLISH_DIR))) return false;
        const marker = nodePolyfillMarker(cacheDir);
        if (!assertNoSymlinkPath(marker)?.isFile) return false;
        const metadata: unknown = JSON.parse(engine.decodeString(fs.readFile(marker)));
        if (!(isRecord(metadata)
            && metadata.version === 3
            && metadata.bundledRevision === bundledPolyfillRevision
            && (metadata.source === 'local' || (
                metadata.source === 'github'
                && typeof metadata.revision === 'string'
                && /^[0-9a-f]{40}$/.test(metadata.revision)
                && Array.isArray(metadata.files)
                && metadata.files.every(path => typeof path === 'string')
                && typeof metadata.digest === 'string'
                && /^[0-9a-f]{64}$/.test(metadata.digest)
            ))
            && assertNoSymlinkPath(join(cacheDir, 'node', 'fs', 'index.ts'))?.isFile
            && assertNoSymlinkPath(join(cacheDir, 'bun', 'index.ts'))?.isFile
            && assertNoSymlinkPath(join(cacheDir, 'bun', 'sqlite', 'index.ts'))?.isFile
            && assertNoSymlinkPath(join(cacheDir, 'utils', 'path.ts'))?.isFile)) return false;
        if (metadata.source !== 'github') return true;
        const files = metadata.files as string[];
        return files.length > 0
            && files.every(path => validateRemoteSourcePath(path) && assertNoSymlinkPath(join(cacheDir, path))?.isFile)
            && sourceTreeDigest(cacheDir, files) === metadata.digest;
    } catch {
        return false;
    }
}

function prepareDestinations(cacheDir: string): void {
    const destinations = POLYFILL_TREE_NAMES.map(name => join(cacheDir, name));
    for (const destination of destinations) {
        assertNoSymlinkPath(destination);
        assertNoSymlinksInTree(destination);
    }
    for (const destination of destinations) ensureDirectorySync(destination, 0o755);
}

export async function runSetup(flags: Record<string, string | boolean>, reporter?: SetupReporter | null): Promise<void> {
    const cacheDir = resolveCacheDir(flags);
    const requested = flags['polyfill-revision'];
    const source = requested === undefined ? findRuntimePolyfillSource() : null;
    if (source) {
        const overview = await withSetupLock(cacheDir, () => {
            prepareDestinations(cacheDir);
            return installLocalSources(source, cacheDir, reporter);
        });
        reporter?.collapseRetained?.('Polyfills', overview);
    } else {
        const revision = requirePolyfillRevision(requested ?? bundledPolyfillRevision);
        await setupTask(reporter, 'Remote polyfills', async () => {
            const fetchAsync = await loadRemoteFetch();
            return withSetupLock(cacheDir, async () => {
                prepareDestinations(cacheDir);
                if (reporter === undefined) console.log(`Installing Node and Bun polyfills from imzlh/cno@${revision}`);
                const install = await installRemote(cacheDir, revision, fetchAsync, reporter);
                publishRemoteInstall(cacheDir, revision, install);
                return install.files.length;
            });
        }, count => `${count} sources @${revision.slice(0, 12)} → …/${shortCachePath(cacheDir)}/{node,bun,utils}`);
    }
    if (reporter === undefined) {
        console.log(`Node polyfills ready at: ${join(cacheDir, 'node')}`);
        console.log(`Bun polyfills ready at: ${join(cacheDir, 'bun')}`);
    }
}

/** Install missing polyfills and refresh caches created for a different build. */
export async function ensureNodePolyfills(cacheDir?: string, reporter?: SetupReporter | null): Promise<void> {
    const flags: Record<string, string | boolean> = {};
    if (cacheDir) flags['cache-dir'] = cacheDir;
    const dir = resolveCacheDir(flags);
    if (nodePolyfillsPresent(dir)) return;
    // Symlinks are rejected, not treated as a cache miss that setup may repair.
    assertNoSymlinkPath(nodePolyfillMarker(dir));
    for (const name of POLYFILL_TREE_NAMES) assertNoSymlinkPath(join(dir, name));
    if (await withSetupLock(dir, () => nodePolyfillsPresent(dir))) return;
    log.debug('setup', () => `node polyfills missing or outdated under ${dir}; running setup`);
    await runSetup(flags, reporter);
}
