import { deepStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { withDatabase } from '../_helpers/sqlite';

const { DatabaseSync, Session, backup } = require('node:sqlite');

// ============================================================================
// sqlite (not sqlite3) — newer node:sqlite experimental API
// ============================================================================

Deno.test('sqlite upstream: DatabaseSync accepts Buffer and file URL paths', () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-sqlite-paths-' });
    try {
        for (const { path, name } of [
            { path: Buffer.from(`${dir}/buffer-path.db`), name: 'buffer' },
            { path: new URL(`file://${dir}/url-path.db`), name: 'url' },
        ]) {
            withDatabase(new DatabaseSync(path), db => {
                db.exec('CREATE TABLE test (name TEXT)');
                db.prepare('INSERT INTO test (name) VALUES (?)').run(name);
                deepStrictEqual(db.prepare('SELECT name FROM test').get(), { name, __proto__: null });
            });
        }
    } finally {
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test('sqlite: DatabaseSync.location is a prototype method matching Node', () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-sqlite-location-' });
    const dbPath = `${dir}/u.db`;
    let db: InstanceType<typeof DatabaseSync> | undefined;
    try {
        db = new DatabaseSync(dbPath);
        // Prototype method, not an own string property.
        strictEqual(Object.prototype.hasOwnProperty.call(db, 'location'), false);

        // Absolute, native separators; 'main' and a missing arg agree.
        const loc = db.location();
        ok(typeof loc === 'string');
        strictEqual(db.location('main'), loc);
        strictEqual(db.location(undefined), loc);
        strictEqual(db.location('temp'), null);
        strictEqual(db.location('nope'), null);
        strictEqual(db.location('MAIN'), loc);
        strictEqual(db.location('main\0ignored'), loc);
        strictEqual(db.location('\0main'), null);
        const attached = `${dir}/attached space.db`;
        db.prepare('ATTACH DATABASE ? AS attached').run(attached);
        const attachedLocation = db.location('AtTaChEd');
        strictEqual(attachedLocation, Deno.realPathSync(attached));
        db.exec("ATTACH DATABASE ':memory:' AS memory; CREATE TEMP TABLE ephemeral(value)");
        strictEqual(db.location('memory'), null);
        strictEqual(db.location('temp'), null);
        db.exec('DETACH DATABASE attached');
        strictEqual(db.location('attached'), null);
        strictEqual(attachedLocation, Deno.realPathSync(attached));

        for (const bad of [123, {}, null]) {
            throws(() => db.location(bad as never), (e: Error) => {
                ok(e instanceof TypeError);
                strictEqual((e as { code?: string }).code, 'ERR_INVALID_ARG_TYPE');
                return true;
            });
        }

        // The open check precedes the arg-type check.
        db.close();
        throws(() => db.location(), (e: Error) => {
            strictEqual((e as { code?: string }).code, 'ERR_INVALID_STATE');
            strictEqual(e.message, 'database is not open');
            return true;
        });
        throws(() => db.location(123 as never), (e: Error) => {
            strictEqual((e as { code?: string }).code, 'ERR_INVALID_STATE');
            return true;
        });
    } finally {
        if (db?.isOpen) db.close();
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test('sqlite: location is null without a backing file and fixed at open time', () => {
    // '' is a SQLite private temp database — also no reportable path.
    for (const source of [':memory:', '', 'file::memory:', 'file:cno-location-memory?mode=memory&cache=shared']) {
        withDatabase(new DatabaseSync(source), db => {
            strictEqual(db.location(), null);
        });
    }

    const dir = Deno.makeTempDirSync({ prefix: 'cno-sqlite-relative-' });
    const cwd = Deno.cwd();
    try {
        Deno.chdir(dir);
        withDatabase(new DatabaseSync('rel.db'), db => {
            const resolved = db.location();
            ok(typeof resolved === 'string' && resolved.endsWith('rel.db'));
            ok(resolved !== 'rel.db', 'relative path must be resolved absolute');
            // SQLite captures the path at open time, so a later chdir must not move it.
            Deno.chdir(cwd);
            strictEqual(db.location(), resolved);
        });
        const uri = pathToFileURL(`${dir}/uri database.db`);
        withDatabase(new DatabaseSync(uri.href), db => {
            strictEqual(db.location(), Deno.realPathSync(`${dir}/uri database.db`));
        });
    } finally {
        Deno.chdir(cwd);
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test('sqlite: non-file URL paths are rejected with ERR_INVALID_URL_SCHEME', () => {
    throws(() => new DatabaseSync(new URL('http://example.com/x.db')), (e: Error) => {
        ok(e instanceof TypeError);
        strictEqual((e as { code?: string }).code, 'ERR_INVALID_URL_SCHEME');
        strictEqual(e.message, 'The URL must be of scheme file:');
        return true;
    });
});

Deno.test('sqlite upstream: sqlite-type symbol and in-memory rows match Node shape', () => {
    const sqliteType = Symbol.for('sqlite-type');
    const db1 = new DatabaseSync(':memory:');
    const db2 = new DatabaseSync(':memory:');
    try {
        strictEqual(db1[sqliteType], 'node:sqlite');
        db1.exec('CREATE TABLE data(key INTEGER PRIMARY KEY)');
        db1.exec('INSERT INTO data (key) VALUES (1)');
        db2.exec('CREATE TABLE data(key INTEGER PRIMARY KEY)');
        db2.exec('INSERT INTO data (key) VALUES (2)');

        deepStrictEqual(db1.prepare('SELECT * FROM data').all(), [{ key: 1, __proto__: null }]);
        deepStrictEqual(db2.prepare('SELECT * FROM data').all(), [{ key: 2, __proto__: null }]);
    } finally {
        db1.close();
        db2.close();
    }
});

Deno.test('sqlite upstream: exec accepts batch statements', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec(`
            CREATE TABLE one(id INTEGER PRIMARY KEY);
            CREATE TABLE two(id INTEGER PRIMARY KEY);
        `);
        deepStrictEqual(
            db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
            [{ name: 'one', __proto__: null }, { name: 'two', __proto__: null }],
        );
    });
});

Deno.test('sqlite: object rows, array rows and ordered iteration', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE g (id INTEGER PRIMARY KEY, val TEXT)');
        const inserted = db.prepare('INSERT INTO g (val) VALUES (?)').run('x');
        deepStrictEqual(inserted, { changes: 1, lastInsertRowid: 1 });

        const arrayStatement = db.prepare('SELECT id, val FROM g');
        arrayStatement.setReturnArrays(true);
        deepStrictEqual(arrayStatement.get(), [1, 'x']);

        db.prepare('INSERT INTO g (val) VALUES (?)').run('y');
        const row = db.prepare('SELECT id, val FROM g ORDER BY id').get();
        strictEqual(row.id, 1);
        strictEqual(row.val, 'x');

        const iter = db.prepare('SELECT val FROM g ORDER BY id').iterate();
        const rows = Array.from(iter);
        deepStrictEqual(rows, [{ val: 'x', __proto__: null }, { val: 'y', __proto__: null }]);
        deepStrictEqual(iter.next(), { done: true, value: null });
        const duplicates = db.prepare('SELECT 1 AS x, 2 AS x, 3 AS [1], 4 AS [0]');
        duplicates.setReturnArrays(true);
        deepStrictEqual(duplicates.get(), [1, 2, 3, 4]);
        deepStrictEqual(duplicates.all(), [[1, 2, 3, 4]]);
        deepStrictEqual([...duplicates.iterate()], [[1, 2, 3, 4]]);
    });
});

Deno.test('sqlite: cursors advance lazily, invalidate on execution and reset on return', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        let calls = 0;
        db.function('visit_row', (value: number) => { calls++; return value; });
        const statement = db.prepare('SELECT visit_row(:value) AS value UNION ALL SELECT visit_row(2)');
        strictEqual(statement.get({ value: 7 }).value, 7);
        strictEqual(calls, 1);
        strictEqual(statement.get().value, null);
        const iterator = statement.iterate({ value: 9 });
        const before = calls;
        strictEqual(iterator[Symbol.iterator](), iterator);
        strictEqual(calls, before);
        deepStrictEqual(iterator.next(), { done: false, value: { value: 9, __proto__: null } });
        strictEqual(calls, before + 1);
        statement.setReturnArrays(true);
        statement.columns();
        deepStrictEqual(iterator.next(), { done: false, value: [2] });
        deepStrictEqual(iterator.return(), { done: true, value: null });
        deepStrictEqual(iterator.next(), { done: true, value: null });
        strictEqual(calls, before + 2);

        const invalidated = statement.iterate();
        const active = statement.iterate({ value: 11 });
        const invalid = { code: 'ERR_INVALID_STATE', message: 'iterator was invalidated' };
        throws(() => invalidated.next(), invalid);
        deepStrictEqual(invalidated.return(), { done: true, value: null });
        deepStrictEqual(active.next(), { done: false, value: [11] });
        throws(() => statement.get({ value: {} }), TypeError);
        throws(() => active.next(), invalid);
        deepStrictEqual(active.return(), { done: true, value: null });
        deepStrictEqual(active.next(), { done: true, value: null });

        const wide = db.prepare('SELECT 1 AS value UNION ALL SELECT 9007199254740993');
        const numbers = wide.iterate();
        deepStrictEqual(numbers.next().value, { value: 1, __proto__: null });
        wide.setReadBigInts(true);
        deepStrictEqual(numbers.next().value, { value: 9007199254740993n, __proto__: null });
        deepStrictEqual(numbers.next(), { done: true, value: null });
        wide.get();
        deepStrictEqual(numbers.next(), { done: true, value: null });
        wide.setReadBigInts(false);
        const tooWide = wide.iterate();
        tooWide.next();
        throws(() => tooWide.next(), { code: 'ERR_OUT_OF_RANGE' });
        deepStrictEqual(tooWide.next(), { done: true, value: null });

        const reentrant = db.prepare('SELECT :value AS value');
        strictEqual(reentrant.get({ get value() {
            throws(() => reentrant.get(), { code: 'ERR_INVALID_STATE', message: 'statement is already being executed' });
            return 5;
        } }).value, 5);
        db.function('change_row_flags', () => {
            callbackRows.setReturnArrays(true);
            callbackRows.setReadBigInts(true);
            return 3n;
        });
        const callbackRows = db.prepare('SELECT change_row_flags() AS value');
        deepStrictEqual(callbackRows.get(), { value: 3, __proto__: null });
        callbackRows.setReturnArrays(false);
        callbackRows.setReadBigInts(false);
        const callbackIterator = callbackRows.iterate();
        deepStrictEqual(callbackIterator.next(), { done: false, value: [3n] });
        callbackIterator.return();

        for (const method of ['get', 'all'] as const) {
            for (const returnInvalidated of [false, true]) {
                let firstCall = true;
                db.function('change_row_flags_once', () => {
                    if (firstCall) {
                        firstCall = false;
                        transientRows.setReturnArrays(true);
                        transientRows.setReadBigInts(true);
                    }
                    return 3n;
                });
                const transientRows = db.prepare('SELECT change_row_flags_once() AS value');
                const expected = { value: 3, __proto__: null };
                deepStrictEqual(transientRows[method](), method === 'get' ? expected : [expected]);
                transientRows.setReturnArrays(false);
                transientRows.setReadBigInts(false);
                const stale = transientRows.iterate();
                const current = transientRows.iterate();
                if (returnInvalidated) {
                    transientRows.setReturnArrays(true);
                    transientRows.setReadBigInts(true);
                    const returned = stale.return();
                    strictEqual(returned.done, true);
                    strictEqual(returned.value, null);
                    transientRows.setReturnArrays(false);
                    transientRows.setReadBigInts(false);
                }
                const next = current.next();
                strictEqual(next.done, false);
                deepStrictEqual(next.value, expected);
                current.return();
            }
        }
    });
});

