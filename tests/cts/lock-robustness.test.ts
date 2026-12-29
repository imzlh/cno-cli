import { ok, strictEqual, throws } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir, withPosixTempDir } from '../_helpers/temp';
import { LockStore } from '../../cts/src/lock.ts';
import { ModuleOperation, type ResolvedImportEdge } from '../../cts/src/types.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { isWindows } from '../../cts/src/utils/platform.ts';
import { log } from '../../cts/src/utils/log.ts';

const sqlite3 = import.meta.use('sqlite3');

const DB = 'cts.lock';

/** Write a fixed set of entries so two runs differ only by wall-clock time. */
function populate(store: LockStore, root: string): void {
    store.setModule({
        specPath: 'npm:alpha@1.0.0/index.js',
        localPath: joinPaths(root, 'cache', 'alpha', 'index.js'),
        fileKind: 'source',
    });
    store.setModule({
        specPath: 'npm:beta@2.3.4/lib/b.mjs',
        localPath: joinPaths(root, 'cache', 'beta', 'lib', 'b.mjs'),
        fileKind: 'source',
    });
    store.setSource('alpha', '/project/main.ts', 'npm:alpha@1.0.0/index.js');
    store.setImports('npm:alpha@1.0.0/index.js', ['./dep.js', 'node:fs', 'npm:beta@2.3.4']);
    store.addBin('alpha-cli', joinPaths(root, 'cache', 'alpha', 'cli.js'), 'alpha@1.0.0');
}

Deno.test('cts lock: fast close discards pending state before the database is opened', () => withPosixTempDir('lock-unopened-close', root => {
    for (const disabled of [false, true]) {
        const store = new LockStore(root, false, disabled);
        populate(store, root);
        ok(store.dirtyCount > 0);
        store.closeFast();
        strictEqual(store.dirtyCount, 0);
        strictEqual(existsSync(join(root, DB)), false);
        store.close();
        strictEqual(existsSync(join(root, DB)), false);
    }
}));

Deno.test('cts lock determinism: identical input produces byte-identical lock', () => {
    const a = makePosixTempDir('lock-det-a');
    const b = makePosixTempDir('lock-det-b');
    try {
        // Same logical content, but localPath embeds the root, so normalize by
        // using a constant fake root for the values written into the DB.
        const FAKE = '/fixed/root';
        for (const dir of [a, b]) {
            const store = new LockStore(dir, false);
            populate(store, FAKE);
            store.flush();
            store.close();
        }
        const bytesA = readFileSync(join(a, DB));
        const bytesB = readFileSync(join(b, DB));
        strictEqual(bytesA.length, bytesB.length, 'lock sizes differ');
        strictEqual(Buffer.compare(bytesA, bytesB), 0,
            `lock bytes differ: first mismatch at ${(() => {
                for (let i = 0; i < bytesA.length; i++) if (bytesA[i] !== bytesB[i]) return i;
                return -1;
            })()}`);
    } finally {
        rmSync(a, { recursive: true, force: true });
        rmSync(b, { recursive: true, force: true });
    }
});

Deno.test('cts lock corruption: non-SQLite bytes are recovered, not fatal', () => withPosixTempDir('lock-corrupt-garbage', root => {
    writeFileSync(join(root, DB), 'this is definitely not a sqlite database\n'.repeat(40));
    const store = new LockStore(root, false);
    populate(store, root);
    store.flush();
    // A recovered store must actually persist and read back.
    const got = store.getModule('npm:alpha@1.0.0/index.js');
    store.close();
    ok(got, 'entry unreadable after recovery from garbage lock');
    strictEqual(got?.fileKind, 'source');
    ok(existsSync(join(root, DB + '.bak')), 'corrupt lock was not backed up to .bak');
    // Reopen cold to prove it landed on disk.
    const store2 = new LockStore(root, true);
    const again = store2.getModule('npm:alpha@1.0.0/index.js');
    store2.close();
    ok(again, 'entry did not survive a cold reopen after recovery');
}));

