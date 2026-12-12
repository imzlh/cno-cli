import { ensureDirectorySync } from '../../cno/src/utils/fs-path';
import { normalize, resolvePath, pathParents, dirname, join, toPosixPath } from '../../cno/src/utils/path';
import { log } from '../../cts/src/utils/log';
import { yieldEventLoop } from '../../cts/src/utils/yield';
import { readEnv } from '../env';
import { isRecord } from '../../cts/src/utils/misc';
import { bundledPolyfillRevision, requirePolyfillRevision } from '../polyfill-version';

const os = import.meta.use('os');
const console = import.meta.use('console');

const fs     = import.meta.use('fs');
const engine = import.meta.use('engine');
const crypto = import.meta.use('crypto');
const algorithm = import.meta.use('algorithm');
const sysError = import.meta.use('error');

type GitHubTreeNode = { path: string; type: string };

type FetchAsync = typeof import('../../cno/src/webapi/fetch').fetchAsync;

export interface SetupReporter {
    startTask(key: string, label: string, retainFinished?: boolean): void;
    finishTask(key: string, error?: string, detail?: string): void;
    collapseRetained?(label: string, detail: string): void;
    clearForOutput(): void;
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

/**
 * Remote setup is itself a consumer of the Web runtime it helps provision.
 * Non-runtime CLI commands deliberately defer the main polyfill bootstrap, so
 * fetch must not be evaluated or called until its global dependencies exist.
 */
async function loadRemoteFetch(): Promise<FetchAsync> {
    await import('../../cno/src/main');
    return (await import('../../cno/src/webapi/fetch')).fetchAsync;
}

function hasErrorCode(value: unknown, code: number, name: string): boolean {
    if (value === null || typeof value !== 'object') return false;
    const actual = (value as { code?: unknown }).code;
    return actual === code || actual === name;
}

function isNotFound(value: unknown): boolean {
    return hasErrorCode(value, sysError.errno.ENOENT, 'ENOENT');
}

function isMissingDirectoryCandidate(value: unknown): boolean {
    return isNotFound(value) || hasErrorCode(value, sysError.errno.ENOTDIR, 'ENOTDIR');
}

function isAlreadyExists(value: unknown): boolean {
    return hasErrorCode(value, sysError.errno.EEXIST, 'EEXIST');
}

function symlinkRefused(path: string): Error {
    return new Error(`Refusing symlink in setup cache path: ${path}`);
}

function isDarwinSystemAlias(path: string): boolean {
    return (os.platform === 'darwin' || os.platform === 'macos')
        && (path === '/var' || path === '/tmp' || path === '/etc');
}

/** Reject symlinks in every existing component, including the final target. */
function assertNoSymlinkPath(path: string): void {
    for (const current of pathParents(path)) {
        const stat = lstatIfPresent(current);
        if (!stat) break;
        if (stat.isSymbolicLink && !isDarwinSystemAlias(current)) {
            throw symlinkRefused(current);
        }
    }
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
        if (isNotFound(error)) return false;
        throw error;
    }
}

function lstatIfPresent(path: string): ReturnType<typeof fs.lstat> | undefined {
    try {
        return fs.lstat(path);
    } catch (error) {
        if (isNotFound(error)) return undefined;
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
    const resolved = normalize(resolvePath(raw, os.cwd));
    // `normalize` preserves a trailing separator, but it is not part of the
    // cache identity and would create a second in-process lock queue.
    if (resolved.length > 1 && !/^[A-Za-z]:[\\/]$/.test(resolved)) {
        return resolved.replace(/[\\/]+$/, '');
    }
    return resolved;
}


const setupLockQueue = new Map<string, Promise<void>>();

async function withSetupLock<T>(cacheDir: string, fn: () => Promise<T>): Promise<T> {
    const previous = setupLockQueue.get(cacheDir);
    let release = () => {};
    const turn = new Promise<void>(resolve => { release = resolve; });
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
            if (!isAlreadyExists(error)) throw error;
            assertNoSymlinkPath(path);
            fd = fs.open(path, 'r+');
        }
        let locked = false;
        try {
            fs.flock(fd, fs.LOCK_EX);
            locked = true;
            return await fn();
        } finally {
            try {
                if (locked) fs.flock(fd, fs.LOCK_UN);
            } finally {
                fs.close(fd);
            }
        }
    } finally {
        release();
        if (setupLockQueue.get(cacheDir) === turn) setupLockQueue.delete(cacheDir);
    }
}

let tempSequence = 0;

function hasContent(path: string, expected: Uint8Array): boolean {
    try {
        const stat = fs.lstat(path);
        if (!stat.isFile || stat.size !== expected.byteLength) return false;
        const actual = new Uint8Array(fs.readFile(path));
        return algorithm.bytesEqual(actual, expected);
    } catch {
        return false;
    }
}