Deno.test('sqlite: StatementSync setReadBigInts returns bigint rowids', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, val TEXT)');
        const stmt = db.prepare('INSERT INTO big (val) VALUES (?)');
        stmt.setReadBigInts(true);
        const result = stmt.run('x');
        strictEqual(result.lastInsertRowid, 1n);

        const select = db.prepare('SELECT id FROM big');
        deepStrictEqual(select.get(), { id: 1, __proto__: null });
        select.setReadBigInts(true);
        deepStrictEqual(select.get(), { id: 1n, __proto__: null });
        strictEqual(select.sourceSQL, 'SELECT id FROM big');
        strictEqual(select.expandedSQL, 'SELECT id FROM big');
    });
});

Deno.test('sqlite upstream: numbered positional parameters can be reused and reordered', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec(`
            CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL
            );
            CREATE TABLE nodes (
                id INTEGER PRIMARY KEY,
                parent_id INTEGER
            );
            CREATE TABLE order_test(a TEXT, b TEXT);
            INSERT INTO nodes (id, parent_id) VALUES (1, NULL), (2, 1), (3, 1), (4, 2);
        `);

        const inserted = db.prepare('INSERT INTO users (name, email) VALUES (?1, ?2)').run('Alice', 'alice@example.com');
        strictEqual(inserted.changes, 1);
        deepStrictEqual(
            db.prepare('SELECT name, email FROM users WHERE id = 1').get(),
            { name: 'Alice', email: 'alice@example.com', __proto__: null },
        );

        deepStrictEqual(
            db.prepare('SELECT * FROM nodes WHERE id = ?1 OR parent_id = ?1 ORDER BY id').all(1),
            [
                { id: 1, parent_id: null, __proto__: null },
                { id: 2, parent_id: 1, __proto__: null },
                { id: 3, parent_id: 1, __proto__: null },
            ],
        );

        db.prepare('INSERT INTO order_test (a, b) VALUES (?2, ?1)').run('first_arg', 'second_arg');
        deepStrictEqual(
            db.prepare('SELECT a, b FROM order_test').get(),
            { a: 'second_arg', b: 'first_arg', __proto__: null },
        );
    });
});