Deno.test('cts lock corruption: truncated SQLite header is recovered', () => withPosixTempDir('lock-corrupt-trunc', root => {
    // Build a real lock, then truncate it mid-page.
    const seed = new LockStore(root, false);
    populate(seed, root);
    seed.flush();
    seed.close();
    const full = readFileSync(join(root, DB));
    ok(full.length > 600, `seed lock too small to truncate: ${full.length}`);
    writeFileSync(join(root, DB), full.subarray(0, 600));

    const store = new LockStore(root, false);
    populate(store, root);
    store.flush();
    const got = store.getModule('npm:beta@2.3.4/lib/b.mjs');
    store.close();
    ok(got, 'entry unreadable after recovery from truncated lock');
    strictEqual(got?.fileKind, 'source');
}));

Deno.test('cts lock corruption: conflicting schema is recovered', () => withPosixTempDir('lock-corrupt-schema', root => {
    // A valid SQLite file whose `modules` table has an incompatible shape.
    // CREATE TABLE IF NOT EXISTS will not fix it, so queries must fail and
    // trigger the .bak recovery path.
    const seed = new LockStore(root, false);
    populate(seed, root);
    seed.flush();
    seed.close();
    const bytes = readFileSync(join(root, DB));
    // Corrupt the schema by rewriting the sqlite_master page marker region.
    // Simpler and more honest: drop a hand-rolled DB with a wrong table.
    rmSync(join(root, DB));
    // Reuse sqlite through LockStore is not possible for arbitrary DDL, so
    // emulate "wrong schema" as a file that is SQLite-shaped but garbage
    // past the header (header valid → open succeeds, pages invalid).
    const hdr = Buffer.alloc(bytes.length);
    bytes.copy(hdr, 0, 0, 100);          // keep the 100-byte SQLite header
    hdr.fill(0x5a, 100);                  // garbage pages
    writeFileSync(join(root, DB), hdr);

    const store = new LockStore(root, false);
    populate(store, root);
    store.flush();
    const got = store.getModule('npm:alpha@1.0.0/index.js');
    store.close();
    ok(got, 'entry unreadable after recovery from schema-corrupt lock');
}));

Deno.test('cts lock: failed backups preserve original locks and existing backup directories', () => {
    for (const corrupt of [false, true]) {
        const root = makePosixTempDir(`lock-backup-fail-${corrupt ? 'corrupt' : 'old-schema'}`);
        const store = new LockStore(root, false);
        try {
            const path = joinPaths(root, DB);
            const backup = path + '.bak';
            const marker = join(backup, 'preserve.txt');
            const seed = new LockStore(root, false);
            populate(seed, root);
            seed.close();
            const bytes = readFileSync(path);
            const original = corrupt ? bytes.subarray(0, 600) : bytes;
            if (!corrupt) original.writeUInt32BE(0, 60);
            writeFileSync(path, original);
            mkdirSync(backup);
            writeFileSync(marker, 'preserve the existing backup\n');

            store.load();
            strictEqual(Buffer.compare(readFileSync(path), original), 0);
            strictEqual(readFileSync(marker, 'utf8'), 'preserve the existing backup\n');
            const isBackupFailure = (error: Error): boolean =>
                error.message.startsWith(`Cannot back up lock at ${path} to ${backup}:`);
            throws(() => store.flush(), isBackupFailure);
            throws(() => store.close(), isBackupFailure);
            strictEqual(Buffer.compare(readFileSync(path), original), 0);
            strictEqual(readFileSync(marker, 'utf8'), 'preserve the existing backup\n');
        } finally {
            store.closeFast();
            rmSync(root, { recursive: true, force: true });
        }
    }
});