function commitFileTransaction(dst: string, bytes: Uint8Array): void {
    assertNoSymlinkPath(dst);
    let isDirectory = false;
    try { isDirectory = fs.stat(dst).isDirectory; } catch {}
    if (isDirectory) throw new Error(`Cannot replace directory with file: ${dst}`);
    assertNoSymlinkPath(dirname(dst));
    ensureDirectorySync(dirname(dst), 0o755);
    assertNoSymlinkPath(dirname(dst));
    const temp = `${dst}.tmp-${os.pid ?? 'runtime'}-${Date.now()}-${tempSequence++}`;
    const backup = `${dst}.old-${tempSequence++}`;
    let parked = false;
    let committed = false;

    try {
        fs.writeFile(temp, bytes);
        try {
            fs.rename(temp, dst);
            committed = true;
            return;
        } catch {
            if (hasContent(dst, bytes)) return;
        }

        try {
            fs.rename(dst, backup);
            parked = true;
        } catch {
            // The destination may not exist. Commit still proceeds atomically.
        }

        try {
            fs.rename(temp, dst);
            committed = true;
        } catch (commitError) {
            if (parked) {
                try {
                    fs.rename(backup, dst);
                    parked = false;
                } catch (rollbackError) {
                    throw new AggregateError(
                        [commitError, rollbackError],
                        `Failed to commit ${dst} and restore the previous file`,
                    );
                }
            }
            throw commitError;
        }
    } finally {
        if (!committed) {
            try { fs.unlink(temp); } catch { /* absent or already moved */ }
        }
        if (committed && parked) {
            try { fs.unlink(backup); } catch { /* stale backup is safer than losing the commit */ }
        }
    }
}

function walkManagedSourceFiles(
    dir: string,
    isManagedSource: (path: string) => boolean,
    skipDirectory: (name: string) => boolean = () => false,
): string[] {
    const out: string[] = [];
    const visit = (currentDir: string, prefix: string): void => {
        for (const name of fs.readdir(currentDir).sort()) {
            const full = join(currentDir, name);
            const rel = prefix ? join(prefix, name) : name;
            const stat = fs.lstat(full);
            if (stat.isSymbolicLink) continue;
            if (stat.isDirectory) {
                if (!skipDirectory(name)) visit(full, rel);
            } else if (stat.isFile && isManagedSource(rel)) {
                out.push(rel);
            }
        }
    };
    visit(dir, '');
    return out;
}

function copyTreeIfChanged(srcBase: string, dstBase: string, files: string[]): { copied: number; skip: number } {
    let copied = 0, skip = 0;
    for (const rel of files) {
        const src = join(srcBase, rel);
        const dst = join(dstBase, rel);
        const bytes = new Uint8Array(fs.readFile(src));
        if (hasContent(dst, bytes)) {
            skip++;
            continue;
        }
        commitFileTransaction(dst, bytes);
        clearSourceBytecode(dst);
        log.debug('oxc', () => `  COPY  ${rel}`);
        copied++;
    }
    return { copied, skip };
}

function pruneStaleManagedFiles(
    dstBase: string,
    sourceFiles: readonly string[],
    isManagedSource: (path: string) => boolean,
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
                } else if (st.isFile && isManagedSource(source) && !expected.has(source)) {
                    if (unlinkIfPresent(full)) count++;
                }
            } catch (error) {
                if (isNotFound(error)) continue;
                throw error;
            }
        }
    };
    visit(dstBase);
    return count;
}

function isPolyfillSourceFile(path: string): boolean {
    return path.endsWith('.ts');
}

function isHttpPackageSourceFile(path: string): boolean {
    return path.endsWith('.ts')
        || path.endsWith('.json')
        || path.endsWith('.js');
}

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
                if (!isMissingDirectoryCandidate(error)) throw error;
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

    // A staged development binary is commonly invoked from another project.
    // Walk from the executable as well so its checkout sources remain usable
    // even when the current directory has no cno tree of its own.
    const executable = typeof os.exePath === 'string' ? os.exePath.replace(/ \(deleted\)$/, '') : '';
    if (!executable) return fromCwd;
    const fromExecutable = findLocalPolyfillSource(dirname(executable));
    if (fromExecutable?.bun && fromExecutable.utils) return fromExecutable;
    // Preserve the original diagnostic for an explicitly selected but
    // incomplete current-directory source tree.
    return fromCwd;
}

/**
 * Locate a workspace `http/` next to the cno polyfills.
 * source root: <root>/cno/src or <root>/src -> http at <root>/http or sibling.
 */