Deno.test('sqlite upstream: named parameters support bare names and unknown-name filtering', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE named (id INTEGER PRIMARY KEY, variable1 TEXT NOT NULL, variable2 INT NOT NULL)');
        const stmt = db.prepare(
            'INSERT INTO named (variable1, variable2) VALUES (:variable1, :variable2)',
        );

        strictEqual(stmt.run({ variable1: 'first', variable2: 1 }).changes, 1);
        throws(() => stmt.run({ variable1: 'bad', variable2: 2, variable3: 'extra' }));

        stmt.setAllowUnknownNamedParameters(true);
        strictEqual(stmt.run({ variable1: 'second', variable2: 2, variable3: 'ignored' }).changes, 1);

        stmt.setAllowBareNamedParameters(false);
        throws(() => stmt.run({ variable1: 'third', variable2: 3 }));
        strictEqual(stmt.run({ ':variable1': 'third', ':variable2': 3 }).changes, 1);

        deepStrictEqual(
            db.prepare('SELECT variable1, variable2 FROM named ORDER BY id').all(),
            [
                { variable1: 'first', variable2: 1, __proto__: null },
                { variable1: 'second', variable2: 2, __proto__: null },
                { variable1: 'third', variable2: 3, __proto__: null },
            ],
        );
    });
});

Deno.test('sqlite upstream: empty blobs and large integer rows keep Node shapes', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE blobs (data BLOB NOT NULL)');
        db.prepare('INSERT INTO blobs (data) VALUES (?)').run(new Uint8Array([]));
        deepStrictEqual(db.prepare('SELECT data FROM blobs').get(), { data: new Uint8Array([]), __proto__: null });

        deepStrictEqual(db.prepare('SELECT 2147483648').get(), { '2147483648': 2147483648, __proto__: null });
    });
});

Deno.test('sqlite: ArrayBuffer views bind as blob bytes', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE blobs (data BLOB NOT NULL)');
        const backing = new Uint8Array([9, 1, 2, 8]);
        db.prepare('INSERT INTO blobs (data) VALUES (?)').run(new DataView(backing.buffer, 1, 2));
        db.prepare('INSERT INTO blobs (data) VALUES (?)').run(new Uint8ClampedArray([3, 4]));
        db.prepare('INSERT INTO blobs (data) VALUES (?)').run(new Uint8Array([5, 6]).buffer);
        deepStrictEqual(
            db.prepare('SELECT data FROM blobs ORDER BY rowid').all().map((row: { data: Uint8Array }) => Array.from(row.data)),
            [[1, 2], [3, 4], [5, 6]],
        );
    });
});

Deno.test('sqlite upstream: reset after reads does not lock later schema changes', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE foo(a integer, b text)');
        db.exec('CREATE TABLE bar(a integer, b text)');
        const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
        deepStrictEqual(stmt.get(), { name: 'bar', __proto__: null });
        db.exec('DROP TABLE IF EXISTS foo');
        deepStrictEqual(db.prepare("SELECT name FROM sqlite_master WHERE name='foo'").all(), []);
    });
});

Deno.test('sqlite: DatabaseSync isTransaction toggles around BEGIN/COMMIT', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        strictEqual(db.isTransaction, false);
        db.exec('BEGIN');
        strictEqual(db.isTransaction, true);
        db.exec('COMMIT');
        strictEqual(db.isTransaction, false);
    });
});

Deno.test('sqlite: DatabaseSync.function registers UDF and SELECT uses it', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE nums(x INTEGER); INSERT INTO nums VALUES (3), (5)');
        db.function('js_double', (x: number) => x * 2);
        const rows = db.prepare('SELECT js_double(x) AS d FROM nums ORDER BY x').all();
        deepStrictEqual(rows, [{ d: 6, __proto__: null }, { d: 10, __proto__: null }]);

        db.function('js_add', (a: number, b: number) => a + b);
        strictEqual(db.prepare('SELECT js_add(?, ?) AS s').get(10, 7)?.s, 17);

        db.function('greet', { deterministic: true }, (n: string) => `hi ${n}`);
        strictEqual(db.prepare('SELECT greet(?) AS g').get('bob')?.g, 'hi bob');

        db.function('sumall', { varargs: true }, (...args: number[]) => args.reduce((s, x) => s + x, 0));
        strictEqual(db.prepare('SELECT sumall(1, 2, 3, 4) AS v').get()?.v, 10);
    });
});