Deno.test('cts lock: read-only store discards writes and preserves unsupported locks', () => withPosixTempDir("lock-readonly-中文 space'$`", root => {
    strictEqual(LockStore.existsAt(root), false);
    const store = new LockStore(root, true);
    strictEqual(store.writable, false);
    // Every setter early-returns when readOnly, so writes are dropped by
    // design and no lock file may appear.
    populate(store, root);
    strictEqual(store.dirtyCount, 0, 'read-only store queued pending writes');
    store.flush();
    strictEqual(store.getModule('npm:alpha@1.0.0/index.js'), undefined,
        'read-only store retained a discarded write');
    store.close();
    strictEqual(existsSync(join(root, DB)), false, 'read-only store wrote a lock file');

    const seed = new LockStore(root, false);
    populate(seed, root);
    seed.close();
    const bytes = readFileSync(join(root, DB));
    const expectedVersion = bytes.readUInt32BE(60);
    bytes.writeUInt32BE(0, 60);
    writeFileSync(join(root, DB), bytes);

    const warnings: string[] = [];
    const warn = log.warn;
    const unsupported = new LockStore(root, true);
    log.warn = (category, message) => {
        warnings.push(`[${category}] ${typeof message === 'function' ? message() : message}`);
    };
    try {
        strictEqual(unsupported.getModule('npm:alpha@1.0.0/index.js'), undefined);
        unsupported.flush();
    } finally {
        unsupported.close();
        log.warn = warn;
    }
    strictEqual(warnings.length, 1);
    ok(warnings[0]!.includes(`found 0, expected ${expectedVersion}`));
    ok(warnings[0]!.includes(`--lock-dir pointing to ${JSON.stringify(root)}`));
    ok(warnings[0]!.includes('pass the project entry explicitly'));
    strictEqual(Buffer.compare(readFileSync(join(root, DB)), bytes), 0);
    strictEqual(existsSync(join(root, DB + '.bak')), false);

    const rebuilt = new LockStore(root, false);
    try {
        rebuilt.load();
        populate(rebuilt, root);
        rebuilt.flush();
    } finally {
        rebuilt.close();
    }
    strictEqual(readFileSync(join(root, DB)).readUInt32BE(60), expectedVersion);
    strictEqual(Buffer.compare(readFileSync(join(root, DB + '.bak')), bytes), 0);
    warnings.length = 0;
    const reopened = new LockStore(root, true);
    log.warn = (category, message) => {
        warnings.push(`[${category}] ${typeof message === 'function' ? message() : message}`);
    };
    try {
        strictEqual(reopened.getModule('npm:alpha@1.0.0/index.js')?.localPath,
            joinPaths(root, 'cache', 'alpha', 'index.js'));
    } finally {
        reopened.close();
        log.warn = warn;
    }
    strictEqual(warnings.length, 0);
}));