function findLocalHttpPackage(sourceRoot: string): { dir: string; version: string } | null {
    const candidates = [
        join(sourceRoot, '../../http'),   // cno/src -> repo/http
        join(sourceRoot, '../http'),      // src -> repo/http
        join(sourceRoot, '../../../http'),
    ];
    for (const candidate of candidates) {
        const dir = normalize(candidate);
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
            // Candidate paths include layouts that may not exist. But once a package
            // file is present, a read or parse failure must not make setup claim a
            // complete local install.
            if (isNotFound(error)) continue;
            throw new Error(`Cannot read local @cnojs/http package at ${dir}: ${error}`);
        }
    }
    return null;
}

/** Keep the npm store package in lockstep with workspace http. */
interface LocalInstallSummary {
    copied: number;
    upToDate: number;
    stale: number;
    destination: string;
}

function shortCachePath(path: string): string {
    return toPosixPath(path).split('/').filter(Boolean).slice(-1)[0] ?? path;
}

function localInstallDetail(summary: LocalInstallSummary): string {
    const destination = toPosixPath(summary.destination).split('/').filter(Boolean).slice(-2).join('/');
    return `${summary.copied} copied, ${summary.upToDate} up-to-date, ${summary.stale} stale removed → …/${destination}`;
}

function localInstallOverview(summaries: readonly LocalInstallSummary[], cacheDir: string): string {
    const total = summaries.reduce((result, summary) => ({
        copied: result.copied + summary.copied,
        upToDate: result.upToDate + summary.upToDate,
        stale: result.stale + summary.stale,
    }), { copied: 0, upToDate: 0, stale: 0 });
    return `${summaries.length} phases, ${total.copied} copied, ${total.upToDate} up-to-date, ${total.stale} stale removed → …/${shortCachePath(cacheDir)}`;
}

function installLocalHttpToStore(httpSrc: string, version: string, cacheDir: string, verbose: boolean): LocalInstallSummary {
    const dstBase = join(cacheDir, 'npm', `@cnojs/http@${version}`);
    ensureDirectorySync(dstBase, 0o755);
    const files = walkManagedSourceFiles(
        httpSrc,
        isHttpPackageSourceFile,
        (name) => name === 'node_modules' || name === '.git' || name === 'dist' || name === 'build',
    );
    if (files.length === 0) {
        throw new Error(`@cnojs/http: no files under ${httpSrc}`);
    }
    const { copied, skip } = copyTreeIfChanged(httpSrc, dstBase, files);
    const removed = pruneStaleManagedFiles(dstBase, files, isHttpPackageSourceFile);
    if (verbose) console.log(`@cnojs/http@${version} store: ${copied} copied, ${skip} up-to-date, ${removed} stale removed → ${dstBase}`);
    return { copied, upToDate: skip, stale: removed, destination: dstBase };
}

// ── Local: copy .ts files from srcBase → dstBase ────────────────────────────

function installLocal(srcBase: string, dstBase: string, label: string, verbose: boolean): LocalInstallSummary {
    const files = walkManagedSourceFiles(srcBase, isPolyfillSourceFile);
    if (files.length === 0) throw new Error(`No .ts files found in ${srcBase}`);

    const { copied, skip } = copyTreeIfChanged(srcBase, dstBase, files);
    const removed = pruneStaleManagedFiles(dstBase, files, isPolyfillSourceFile);
    if (verbose) console.log(`${label} polyfills: ${copied} copied, ${skip} up-to-date, ${removed} stale removed`);
    return { copied, upToDate: skip, stale: removed, destination: dstBase };
}

// ── Remote: fetch .ts files from GitHub into an unpublished tree ────────────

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
    log.debug('oxc', () => `Found ${files.length} polyfill files, downloading in batches of 8...`);

    const stageRoot = join(cacheDir, `${SETUP_DOWNLOAD_PREFIX}${revision}-${os.pid ?? 'runtime'}-${Date.now()}-${tempSequence++}`);
    assertNoSymlinkPath(stageRoot);
    ensureDirectorySync(stageRoot, 0o755);
    let ok = 0, fail = 0;
    try {
        for (let offset = 0; offset < files.length; offset += 8) {
            await Promise.all(files.slice(offset, offset + 8).map(async (relativeSource) => {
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
            }));
        }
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
            pruneStaleManagedFiles(join(nextRoot, name), files, isPolyfillSourceFile);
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

function isRegularFile(path: string): boolean {
    try {
        assertNoSymlinkPath(path);
        return fs.lstat(path).isFile;
    } catch {
        return false;
    }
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
        assertNoSymlinkPath(marker);
        if (!fs.lstat(marker).isFile) return false;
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
            && isRegularFile(join(cacheDir, 'node', 'fs', 'index.ts'))
            && isRegularFile(join(cacheDir, 'bun', 'index.ts'))
            && isRegularFile(join(cacheDir, 'bun', 'sqlite', 'index.ts'))
            && isRegularFile(join(cacheDir, 'utils', 'path.ts')))) return false;
        if (metadata.source !== 'github') return true;
        const files = metadata.files as string[];
        return files.length > 0
            && files.every(path => validateRemoteSourcePath(path) && isRegularFile(join(cacheDir, path)))
            && sourceTreeDigest(cacheDir, files) === metadata.digest;
    } catch {
        return false;
    }
}