Deno.test('sqlite: function validates arguments and boolean options', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        throws(() => (db.function as any)('x'), TypeError);
        throws(() => (db.function as any)('', () => 1), TypeError);
        throws(() => (db.function as any)('null_options', null, () => 1), TypeError);
        throws(() => (db.function as any)('undefined_options', undefined, () => 1), TypeError);

        for (const name of ['deterministic', 'directOnly', 'varargs', 'useBigIntArguments']) {
            for (const value of [null, 0, 1, 'true', {}]) {
                throws(() => (db.function as any)(`invalid_${name}`, { [name]: value }, () => 1), TypeError);
            }
            (db.function as any)(`undefined_${name}`, { [name]: undefined }, () => 1);
        }

        const options: any[] = [];
        Reflect.set(options, 'varargs', true);
        db.function('array_options', options as any, (...values: number[]) => values.length);
        strictEqual(db.prepare('SELECT array_options(1, 2, 3) AS value').get()?.value, 3);
    });
});

Deno.test('sqlite: UDF arguments preserve embedded NUL and reject unsafe integers', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        let textCodes: number[] = [];
        db.function('inspect_text', (value: string) => {
            textCodes = [...value].map(character => character.charCodeAt(0));
            return value.length;
        });
        strictEqual(db.prepare("SELECT inspect_text(char(97, 0, 98)) AS value").get()?.value, 3);
        deepStrictEqual(textCodes, [97, 0, 98]);

        let calls = 0;
        db.function('inspect_integer', (value: number) => {
            calls++;
            return String(value);
        });
        strictEqual(
            db.prepare('SELECT inspect_integer(9007199254740991) AS value').get()?.value,
            '9007199254740991',
        );
        throws(() => db.prepare('SELECT inspect_integer(9007199254740992)').get());
        strictEqual(calls, 1);

        db.function('inspect_bigint', { useBigIntArguments: true }, (value: bigint) => `${typeof value}:${value}`);
        strictEqual(
            db.prepare('SELECT inspect_bigint(9007199254740992) AS value').get()?.value,
            'bigint:9007199254740992',
        );
    });
});

Deno.test('sqlite: UDF replacement and failed registration keep callback state valid', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        for (let i = 0; i < 64; i++) db.function('replace_me', () => i);
        strictEqual(db.prepare('SELECT replace_me() AS value').get()?.value, 63);

        throws(() => db.function('x'.repeat(256), () => 1));
        throws(() => db.aggregate('x'.repeat(256), { start: 0, step: (acc: number) => acc }));
        strictEqual(db.prepare('SELECT replace_me() AS value').get()?.value, 63);
    });
});

Deno.test('sqlite: directOnly functions reject indirect schema use', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.function('secret_value', { directOnly: true }, () => 7);
        db.exec('CREATE VIEW secret_view AS SELECT secret_value() AS value');
        strictEqual(db.prepare('SELECT secret_value() AS value').get()?.value, 7);
        throws(() => db.prepare('SELECT value FROM secret_view').get());
    });
});