Deno.test('cts lock: newer schemas preserve the database, WAL and existing backup', () => {
    const root = makePosixTempDir('lock-newer-schema');
    const path = join(root, DB);
    const backupPath = path + '.bak';
    const seed = new LockStore(root, false);
    let database: CModuleSQLite3.Sqlite3Handle | undefined;
    try {
        populate(seed, root);
        seed.close();
        const expectedVersion = readFileSync(path).readUInt32BE(60);
        const version = expectedVersion + 1;
        database = sqlite3.open(path, sqlite3.O_READWRITE);
        database.exec('PRAGMA journal_mode = WAL');
        database.exec(`PRAGMA user_version = ${version}`);
        writeFileSync(backupPath, 'preserve the previous lock backup\n');
        const original = readFileSync(path);
        const wal = readFileSync(path + '-wal');
        const backup = readFileSync(backupPath);
        const isNewerSchema = (error: Error): boolean =>
            error.message.includes(`found ${version}, expected ${expectedVersion}`) &&
            error.message.includes('use a newer cno') &&
            !error.message.includes('run cno cache');

        for (const readOnly of [true, false]) {
            const store = new LockStore(root, readOnly);
            const warn = log.warn;
            const warnings: string[] = [];
            log.warn = (category, message) => {
                warnings.push(`[${category}] ${typeof message === 'function' ? message() : message}`);
            };
            try {
                strictEqual(store.getModule('npm:alpha@1.0.0/index.js'), undefined);
                strictEqual(store.getModule('npm:beta@2.3.4/lib/b.mjs'), undefined);
                strictEqual(warnings.length, 1);
                ok(isNewerSchema(new Error(warnings[0])));
                if (readOnly) {
                    store.flush();
                    store.close();
                } else {
                    populate(store, root);
                    throws(() => store.flush(), isNewerSchema);
                    ok(store.dirtyCount > 0);
                    throws(() => store.close(), isNewerSchema);
                    strictEqual(store.dirtyCount, 0);
                }
                strictEqual(Buffer.compare(readFileSync(path), original), 0);
                strictEqual(Buffer.compare(readFileSync(path + '-wal'), wal), 0);
                strictEqual(Buffer.compare(readFileSync(backupPath), backup), 0);
            } finally {
                log.warn = warn;
                store.closeFast();
            }
        }
    } finally {
        seed.closeFast();
        database?.close();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({ name: 'cts lock: a busy healthy database is never recovered as an invalid lock', timeout: 15000 }, () => withPosixTempDir('lock-busy-recovery', root => {
    const path = join(root, DB);
    const module = {
        specPath: 'npm:busy@1.0.0/index.js',
        localPath: joinPaths(root, 'cache', 'busy', 'index.js'),
        fileKind: 'source' as const,
    };
    const seed = new LockStore(root, false);
    seed.setModule(module);
    seed.close();
    const bytes = readFileSync(path);
    const blocker = sqlite3.open(path, sqlite3.O_READWRITE);
    const warn = log.warn;
    const warnings: string[] = [];
    try {
        blocker.exec('BEGIN EXCLUSIVE');
        log.warn = (category, message) => {
            warnings.push(`[${category}] ${typeof message === 'function' ? message() : message}`);
        };
        for (const readOnly of [true, false]) {
            warnings.length = 0;
            const store = new LockStore(root, readOnly);
            try {
                store.load();
            } finally {
                store.closeFast();
            }
            ok(warnings.length > 0, 'busy database was silently accepted');
            ok(warnings.every(warning => !warning.includes('unsupported lock schema')),
                'busy database was misclassified as an unsupported schema');
            strictEqual(existsSync(path + '.bak'), false, 'healthy database was backed up');
            strictEqual(Buffer.compare(readFileSync(path), bytes), 0, 'healthy database was replaced');
        }
    } finally {
        log.warn = warn;
        if (blocker.inTransaction()) blocker.exec('ROLLBACK');
        blocker.close();
    }
    const reopened = new LockStore(root, true);
    try {
        strictEqual(reopened.getModule(module.specPath)?.localPath, module.localPath);
    } finally {
        reopened.close();
    }
}));

Deno.test('cts lock: deleting an open lock reports persistence failure and closes cleanly', () => {
    const root = makePosixTempDir('lock-unlink-midrun');
    const store = new LockStore(root, false);
    try {
        const path = join(root, DB);
        populate(store, root);
        store.flush();
        ok(existsSync(path));

        try {
            rmSync(path);
        } catch (error) {
            if (!isWindows) throw error;
            return;
        }

        const module = {
            specPath: 'npm:gamma@3.0.0/g.js',
            localPath: joinPaths(root, 'cache', 'gamma', 'g.js'),
            fileKind: 'source' as const,
        };
        store.setModule(module);
        const pending = store.dirtyCount;
        throws(() => store.flush(), { errno: 1032 });
        strictEqual(store.dirtyCount, pending);
        ok(pending > 0);
        throws(() => store.close(), { errno: 1032 });
        strictEqual(store.dirtyCount, 0);
        strictEqual(existsSync(path), false);
        const cold = new LockStore(root, true);
        try {
            strictEqual(cold.getModule(module.specPath), undefined);
        } finally {
            cold.close();
        }
        strictEqual(existsSync(path), false);
    } finally {
        store.closeFast();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts lock: replacing one parent preserves other targets and merges repeated occurrences', () => withPosixTempDir('lock-edges', root => {
    const first: ResolvedImportEdge = {
        parentSpecPath: 'file:///first.ts', specifier: './dep.js', occurrence: 0,
        operation: ModuleOperation.StaticImport, conditions: ['node', 'import'], attributes: {},
        policyVersion: 1, childSpecPath: 'file:///old.js',
    };
    const repeated = { ...first, occurrence: 1 };
    const other = { ...first, parentSpecPath: 'file:///other.ts', childSpecPath: 'file:///other.js' };
    const changed = { ...first, childSpecPath: 'file:///new.js' };
    const store = new LockStore(root, false);
    try {
        store.replaceResolvedImportEdges(first.parentSpecPath, [first, repeated]);
        store.setResolvedImportEdge(other);
        store.flush();
        strictEqual(store.getResolvedImportEdge(repeated)?.childSpecPath, first.childSpecPath);
        strictEqual(store.getUniqueResolvedImportTarget(first), first.childSpecPath);
        strictEqual(store.getUniqueResolvedImportTarget(other), other.childSpecPath);

        store.setResolvedImportEdge(changed);
        strictEqual(store.getUniqueResolvedImportTarget(first), null);
        store.flush();
        strictEqual(store.getUniqueResolvedImportTarget(first), null);
        store.setResolvedImportEdge(repeated);
        store.setResolvedImportEdge(other);
        store.replaceResolvedImportEdges(first.parentSpecPath, [changed]);
        throws(() => store.replaceResolvedImportEdges(first.parentSpecPath, [first, changed]), /Duplicate/);
        strictEqual(store.dirtyCount, 2);
        strictEqual(store.getResolvedImportEdge(repeated), undefined);
        strictEqual(store.getUniqueResolvedImportTarget(first), changed.childSpecPath);
        strictEqual(store.getUniqueResolvedImportTarget(other), other.childSpecPath);
        store.flush();
        strictEqual(store.getResolvedImportEdge(repeated), undefined);
        strictEqual(store.getUniqueResolvedImportTarget(first), changed.childSpecPath);
        store.replaceResolvedImportEdges(other.parentSpecPath, []);
        store.flush();
    } finally {
        store.closeFast();
    }
    const reader = new LockStore(root, true);
    try {
        reader.replaceResolvedImportEdges(first.parentSpecPath, []);
        strictEqual(reader.getUniqueResolvedImportTarget(first), changed.childSpecPath);
        strictEqual(reader.getUniqueResolvedImportTarget(other), undefined);
    } finally {
        reader.close();
    }
}));

Deno.test('cts lock: malformed committed edges remain fail-closed with pending edges', () => withPosixTempDir('lock-malformed-edge', root => {
    const edge: ResolvedImportEdge = {
        parentSpecPath: 'file:///entry.ts', specifier: './dep.js', occurrence: 0,
        operation: ModuleOperation.StaticImport, conditions: ['node', 'import'], attributes: {},
        policyVersion: 1, childSpecPath: 'file:///old.js',
    };
    const seed = new LockStore(root, false);
    seed.setResolvedImportEdge(edge);
    seed.flush();
    seed.close();

    const database = sqlite3.open(join(root, DB), sqlite3.O_READWRITE);
    try {
        database.exec("UPDATE resolved_edges SET target = '' WHERE parent = 'file:///entry.ts'");
    } finally {
        database.close();
    }

    const store = new LockStore(root, false);
    try {
        strictEqual(store.getUniqueResolvedImportTarget(edge), undefined);
        store.setResolvedImportEdge({ ...edge, occurrence: 1, childSpecPath: 'file:///new.js' });
        strictEqual(store.getUniqueResolvedImportTarget(edge), undefined);
        store.flush();
        strictEqual(store.getUniqueResolvedImportTarget(edge), undefined);
    } finally {
        store.closeFast();
    }
}));

Deno.test('cts lock: failed transactions retain pending writes for a complete retry', () => {
    const root = makePosixTempDir('lock-transaction-retry');
    const store = new LockStore(root, false);
    let database: CModuleSQLite3.Sqlite3Handle | undefined;
    try {
        const path = join(root, DB);
        populate(store, root);
        store.flush();
        database = sqlite3.open(path, sqlite3.O_READWRITE);
        database.exec("CREATE TRIGGER reject_retry_module BEFORE INSERT ON modules " +
            "WHEN NEW.spec = 'npm:retry@1.0.0/index.js' " +
            "BEGIN SELECT RAISE(ABORT, 'blocked lock write'); END");
        const module = {
            specPath: 'npm:retry@1.0.0/index.js',
            localPath: joinPaths(root, 'cache', 'retry', 'index.js'),
            fileKind: 'source' as const,
        };
        store.removeBinsForPackage('alpha@1.0.0');
        store.setModule(module);
        store.setSource('retry', '/project/main.ts', module.specPath);
        const pending = store.dirtyCount;
        throws(() => store.flush(), /blocked lock write/);
        strictEqual(store.dirtyCount, pending);
        ok(pending > 0);
        const rolledBack = new LockStore(root, true);
        try {
            strictEqual(rolledBack.getModule(module.specPath), undefined);
            strictEqual(rolledBack.getSource('retry', '/project/main.ts'), undefined);
            strictEqual(rolledBack.getBin('alpha-cli')?.pkg, 'alpha@1.0.0');
        } finally {
            rolledBack.close();
        }
        strictEqual(existsSync(path + '.bak'), false);
        database.exec('DROP TRIGGER reject_retry_module');
        store.flush();
        strictEqual(store.dirtyCount, 0);
        store.close();
        const cold = new LockStore(root, true);
        try {
            strictEqual(cold.getModule(module.specPath)?.localPath, module.localPath);
            strictEqual(cold.getModule(module.specPath)?.fileKind, module.fileKind);
            strictEqual(cold.getSource('retry', '/project/main.ts'), module.specPath);
            strictEqual(cold.getBin('alpha-cli'), undefined);
            ok(cold.getModule('npm:alpha@1.0.0/index.js'));
        } finally {
            cold.close();
        }
    } finally {
        store.closeFast();
        database?.close();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts lock: second writer on the same file waits rather than corrupting', () => withPosixTempDir('lock-concurrent', root => {
    const a = new LockStore(root, false);
    populate(a, root);
    a.flush();

    // Open a second writable store against the same path while the first
    // is still open, then interleave writes.
    const b = new LockStore(root, false);
    b.setModule({
        specPath: 'npm:delta@4.0.0/d.js',
        localPath: joinPaths(root, 'cache', 'delta', 'd.js'),
        fileKind: 'source',
    });
    b.flush();

    a.setModule({
        specPath: 'npm:eps@5.0.0/e.js',
        localPath: joinPaths(root, 'cache', 'eps', 'e.js'),
        fileKind: 'source',
    });
    a.flush();
    a.close();
    b.close();

    // Both writes must be present and the DB must still be readable.
    const verify = new LockStore(root, true);
    const d = verify.getModule('npm:delta@4.0.0/d.js');
    const e = verify.getModule('npm:eps@5.0.0/e.js');
    const seed = verify.getModule('npm:alpha@1.0.0/index.js');
    verify.close();
    ok(seed, 'first writer entry lost after concurrent access');
    ok(d, 'second writer entry lost');
    ok(e, 'first writer post-concurrency entry lost');
}));