// ── Entry point ──────────────────────────────────────────────────────────────

export async function runSetup(flags: Record<string, string | boolean>, reporter?: SetupReporter | null): Promise<void> {
    const cacheDir = resolveCacheDir(flags);
    const verbose = reporter === undefined;
    const localSummaries: LocalInstallSummary[] = [];
    // An explicit revision selects remote installation even inside a checkout.
    const requestedRevision = flags['polyfill-revision'];
    const localSrc = requestedRevision === undefined ? findRuntimePolyfillSource() : null;
    const revision = localSrc ? null : requirePolyfillRevision(requestedRevision ?? bundledPolyfillRevision);
    const installSources = async (): Promise<number> => {
        const fetchAsync = localSrc ? null : await loadRemoteFetch();
        return withSetupLock(cacheDir, async () => {
            cleanupRemoteDownloads(cacheDir);
            recoverRemotePublish(cacheDir);
            const nodeDst = join(cacheDir, 'node');
            const bunDst = join(cacheDir, 'bun');
            const utilsDst = join(cacheDir, 'utils');
            const destinations = [nodeDst, bunDst, utilsDst];
            for (const destination of destinations) assertNoSymlinkPath(destination);
            for (const destination of destinations) assertNoSymlinksInTree(destination);
            for (const destination of destinations) ensureDirectorySync(destination, 0o755);

            let sourceCount = 0;
            if (localSrc) {
                // Local workspace refreshes keep the existing per-file transaction
                // semantics; invalidate readiness before their first live mutation.
                unlinkIfPresent(nodePolyfillMarker(cacheDir));
                const { node, bun, utils } = localSrc;
                if (!bun) throw new Error(`No Bun polyfill sources found beside ${node}`);
                if (!utils) throw new Error(`No shared polyfill sources found beside ${node}`);
                log.debug('setup', () => `Installing from local source: ${localSrc.root}`);
                localSummaries.push(await setupTask(reporter, 'Node', () => installLocal(node, nodeDst, 'Node', verbose), localInstallDetail));
                localSummaries.push(await setupTask(reporter, 'Bun', () => installLocal(bun, bunDst, 'Bun', verbose), localInstallDetail));
                localSummaries.push(await setupTask(reporter, 'Shared', () => installLocal(utils, utilsDst, 'Shared', verbose), localInstallDetail));
                const httpPackage = findLocalHttpPackage(localSrc.root);
                if (httpPackage) {
                    log.debug('setup', () => `Syncing @cnojs/http from ${httpPackage.dir}`);
                    localSummaries.push(await setupTask(reporter, 'http store', () =>
                        installLocalHttpToStore(httpPackage.dir, httpPackage.version, cacheDir, verbose), localInstallDetail));
                } else {
                    log.debug('setup', () => 'Local @cnojs/http package not found beside node source');
                }
                writeNodePolyfillMarker(cacheDir, revision);
            } else {
                if (verbose) console.log(`Installing Node and Bun polyfills from imzlh/cno@${revision}`);
                const install = await installRemote(cacheDir, revision!, fetchAsync!, reporter);
                publishRemoteInstall(cacheDir, revision!, install);
                sourceCount = install.files.length;
            }

            if (verbose) {
                console.log(`Node polyfills ready at: ${nodeDst}`);
                console.log(`Bun polyfills ready at: ${bunDst}`);
            }
            return sourceCount;
        });
    };
    if (localSrc) {
        await installSources();
        if (localSummaries.length > 0) {
            reporter?.collapseRetained?.('Polyfills', localInstallOverview(localSummaries, cacheDir));
        }
    }
    else await setupTask(reporter, 'Remote polyfills', async () => {
        const files = await installSources();
        return { cacheDir, revision: revision!, files };
    }, ({ cacheDir: installedCache, revision: installedRevision, files }) =>
        `${files} sources @${installedRevision.slice(0, 12)} → …/${shortCachePath(installedCache)}/{node,bun,utils}`);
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
    await withSetupLock(dir, async () => {
        cleanupRemoteDownloads(dir);
        recoverRemotePublish(dir);
    });
    if (nodePolyfillsPresent(dir)) return;
    log.debug('setup', () => `node polyfills missing or outdated under ${dir}; running setup`);
    await runSetup(flags, reporter);
}