Deno.test('sqlite: backup copies rows to destination path', async () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-sqlite-backup-' });
    const srcPath = `${dir}/src.db`;
    const db = new DatabaseSync(srcPath);
    try {
        db.exec("CREATE TABLE t(x TEXT, n INT); INSERT INTO t VALUES ('hi', 1), ('yo', 2)");
        for (const explicitOptions of [false, true]) {
            const destPath = `${dir}/${explicitOptions ? 'explicit' : 'default'}.db`;
            const reads: string[] = [];
            const updates: { totalPages: number; remainingPages: number }[] = [];
            let returned = false;
            const options = {
                get rate() { reads.push('rate'); return 1; },
                get source() { reads.push('source'); return 'main'; },
                get target() { reads.push('target'); return 'main'; },
                get progress() {
                    reads.push('progress');
                    return function(this: unknown, info: { totalPages: number; remainingPages: number }) {
                        strictEqual(this, null);
                        strictEqual(returned, true);
                        deepStrictEqual(Object.keys(info), ['totalPages', 'remainingPages']);
                        ok(info.remainingPages > 0 && info.remainingPages < info.totalPages);
                        updates.push(info);
                    };
                },
            };
            const pending = explicitOptions ? backup(db, destPath, options) : backup(db, destPath);
            returned = true;
            const pages = await pending;
            ok(typeof pages === 'number');
            ok(pages > 0);
            if (explicitOptions) {
                deepStrictEqual(reads, ['rate', 'source', 'target', 'progress']);
                strictEqual(updates.length, pages - 1);
                strictEqual(updates.at(-1)?.remainingPages, 1);
            }
            withDatabase(new DatabaseSync(destPath), dest => {
                deepStrictEqual(
                    dest.prepare('SELECT * FROM t ORDER BY n').all(),
                    [{ x: 'hi', n: 1, __proto__: null }, { x: 'yo', n: 2, __proto__: null }],
                );
            });
        }
        const bytePath = runInNewContext('new Uint8Array(bytes)', { bytes: [...Buffer.from(`${dir}/realm.db`)] });
        ok(await backup(db, bytePath) > 0);
        const functionOptions = Object.assign(() => {}, { rate: 1 });
        ok(await backup(db, `${dir}/function-options.db`, functionOptions) > 0);
        const url = pathToFileURL(`${dir}/url.db`);
        url.pathname += '%00ignored';
        ok(await backup(db, url) > 0);
        withDatabase(new DatabaseSync(`${dir}/url.db`), copy => {
            strictEqual(copy.prepare('SELECT count(*) AS total FROM t').get().total, 2);
        });
    } finally {
        db.close();
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test('sqlite: backup validates arguments before returning its promise', () => {
    const db = new DatabaseSync(':memory:');
    try {
        const invalidType = { code: 'ERR_INVALID_ARG_TYPE' };
        throws(() => backup({}, 'unused.db'), invalidType);
        for (const path of [undefined, null, {}, 'nul\0path', new Uint8Array([0])]) {
            throws(() => backup(db, path), invalidType);
        }
        for (const options of [null, 1, { rate: null }, { rate: -0 }, { rate: 1.5 }, { rate: 2 ** 31 }, { source: null }, { target: 3 }, { progress: null }]) {
            throws(() => backup(db, 'unused.db', options), invalidType);
        }
        for (const rate of [-1, 0]) throws(() => backup(db, 'unused.db', { rate }), { code: 'ERR_OUT_OF_RANGE' });
        db.close();
        throws(() => backup(db, 'unused.db', null), { code: 'ERR_INVALID_STATE' });
    } finally {
        if (db.isOpen) db.close();
    }
});

Deno.test({ name: 'sqlite: backup yields through source and target locks and releases failed copies', timeout: 10000 }, async () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-sqlite-online-backup-' });
    const db = new DatabaseSync(':memory:');
    let target: InstanceType<typeof DatabaseSync> | undefined;
    let release: ReturnType<typeof setTimeout> | undefined;
    try {
        db.exec('PRAGMA page_size=512; CREATE TABLE item(value); INSERT INTO item VALUES (randomblob(6000))');
        for (const mode of ['source', 'target'] as const) {
            const path = `${dir}/${mode}.db`;
            if (mode === 'source') db.exec('BEGIN; INSERT INTO item VALUES (1)');
            else {
                target = new DatabaseSync(path);
                target.exec('CREATE TABLE previous(value); BEGIN EXCLUSIVE; INSERT INTO previous VALUES (1)');
            }
            let released = false;
            release = setTimeout(() => {
                (mode === 'source' ? db : target).exec('ROLLBACK');
                released = true;
            }, 20);
            const pages = await backup(db, path, { rate: 1 });
            strictEqual(released, true);
            ok(pages > 1);
            clearTimeout(release);
            target?.close();
            target = undefined;
            withDatabase(new DatabaseSync(path), copy => {
                strictEqual(copy.prepare('SELECT count(*) AS total FROM item').get().total, 1);
            });
        }

        const path = `${dir}/cancelled.db`;
        const marker = Object.assign(new Error('progress failure'), { errno: 19 });
        await rejects(backup(db, path, { rate: 1, progress() { throw marker; } }), error => error === marker);
        withDatabase(new DatabaseSync(path), copy => {
            copy.exec('CREATE TABLE after_failure(value)');
        });
        strictEqual(db.prepare('SELECT count(*) AS total FROM item').get().total, 1);
        for (const options of [{ source: 'missing' }, { target: 'missing' }]) {
            await rejects(backup(db, `${dir}/missing.db`, options), {
                code: 'ERR_SQLITE_ERROR',
                message: 'unknown database missing',
            });
        }
    } finally {
        clearTimeout(release);
        target?.close();
        db.close();
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test('sqlite: backup retains its original connection across close and reopen', async () => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-sqlite-backup-lifetime-' });
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('PRAGMA page_size=512; CREATE TABLE original(value); INSERT INTO original VALUES (randomblob(6000))');
        let visits = 0;
        const path = `${dir}/retained.db`;
        const pending = backup(db, path, { rate: 1, progress() {
            if (visits++ === 0) {
                db.close();
                db.open();
                db.exec('CREATE TABLE replacement(value)');
            }
        } });
        const pages = await pending;
        strictEqual(visits, pages - 1);
        withDatabase(new DatabaseSync(path), copy => {
            strictEqual(copy.prepare('SELECT count(*) AS total FROM original').get().total, 1);
            throws(() => copy.prepare('SELECT * FROM replacement'));
        });
        db.prepare('SELECT * FROM replacement').all();
        throws(() => db.prepare('SELECT * FROM original'));
    } finally {
        if (db.isOpen) db.close();
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test('sqlite: DatabaseSync.aggregate registers UDF and SELECT uses it', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE nums(x INTEGER); INSERT INTO nums VALUES (1), (2), (3)');
        db.aggregate('mysum', {
            start: 0,
            step: (acc: number, x: number) => acc + x,
            result: (acc: number) => acc,
        });
        strictEqual(db.prepare('SELECT mysum(x) AS s FROM nums').get()?.s, 6);

        // empty group still returns start via result
        db.exec('DELETE FROM nums');
        strictEqual(db.prepare('SELECT mysum(x) AS s FROM nums').get()?.s, 0);

        db.exec("CREATE TABLE words(s TEXT); INSERT INTO words VALUES ('a'), ('b')");
        db.aggregate('myjoin', {
            start: () => [] as string[],
            step: (acc: string[], x: string) => {
                acc.push(x);
                return acc;
            },
            result: (acc: string[]) => acc.join(','),
        });
        strictEqual(db.prepare('SELECT myjoin(s) AS j FROM words').get()?.j, 'a,b');
    });
});

Deno.test('sqlite: aggregate validates arguments and options and coerces results', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        throws(() => (db.aggregate as any)('x', { start: 0 }), TypeError);
        throws(() => (db.aggregate as any)('', { start: 0, step: () => 0 }), TypeError);
        throws(() => (db.aggregate as any)('null_inverse', { start: 0, step: () => 0, inverse: null }), TypeError);

        for (const name of ['directOnly', 'varargs', 'useBigIntArguments']) {
            for (const value of [null, 0, 1, 'true', {}]) {
                throws(() => (db.aggregate as any)(`invalid_${name}`, {
                    start: 0,
                    step: (acc: number) => acc,
                    [name]: value,
                }), TypeError);
            }
        }

        for (const [index, result] of [null, 0, 'ignored', {}].entries()) {
            db.aggregate(`ignored_result_${index}`, {
                start: 0,
                step: (acc: number, value: number) => acc + value,
                result,
            });
            strictEqual(db.prepare(`SELECT ignored_result_${index}(x) AS value FROM (
                SELECT 1 AS x UNION ALL SELECT 2
            )`).get()?.value, 3);
        }

        const options: any[] = [];
        Reflect.set(options, 'start', 0);
        Reflect.set(options, 'step', (acc: number, value: number) => acc + value);
        db.aggregate('array_aggregate_options', options as any);
        strictEqual(db.prepare('SELECT array_aggregate_options(4) AS value').get()?.value, 4);
    });
});

Deno.test('sqlite: aggregate inverse supports sliding windows', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE nums(x INTEGER); INSERT INTO nums VALUES (1), (2), (3)');
        db.aggregate('rolling_sum', {
            start: 0,
            step: (acc: number, value: number) => acc + value,
            inverse: (acc: number, value: number) => acc - value,
            result: (acc: number) => acc,
        });
        deepStrictEqual(
            db.prepare(`
                SELECT x, rolling_sum(x) OVER (
                    ORDER BY x ROWS BETWEEN 1 PRECEDING AND CURRENT ROW
                ) AS sum
                FROM nums
            `).all(),
            [
                { x: 1, sum: 1, __proto__: null },
                { x: 2, sum: 3, __proto__: null },
                { x: 3, sum: 5, __proto__: null },
            ],
        );
    });
});

Deno.test('sqlite: Session rejects public construction', () => {
    throws(() => new Session(), { code: 'ERR_ILLEGAL_CONSTRUCTOR', message: 'Illegal constructor' });
    throws(() => Session(), { code: 'ERR_ILLEGAL_CONSTRUCTOR', message: 'Illegal constructor' });
});

Deno.test('sqlite: sessions export independent changesets and patchsets and invalidate with their connection', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        let session;
        try { session = db.createSession(); } catch (error) {
            strictEqual(error.code, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
            throws(() => db.applyChangeset(new Uint8Array()), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
            return;
        }
        const reads: string[] = [];
        ok(session instanceof Session);
        strictEqual(session.constructor, Session);
        const scoped = db.createSession({
            get table() { reads.push('table'); return 'tracked'; },
            get db() { reads.push('db'); return 'main'; },
        });
        const target = new DatabaseSync(':memory:');
        const patchTarget = new DatabaseSync(':memory:');
        try {
            deepStrictEqual(reads, ['table', 'db']);
            strictEqual(db.createSession.length, 0);
            const sql = "CREATE TABLE tracked(id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE ignored(id INTEGER PRIMARY KEY); INSERT INTO tracked VALUES (1, 'before'), (2, 'delete')";
            db.exec(sql);
            target.exec(sql);
            patchTarget.exec(sql);
            session.close();
            session = db.createSession();
            db.exec("UPDATE tracked SET value = 'after' WHERE id = 1; DELETE FROM tracked WHERE id = 2; INSERT INTO tracked VALUES (3, 'added'); INSERT INTO ignored VALUES (9)");
            const changeset = session.changeset();
            const patchset = session.patchset();
            ok(changeset instanceof Uint8Array);
            strictEqual(Buffer.isBuffer(changeset), false);
            ok(changeset.length > 0 && patchset.length > 0);
            const intact = session.changeset();
            changeset.fill(0);
            deepStrictEqual(session.changeset(), intact);
            strictEqual(target.applyChangeset(intact), true);
            strictEqual(patchTarget.applyChangeset(patchset), true);
            for (const destination of [target, patchTarget]) {
                deepStrictEqual(destination.prepare('SELECT * FROM tracked ORDER BY id').all(), [
                    { id: 1, value: 'after', __proto__: null },
                    { id: 3, value: 'added', __proto__: null },
                ]);
                strictEqual(destination.prepare('SELECT id FROM ignored').get().id, 9);
            }
            const filtered = new DatabaseSync(':memory:');
            try {
                filtered.exec('CREATE TABLE tracked(id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE ignored(id INTEGER PRIMARY KEY)');
                strictEqual(filtered.applyChangeset(scoped.changeset()), true);
                strictEqual(filtered.prepare('SELECT count(*) AS total FROM ignored').get().total, 0);
            } finally { filtered.close(); }
            session.close();
            throws(() => session.close(), { code: 'ERR_INVALID_STATE', message: 'session is not open' });
            throws(() => session.patchset(), { code: 'ERR_INVALID_STATE' });
            session[Symbol.dispose]();
            scoped.close();
            session = db.createSession();
            db.exec('BEGIN; INSERT INTO ignored VALUES (10); ROLLBACK');
            strictEqual(session.changeset().length, 0);
            db.close();
            throws(() => session.changeset(), { code: 'ERR_INVALID_STATE', message: 'database is not open' });
            db.open();
            throws(() => session.changeset(), { code: 'ERR_INVALID_STATE', message: 'session is not open' });
            session[Symbol.dispose]();
        } finally {
            session[Symbol.dispose]();
            scoped[Symbol.dispose]();
            target.close();
            patchTarget.close();
        }
    });
});

Deno.test('sqlite: changeset callbacks preserve bytes, conflicts and exception identity', () => {
    const source = new DatabaseSync(':memory:');
    const target = new DatabaseSync(':memory:');
    let session;
    try {
        try { session = source.createSession(); } catch (error) {
            strictEqual(error.code, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
            return;
        }
        const sql = 'CREATE TABLE item(id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE other(id INTEGER PRIMARY KEY)';
        source.exec(sql);
        target.exec(sql);
        source.exec("INSERT INTO item VALUES (1, 'source'); INSERT INTO other VALUES (7)");
        const bytes = session.changeset();
        const reads: string[] = [];
        const tables: string[] = [];
        const filter = function(this: unknown, table: string) {
            strictEqual(this, null);
            tables.push(table);
            bytes.fill(0);
            throws(() => target.close(), { code: 'ERR_INVALID_STATE', message: 'database cannot be closed while in a callback' });
            strictEqual(target.isOpen, true);
            return true;
        };
        strictEqual(target.applyChangeset(bytes, {
            get onConflict() { reads.push('onConflict'); return undefined; },
            get filter() { reads.push('filter'); return filter; },
        }), true);
        deepStrictEqual(reads, ['onConflict', 'filter']);
        deepStrictEqual(tables.sort(), ['item', 'other']);
        const intact = session.changeset();
        strictEqual(target.applyChangeset(intact), false);
        let conflicts = 0;
        strictEqual(target.applyChangeset(intact, { onConflict: function(this: unknown, reason: number) {
            strictEqual(this, null);
            strictEqual(reason, 3);
            conflicts++;
            return 0;
        } }), true);
        strictEqual(conflicts, 2);
        for (const callback of ['filter', 'onConflict'] as const) {
            for (const marker of [undefined, { marker: true }, Object.assign(new Error('callback'), { errno: 19 })]) {
                let caught = false;
                try { target.applyChangeset(intact, { [callback]() { throw marker; } }); } catch (error) {
                    caught = true;
                    strictEqual(error, marker);
                    if (marker instanceof Error) strictEqual('code' in marker, false);
                }
                strictEqual(caught, true);
            }
        }
        for (const decision of [undefined, null, -0, -1, 3, '0', true]) {
            throws(() => target.applyChangeset(intact, { onConflict() { return decision; } }), { code: 'ERR_SQLITE_ERROR', errcode: 21 });
        }
        strictEqual(target.applyChangeset(intact, Object.create({ filter: 1, onConflict() { return 0; } })), true);
        for (const options of [null, 1, { filter: undefined }, { filter: null }, { onConflict: null }]) {
            throws(() => target.applyChangeset(new Uint8Array(), options), { code: 'ERR_INVALID_ARG_TYPE' });
        }
        for (const changeset of [null, [], new ArrayBuffer(0), new DataView(new ArrayBuffer(0)), new Uint16Array()]) {
            throws(() => target.applyChangeset(changeset), { code: 'ERR_INVALID_ARG_TYPE' });
        }
        const crossRealm = runInNewContext('new Uint8Array()');
        strictEqual(target.applyChangeset(crossRealm), true);
        throws(() => target.applyChangeset(new Uint8Array([1])), error => {
            strictEqual(error.code, 'ERR_SQLITE_ERROR');
            strictEqual(error.errcode, 11);
            deepStrictEqual(Object.keys(error).sort(), ['code', 'errcode']);
            return true;
        });
    } finally {
        session?.[Symbol.dispose]();
        source.close();
        target.close();
    }
});

// Node finalizes outstanding statements when the database closes, so every
// later use reports ERR_INVALID_STATE. The native binding does not finalize,
// and the sqlite3_stmt kept serving cached rows after its connection was gone —
// a statement outliving its database. Measured against node v24.18.0.
Deno.test('sqlite: closing invalidates the database and outstanding statements', () => {
    const db = new DatabaseSync(':memory:', { open: false });
    strictEqual(db.isOpen, false);
    db.open();
    strictEqual(db.isOpen, true);
    db.exec('CREATE TABLE t(a INTEGER); INSERT INTO t VALUES(11); INSERT INTO t VALUES(22);');
    const stmt = db.prepare('SELECT a FROM t ORDER BY a');
    const outstanding = stmt.iterate();

    // Sanity: the statement works while the database is open. Rows have a null
    // prototype in Node too, so compare values rather than shape.
    strictEqual(JSON.stringify(stmt.all()), '[{"a":11},{"a":22}]');

    db.close();
    strictEqual(db.isOpen, false);

    const invalidState = (err: unknown): boolean => {
        const e = err as { code?: string };
        return e?.code === 'ERR_INVALID_STATE';
    };
    throws(() => db.close(), invalidState);
    throws(() => db.exec('CREATE TABLE t(a)'), invalidState);
    throws(() => db.prepare('SELECT 1'), invalidState);
    throws(() => stmt.get(), invalidState);
    throws(() => stmt.all(), invalidState);
    throws(() => stmt.run(), invalidState);
    throws(() => stmt.iterate(), invalidState);
    throws(() => stmt.columns(), invalidState);
    throws(() => outstanding.next(), invalidState);
    throws(() => outstanding.return(), invalidState);
    db.open();
    try {
        throws(() => stmt.get(), invalidState);
        throws(() => outstanding.next(), invalidState);
    } finally {
        db.close();
    }

    // sourceSQL is a cached string in Node too, so it stays readable.
    strictEqual(stmt.sourceSQL, 'SELECT a FROM t ORDER BY a');
});

// ============================================================================
// Data-corruption regressions. Every database here is :memory: on purpose —
// sqlite3.open's win32 VFS omits FILE_SHARE_DELETE, so a file-backed db cannot
// be unlinked while open and teardown noise would masquerade as a failure.
// ============================================================================

Deno.test('sqlite: a NUL byte does not truncate text', () => withDatabase(new DatabaseSync(':memory:'), db => {
    db.exec('CREATE TABLE n (v TEXT)');
    db.prepare('INSERT INTO n VALUES (?)').run('a\0b');
    const row = db.prepare('SELECT v FROM n').get() as { v: string };

    // Before: the read path used JS_NewString (strlen), so this was 'a'. SQLite
    // stores text with an explicit length, so the NUL was never the limit.
    strictEqual(row.v.length, 3);
    deepStrictEqual([...row.v].map(c => c.charCodeAt(0)), [97, 0, 98]);
    strictEqual(db.prepare('SELECT ? AS s').get('\0')?.s, '\0');
    strictEqual((db.prepare('SELECT ? AS s').get('a\0\0b\0c') as { s: string }).s.length, 6);
    // Byte count, not UTF-16 length: the guard must survive multi-byte text.
    strictEqual((db.prepare('SELECT ? AS s').get('é\0😀') as { s: string }).s.length, 4);
}));

Deno.test('sqlite: BigInt binds in range and throws outside it', () => withDatabase(new DatabaseSync(':memory:'), db => {

    // Before: an inline BigInt carried JS_TAG_SHORT_BIG_INT and fell through to
    // the default case, so 42n was rejected while out-of-range values bound
    // silently mod 2**64 — exactly inverted.
    strictEqual((db.prepare('SELECT ? AS v').get(42n) as { v: number }).v, 42);
    strictEqual((db.prepare('SELECT ? AS v').get(0n) as { v: number }).v, 0);
    strictEqual((db.prepare('SELECT ? AS v').get(-42n) as { v: number }).v, -42);
    strictEqual((db.prepare('SELECT typeof(?) AS t').get(42n) as { t: string }).t, 'integer');

    const tooLarge = (err: unknown) => (err as { code?: string })?.code === 'ERR_INVALID_ARG_VALUE'
        && err instanceof TypeError;
    throws(() => db.prepare('SELECT ?').get(2n ** 63n), tooLarge);
    throws(() => db.prepare('SELECT ?').get(2n ** 64n + 5n), tooLarge);
    throws(() => db.prepare('SELECT ?').get(-(2n ** 63n) - 1n), tooLarge);
    // The int64 boundaries themselves must still bind.
    strictEqual((db.prepare('SELECT CAST(? AS TEXT) AS v').get(9223372036854775807n) as { v: string }).v,
        '9223372036854775807');
    strictEqual((db.prepare('SELECT CAST(? AS TEXT) AS v').get(-9223372036854775808n) as { v: string }).v,
        '-9223372036854775808');
}));

Deno.test('sqlite: native failures preserve extended codes and argument error boundaries', () => withDatabase(new DatabaseSync(':memory:'), db => {
    db.exec('CREATE TABLE u (k INTEGER PRIMARY KEY, v TEXT UNIQUE, nn TEXT NOT NULL, ck INTEGER CHECK (ck > 5));'
        + 'CREATE TABLE child (id INTEGER, parent INTEGER REFERENCES u(k));');
    db.exec("INSERT INTO u (k, v, nn, ck) VALUES (1, 'a', 'x', 10)");
    db.exec('PRAGMA foreign_keys = ON');
    const failures = [
        [() => db.exec("INSERT INTO u (k, v, nn, ck) VALUES (2, 'a', 'y', 10)"), 2067, 'constraint failed'],
        [() => db.exec("INSERT INTO u (k, v, nn, ck) VALUES (1, 'b', 'y', 10)"), 1555, 'constraint failed'],
        [() => db.exec("INSERT INTO u (k, v, nn, ck) VALUES (3, 'c', NULL, 10)"), 1299, 'constraint failed'],
        [() => db.exec("INSERT INTO u (k, v, nn, ck) VALUES (4, 'd', 'y', 1)"), 275, 'constraint failed'],
        [() => db.exec('INSERT INTO child (id, parent) VALUES (1, 999)'), 787, 'constraint failed'],
        [() => db.exec('SELECT FROM WHERE'), 1, 'SQL logic error'],
        [() => db.exec('SELEKT 1'), 1, 'SQL logic error'],
        [() => db.exec('SELECT * FROM nope'), 1, 'SQL logic error'],
        [() => db.exec('SELECT nope FROM u'), 1, 'SQL logic error'],
        [() => db.prepare("INSERT INTO u (k, v, nn, ck) VALUES (2, ?, 'y', 10)").run('a'), 2067, 'constraint failed'],
        [() => db.prepare("INSERT INTO u (k, v, nn, ck) VALUES (3, 'c', ?, 10)").run(null), 1299, 'constraint failed'],
    ] as const;
    for (const [invoke, errcode, errstr] of failures) {
        throws(invoke, error => {
            const actual = error as Error & { code: string; errcode: number; errstr: string };
            strictEqual(actual.code, 'ERR_SQLITE_ERROR');
            strictEqual(actual.errcode, errcode);
            strictEqual(actual.errstr, errstr);
            if (errcode === 2067) strictEqual(actual.message, 'UNIQUE constraint failed: u.v');
            deepStrictEqual(Object.keys(actual).sort(), ['code', 'errcode', 'errstr']);
            return true;
        });
    }
    throws(() => db.prepare('SELECT ?').get(undefined), { code: 'ERR_INVALID_ARG_TYPE' });
}));

Deno.test('sqlite: an int64 past 2**53 is never returned silently wrong', () => withDatabase(new DatabaseSync(':memory:'), db => {
    db.exec('CREATE TABLE big (v INTEGER)');
    db.exec('INSERT INTO big VALUES (9007199254740993)');

    // The default path rejects an INTEGER that cannot be represented safely.
    const outOfRange = (err: unknown) => (err as { code?: string })?.code === 'ERR_OUT_OF_RANGE';
    throws(() => db.prepare('SELECT v FROM big').get(), outOfRange);
    const wide = db.prepare('SELECT v FROM big');
    wide.setReadBigInts(true);
    strictEqual((wide.get() as { v: bigint }).v, 9007199254740993n);
    throws(() => db.prepare('SELECT v FROM big').get(), outOfRange);

    // Safe integers stay exact on both paths.
    db.exec('CREATE TABLE ok (v INTEGER)');
    db.exec('INSERT INTO ok VALUES (9007199254740991)');
    strictEqual((db.prepare('SELECT v FROM ok').get() as { v: number }).v, 9007199254740991);
    const okWide = db.prepare('SELECT v FROM ok');
    okWide.setReadBigInts(true);
    strictEqual((okWide.get() as { v: bigint }).v, 9007199254740991n);

    // INT64_MIN is the one unsafe magnitude a double holds exactly.
    db.exec('CREATE TABLE mn (v INTEGER)');
    db.exec('INSERT INTO mn VALUES (-9223372036854775808)');
    const mn = db.prepare('SELECT v FROM mn');
    mn.setReadBigInts(true);
    strictEqual((mn.get() as { v: bigint }).v, -9223372036854775808n);

    // A REAL is never an int64: readBigInts keys off the column's storage class,
    // not the value's shape, so every magnitude stays a Number on both paths.
    // 1e300 alone proved nothing here -- it sits above int64 range and so could
    // never reach the integer path. The magnitudes that matter are the
    // integer-valued REALs *inside* int64 range, where a shape-guessing
    // converter widens to BigInt or throws ERR_OUT_OF_RANGE. Values are node
    // v24.18.0's, measured on this machine.
    for (const [sql, expected] of [
        ['9007199254740992.0', 9007199254740992],   // 2**53, integral, in range
        ['10000000000000000.0', 1e16],
        ['1000000000000000000.0', 1e18],            // ~nanosecond epoch
        ['1e18', 1e18],
        ['-1000000000000000000.0', -1e18],          // negative, integral
        ['9000000000000000000.0', 9e18],            // just under 2**63
        ['2.0', 2],                                 // small integral REAL
        ['1.5', 1.5],                               // non-integral control
        ['1e300', 1e300],                           // above int64 range
    ] as [string, number][]) {
        strictEqual((db.prepare(`SELECT typeof(${sql}) AS t`).get() as { t: string }).t, 'real');
        const off = db.prepare(`SELECT ${sql} AS v`).get() as { v: number };
        strictEqual(off.v, expected, `readBigInts off: ${sql}`);
        const on = db.prepare(`SELECT ${sql} AS v`);
        on.setReadBigInts(true);
        const got = on.get() as { v: number };
        strictEqual(got.v, expected, `readBigInts on: ${sql}`);
    }
}));
