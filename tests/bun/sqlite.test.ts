import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import vm from 'node:vm';
import {
    Database,
    SQLiteError,
    type DatabaseOptions,
} from '../../cno/src/bun/sqlite/index.ts';

function withDatabase(run: (db: Database) => void, options?: DatabaseOptions): void {
    const db = new Database(':memory:', options);
    try {
        run(db);
    } finally {
        db.close();
    }
}

Deno.test('bun:sqlite accepts null constructor options', () => {
    strictEqual(Database.prototype.exec, Database.prototype.run);
    const db = Reflect.construct(Database, [':memory:', null]) as Database;
    try {
        strictEqual(db.filename, ':memory:');
    } finally {
        db.close();
    }
});

Deno.test('bun:sqlite statement execution uses its receiver', () => withDatabase(db => {
    const statement = db.prepare<{ value: number }>('SELECT ? AS value');
    const other = db.prepare<{ value: number }>('SELECT ? + 1 AS value');
    try {
        deepStrictEqual(statement.get.call(other, 7), { value: 8 });
    } finally {
        statement.finalize();
        other.finalize();
    }
}));

Deno.test('bun:sqlite runs statements and preserves binding types', () => withDatabase(db => {
    deepStrictEqual(db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, data BLOB)'), {
        changes: 0,
        lastInsertRowid: 0,
    });

    const buffer = new Uint8Array([0, 0x61, 0x62, 0]);
    const view = new Uint8Array(buffer.buffer, 1, 2);
    deepStrictEqual(db.run('INSERT INTO items (name, data) VALUES (?, ?)', 'one', view), {
        changes: 1,
        lastInsertRowid: 1,
    });

    const second = db.prepare('INSERT INTO items (name, data) VALUES ($name, $data)');
    try {
        deepStrictEqual(second.run({ name: 'two', data: new Uint8Array([3, 4]) }), {
            changes: 1,
            lastInsertRowid: 2,
        });
    } finally {
        second.finalize();
    }

    const query = db.query<{ id: number; name: string; hex: string }>(
        'SELECT id, name, hex(data) AS hex FROM items ORDER BY id',
    );
    strictEqual(query.reader, true);
    strictEqual(query.readonly, true);
    deepStrictEqual(query.columnNames, ['id', 'name', 'hex']);
    deepStrictEqual(query.all(), [
        { id: 1, name: 'one', hex: '6162' },
        { id: 2, name: 'two', hex: '0304' },
    ]);
    deepStrictEqual(query.values(), [
        [1, 'one', '6162'],
        [2, 'two', '0304'],
    ]);
    deepStrictEqual([...query.iterate()], query.all());
    deepStrictEqual(db.query<{ id: number; name: string; data: Uint8Array }>(
        'SELECT * FROM items WHERE id = ?',
    ).get(99), null);
}));

Deno.test('bun:sqlite values and raw keep column order, SQLite storage classes and original bytes', () => withDatabase(db => {
    const query = db.query(
        "SELECT $value AS duplicate, 1.0 AS duplicate, -1.25 AS [0], NULL, '', X'', X'00FF', CAST(X'FF61' AS TEXT), 'é' || char(0)",
    );
    const value = 9007199254740993n;
    const raw = query.raw({ value });
    deepStrictEqual(raw, [[
        Uint8Array.of(1, 0, 0, 0, 0, 0, 32, 0),
        Uint8Array.of(0, 0, 0, 0, 0, 0, 240, 63),
        Uint8Array.of(0, 0, 0, 0, 0, 0, 244, 191),
        null, new Uint8Array(), new Uint8Array(), Uint8Array.of(0, 255), Uint8Array.of(255, 97), Uint8Array.of(195, 169, 0),
    ]]);
    deepStrictEqual(query.columnTypes, ['INTEGER', 'FLOAT', 'FLOAT', 'NULL', 'TEXT', 'BLOB', 'BLOB', 'TEXT', 'TEXT']);
    deepStrictEqual(query.values()[0].slice(0, 4), [Number(value), 1, -1.25, null]);
    deepStrictEqual(query.safeIntegers(true).values()[0].slice(0, 4), [value, 1, -1.25, null]);
    raw[0][0]!.fill(0);
    strictEqual(query.raw()[0][0]![0], 1);
    query.raw({ value: 'new' });
    strictEqual(query.columnTypes[0], 'TEXT');
    deepStrictEqual(raw[0][6], Uint8Array.of(0, 255));
}));

Deno.test('bun:sqlite runtime types never run writes and inspect only the first row', () => withDatabase(db => {
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, value UNIQUE)');
    const insert = db.query('WITH source AS (SELECT ? AS value) INSERT INTO items(value) SELECT value FROM source RETURNING id');
    strictEqual(insert.readonly, false);
    strictEqual(insert.reader, true);
    throws(() => insert.columnTypes, /non-read-only/);
    const rows = db.query('SELECT * FROM items');
    deepStrictEqual(rows.columnTypes, ['NULL', 'NULL']);
    deepStrictEqual(rows.raw(), []);
    deepStrictEqual(insert.raw('first'), [[Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0)]]);
    throws(() => insert.raw('first'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
    deepStrictEqual(insert.values('second'), [[2]]);
    const select = db.query('SELECT value AS value FROM items UNION ALL SELECT abs(-9223372036854775808)');
    deepStrictEqual(select.columnTypes, ['TEXT']);
    deepStrictEqual(select.get(), { value: 'first' });
    throws(() => select.raw(), /integer overflow/);
    deepStrictEqual(select.columnTypes, ['TEXT']);
}));

Deno.test('bun:sqlite iterators step lazily and relinquish the cursor to a newer execution', () => withDatabase(db => {
    const seen: unknown[] = [];
    db.function('visit', value => { seen.push(value); return value; });
    const query = db.query('SELECT visit(?) AS value UNION ALL SELECT visit(2) UNION ALL SELECT visit(3)');
    const first = query.iterate('first');
    deepStrictEqual(first.next().value, { value: 'first' });
    deepStrictEqual(seen, ['first']);
    const second = query.iterate('second');
    deepStrictEqual(first.next().value, { value: 2 });
    deepStrictEqual(second.next().value, { value: 'second' });
    throws(() => first.next(), /iterator was invalidated/);
    deepStrictEqual(second.next().value, { value: 2 });
    deepStrictEqual(query.columnTypes, ['TEXT']);
    throws(() => second.next(), /iterator was invalidated/);
    deepStrictEqual(seen, ['first', 2, 'second', 2, 'second']);
    const third = query.iterate('third');
    deepStrictEqual(third.next().value, { value: 'third' });
    deepStrictEqual(query.raw()[0][0], new TextEncoder().encode('third'));
    throws(() => third.next(), /iterator was invalidated/);

    const failure = new Error('type probe failed');
    let probes = 0;
    db.function('probe', () => {
        if (++probes === 2) throw failure;
        return probes;
    });
    const probe = db.query('SELECT probe() AS value UNION ALL SELECT 2');
    const pending = probe.iterate();
    deepStrictEqual(pending.next().value, { value: 1 });
    throws(() => probe.columnTypes, error => error === failure);
    throws(() => pending.next(), /iterator was invalidated/);
    strictEqual(probes, 2);
    db.run('CREATE TABLE outputs(value)');
    const write = db.query('INSERT INTO outputs VALUES (1), (2) RETURNING value');
    const returning = write.iterate();
    deepStrictEqual(returning.next().value, { value: 1 });
    throws(() => write.columnTypes, /non-read-only/);
    deepStrictEqual(returning.next().value, { value: 2 });
    strictEqual(returning.next().done, true);
    deepStrictEqual(db.query('SELECT * FROM outputs').values(), [[1], [2]]);
}));

Deno.test('bun:sqlite recognizes BLOBs by binary internal slots', () => withDatabase(db => {
    const statement = db.query<{ hex: string }>('SELECT hex(?) AS hex');
    const blobHex = (value: unknown) => statement.get([value])?.hex;
    const originalIsView = ArrayBuffer.isView;
    try {
        const shared = new SharedArrayBuffer(2);
        new Uint8Array(shared).set([5, 6]);
        strictEqual(blobHex(Uint8Array.of(1, 2).buffer), '0102');
        strictEqual(blobHex(new DataView(Uint8Array.of(0, 3, 4).buffer, 1, 2)), '0304');
        strictEqual(blobHex(shared), '0506');

        const context = vm.createContext({});
        strictEqual(blobHex(vm.runInContext('new Uint8Array([7, 8])', context)), '0708');
        strictEqual(blobHex(vm.runInContext('Uint8Array.of(9, 10).buffer', context)), '090A');
        strictEqual(blobHex(vm.runInContext(`
            (() => {
                const value = new SharedArrayBuffer(2);
                new Uint8Array(value).set([11, 12]);
                return value;
            })()
        `, context)), '0B0C');

        const shadowed = Uint8Array.of(13, 14);
        Object.defineProperties(shadowed, {
            buffer: { get: () => { throw new Error('read shadowed buffer'); } },
            byteOffset: { get: () => { throw new Error('read shadowed byteOffset'); } },
            byteLength: { get: () => { throw new Error('read shadowed byteLength'); } },
        });
        strictEqual(blobHex(shadowed), '0D0E');

        ArrayBuffer.isView = (() => false) as typeof ArrayBuffer.isView;
        strictEqual(blobHex(Uint8Array.of(15, 16)), '0F10');
        ArrayBuffer.isView = (() => { throw new Error('replacement called'); }) as typeof ArrayBuffer.isView;
        throws(() => blobHex({}), /Binding|primitive|binary|TypedArray/);

        const detachedView = Uint8Array.of(17, 18);
        const detachedBuffer = detachedView.buffer;
        structuredClone(detachedBuffer, { transfer: [detachedBuffer] });
        strictEqual(blobHex(detachedView), '');
        strictEqual(blobHex(detachedBuffer), '');

        const resizable = new ArrayBuffer(4, { maxByteLength: 8 });
        const outOfBounds = new DataView(resizable, 2, 2);
        resizable.resize(1);
        strictEqual(blobHex(outOfBounds), '');

        throws(() => blobHex(new Proxy(Uint8Array.of(19, 20), {})), /Binding|primitive|binary|TypedArray/);

        db.run('CREATE TABLE copied (value BLOB)');
        const source = Uint8Array.of(21, 22);
        const insert = db.prepare('INSERT INTO copied VALUES (?)', [source]);
        source.set([99, 99]);
        insert.run();
        strictEqual(db.query<{ hex: string }>('SELECT hex(value) AS hex FROM copied').get()?.hex, '1516');
        insert.finalize();
    } finally {
        ArrayBuffer.isView = originalIsView;
    }
}));

Deno.test('bun:sqlite matches Bun named and positional binding rules', () => withDatabase(db => {
    strictEqual(db.query<{ value: number | null }>('SELECT ? AS value').get()?.value, null);
    strictEqual(db.query<{ value: number | null }>('SELECT ? AS value').get([])?.value, null);
    strictEqual(db.query('SELECT ? AS value').get(7)?.value, 7);
    throws(
        () => db.query('SELECT ? AS value').get([7, 8]),
        /SQLite query expected 1 values, received 2/,
    );
    throws(
        () => db.query('SELECT ? AS value, ? AS other').get([7]),
        /SQLite query expected 2 values, received 1/,
    );

    strictEqual(db.query('SELECT $name AS value').get({ name: 'bare' })?.value, 'bare');
    strictEqual(db.query('SELECT $name AS value').get({ $name: 'prefixed' })?.value, 'prefixed');
    strictEqual(db.query('SELECT $name AS value').get({ name: 'bare', $name: 'prefixed' })?.value, 'prefixed');
    strictEqual(db.query('SELECT $name AS value').get({ typo: 'ignored' })?.value, null);
    const mixed = db.prepare('SELECT ?1, ?1, ?, :名称, $group::member');
    const bindings = { 0: 1, 1: 2, '?1': 10, 名称: '三', 'group::member': 4 };
    strictEqual(mixed.paramsCount, 4);
    deepStrictEqual(mixed.values(bindings), [[10, 10, 2, '三', 4]]);
    deepStrictEqual(mixed.raw()[0][3], Uint8Array.of(228, 184, 137));
    mixed.finalize();

    withDatabase(strictDb => {
        deepStrictEqual(strictDb.query('SELECT ?1, ?1, ?, :名称, $group::member').values(bindings), [[1, 1, 2, '三', 4]]);
        throws(() => strictDb.query('SELECT ?01, :name').get({ 0: 'bound' }), { message: 'Missing parameter ":name"' });
        throws(() => strictDb.run('SELECT ?01, :name', {}), { message: 'Missing parameter "?01"' });
        throws(() => strictDb.query('SELECT :name, $4294967294').get({}), { message: 'Missing parameter ":name"' });
        throws(() => strictDb.query('SELECT :name, $4294967295').get({}), { message: 'Missing parameter "name"' });
        strictEqual(strictDb.query('SELECT $name AS value').get({ name: 'present' })?.value, 'present');
        strictEqual(strictDb.query('SELECT $name AS value').get({ name: 'bare', $name: 'prefixed' })?.value, 'bare');
        strictEqual(strictDb.query('SELECT $name AS value').get({ name: 'present', typo: 'ignored' })?.value, 'present');
        throws(
            () => strictDb.query('SELECT $name AS value').get({ typo: 'missing' }),
            /Missing parameter "name"/,
        );
        throws(
            () => strictDb.query('SELECT ? AS value').get({ value: 1 }),
            /Missing parameter "\?1"/,
        );
    }, { strict: true });
}));

Deno.test('bun:sqlite scalar and aggregate callbacks keep integer modes, exceptions and connection ownership', () => withDatabase(db => {
    const marker = { message: 'failed' };
    const other = db.query('SELECT 1');
    db.function('echo', { safeIntegers: true }, value => {
        throws(() => other.get(), /busy executing/);
        throws(() => db.close(), /busy executing/);
        if (value === 0n) throw marker;
        return value;
    });
    const echo = db.query('SELECT echo(?)');
    throws(() => echo.raw(0), error => error === marker);
    throws(() => echo.columnTypes, error => error === marker);
    deepStrictEqual(echo.raw(9007199254740993n), [[Uint8Array.of(1, 0, 0, 0, 0, 0, 32, 0)]]);
    deepStrictEqual(echo.columnTypes, ['INTEGER']);
    db.aggregate('collect', {
        start: () => [],
        step(values: unknown[], value: number) { values.push(value); },
        result(values: number[]) { return new Uint8Array(values); },
    });
    deepStrictEqual(db.query('WITH data(value) AS (VALUES (7), (8)) SELECT collect(value) FROM data').raw(), [
        [Uint8Array.of(7, 8)],
    ]);
    db.aggregate('broken', { start: 1, step() { throw marker; } });
    throws(() => db.query('SELECT broken()').values(), error => error === marker);
    deepStrictEqual(other.values(), [[1]]);
}));

Deno.test('bun:sqlite safeIntegers controls rows, results, and overflow binding', () => {
    const value = 9_007_199_254_740_993n;
    const min = -(1n << 63n), max = (1n << 63n) - 1n;
    const cases = [[min, min], [max, max], [max + 1n, min], [min - 1n, max],
        [(1n << 64n) + 5n, 5n], [-(1n << 64n) - 5n, -5n]] as const;
    withDatabase(db => {
        db.run('CREATE TABLE values_table (value INTEGER)');
        db.run('INSERT INTO values_table VALUES (?)', value);
        strictEqual(db.query('SELECT value FROM values_table').get()?.value, Number(value));

        const safe = db.query('SELECT value FROM values_table').safeIntegers(true);
        strictEqual(safe.get()?.value, value);
        for (const [index, [input, expected]] of cases.entries()) {
            deepStrictEqual(db.run('INSERT INTO values_table VALUES (?)', input), {
                changes: 1,
                lastInsertRowid: index + 2,
            });
            strictEqual(safe.all()[index + 1]?.value, expected);
        }
    });

    withDatabase(safeDb => {
        safeDb.run('CREATE TABLE values_table (value INTEGER)');
        for (const input of [max + 1n, min - 1n, 1n << 64n, -(1n << 64n) - 5n]) {
            throws(() => safeDb.run('INSERT INTO values_table VALUES (?)', input), /out of range/);
        }
        safeDb.run('INSERT INTO values_table VALUES (?)', min);
        safeDb.run('INSERT INTO values_table VALUES (?)', max);
        deepStrictEqual(safeDb.query('SELECT value FROM values_table').all(), [{ value: min }, { value: max }]);
        deepStrictEqual(safeDb.run('INSERT INTO values_table VALUES (?)', 4n), {
            changes: 1,
            lastInsertRowid: 3n,
        });
    }, { safeIntegers: true });
});

Deno.test('bun:sqlite safeIntegers coerces setters and rejects finalized statements', () => withDatabase(db => {
    const statement = db.query('SELECT 1 AS value');
    try {
        strictEqual(statement.safeIntegers(), false);
        strictEqual(statement.safeIntegers('enabled' as unknown as boolean), statement);
        strictEqual(statement.safeIntegers(), true);
        strictEqual(statement.safeIntegers(0 as unknown as boolean), statement);
        strictEqual(statement.safeIntegers(), false);

        statement.finalize();
        throws(() => statement.safeIntegers(), /Statement has finalized/);
        throws(
            () => statement.safeIntegers('enabled' as unknown as boolean),
            /Statement has finalized/,
        );
        throws(() => statement.columnTypes, /Statement has finalized/);
        throws(() => statement.raw(), /Statement has finalized/);
    } finally {
        statement.finalize();
    }
}));

Deno.test('bun:sqlite iterate defers finalized-state errors until iteration begins', () => {
    for (const closed of [false, true]) {
        withDatabase(db => {
            const statement = closed ? db.query('SELECT 1 AS value') : db.prepare('SELECT 1 AS value');
            if (closed) db.close();
            else statement.finalize();
            const iterator = statement.iterate();
            throws(() => iterator.next(), closed ? /Database has closed/ : /Statement has finalized/);
            deepStrictEqual(iterator.next(), { done: true, value: undefined });
        });
    }
});

Deno.test('bun:sqlite transactions commit, roll back, and nest with savepoints', () => withDatabase(db => {
    db.run('CREATE TABLE events (value INTEGER)');
    let enteredTransaction = false;
    const add = db.transaction((value: number) => {
        enteredTransaction = db.inTransaction;
        db.run('INSERT INTO events VALUES (?)', value);
        return value * 2;
    });

    strictEqual(add(1), 2);
    strictEqual(enteredTransaction, true);
    strictEqual(db.inTransaction, false);
    strictEqual(add.immediate(2), 4);

    const rollback = db.transaction(() => {
        db.run('INSERT INTO events VALUES (3)');
        throw new Error('rollback me');
    });
    throws(() => rollback(), /rollback me/);

    const inner = db.transaction(() => {
        db.run('INSERT INTO events VALUES (5)');
        throw new Error('inner rollback');
    });
    const outer = db.transaction(() => {
        db.run('INSERT INTO events VALUES (4)');
        throws(() => inner(), { message: 'inner rollback' });
        db.run('INSERT INTO events VALUES (6)');
    });
    outer.deferred();

    deepStrictEqual(db.query('SELECT value FROM events ORDER BY value').all(), [
        { value: 1 },
        { value: 2 },
        { value: 4 },
        { value: 6 },
    ]);
}));

Deno.test('bun:sqlite transaction modes preserve receivers and decide promise outcomes synchronously', async () => {
    const db = new Database(':memory:');
    try {
        db.run('CREATE TABLE events (value INTEGER)');
        const receiver = { offset: 10 };
        const insert = db.transaction(function(this: typeof receiver, value: number) {
            db.run('INSERT INTO events VALUES (?)', value + this.offset);
            return this;
        });
        for (const [index, transaction] of [insert, insert.deferred, insert.immediate, insert.exclusive].entries()) {
            strictEqual(transaction.call(receiver, index), receiver);
            strictEqual(transaction.default, insert);
            strictEqual(transaction.database, db);
        }

        const failure = new Error('rejected before commit');
        const rejection = Promise.reject(failure);
        void rejection.catch(() => {});
        const rejected = db.transaction(() => {
            db.run('INSERT INTO events VALUES (20)');
            return rejection;
        });
        for (const transaction of [rejected, rejected.deferred, rejected.immediate, rejected.exclusive]) {
            strictEqual(transaction(), rejection);
            strictEqual(db.inTransaction, false);
        }
        await rejects(rejection, error => error === failure);
        for (const reason of [null, undefined]) {
            const primitiveRejection = Promise.reject(reason);
            void primitiveRejection.catch(() => {});
            strictEqual(db.transaction(() => {
                db.run('INSERT INTO events VALUES (21)');
                return primitiveRejection;
            })(), primitiveRejection);
            await rejects(primitiveRejection, error => error === reason);
        }
        deepStrictEqual(db.query('SELECT value FROM events').values(), [[10], [11], [12], [13]]);

        db.transaction(() => {
            db.run('INSERT INTO events VALUES (30)');
            strictEqual(rejected(), rejection);
            strictEqual(db.inTransaction, true);
            db.run('INSERT INTO events VALUES (31)');
        })();

        const fulfilled = Promise.resolve(null);
        strictEqual(db.transaction(() => {
            db.run('INSERT INTO events VALUES (39)');
            return fulfilled;
        })(), fulfilled);
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const result = db.transaction(async () => {
            db.run('INSERT INTO events VALUES (40)');
            await pending;
            db.run('INSERT INTO events VALUES (41)');
            throw failure;
        })();
        strictEqual(db.inTransaction, false);
        deepStrictEqual(db.query('SELECT value FROM events').values(), [[10], [11], [12], [13], [30], [31], [39], [40]]);
        release();
        await rejects(result, error => error === failure);
        deepStrictEqual(db.query('SELECT value FROM events').values(), [[10], [11], [12], [13], [30], [31], [39], [40], [41]]);

        const thenable = { get then(): never { throw new Error('unexpected thenable access'); } };
        strictEqual(db.transaction(() => thenable)(), thenable);
        for (const control of ['COMMIT', 'ROLLBACK']) {
            strictEqual(db.transaction(() => {
                db.run(control);
                return rejection;
            })(), rejection);
            strictEqual(db.inTransaction, false);
        }
    } finally {
        db.close();
    }
});

Deno.test('bun:sqlite keeps CREATE TRIGGER bodies intact in multi-statement run', () => withDatabase(db => {
    db.run(`
            CREATE TABLE source (id INTEGER PRIMARY KEY, value TEXT);
            CREATE TABLE audit (kind TEXT, payload TEXT);
        `);

    deepStrictEqual(db.run(`
            CREATE TEMP TRIGGER source_audit AFTER INSERT ON source
            BEGIN
                INSERT INTO audit VALUES ('first;kind', NEW.value);
                -- This semicolon is inside the trigger body, not a top-level delimiter.
                INSERT INTO audit VALUES (
                    CASE WHEN NEW.value = 'created' THEN 'second' ELSE 'other' END,
                    NEW.value || ';tail'
                );
            END;
            INSERT INTO source(value) VALUES ('created');
        `), {
        changes: 1,
        lastInsertRowid: 1,
    });

    deepStrictEqual(db.query('SELECT kind, payload FROM audit ORDER BY rowid').all(), [
        { kind: 'first;kind', payload: 'created' },
        { kind: 'second', payload: 'created;tail' },
    ]);
}));

Deno.test('bun:sqlite batch execution binds only the first statement and stops at the failing UTF-8 token', () => withDatabase(db => {
    db.run('CREATE TABLE items(value)');
    const insert = ';; -- bind here\n INSERT INTO items VALUES ($group::value(a;b));';
    deepStrictEqual(db.run(insert + ' INSERT INTO items VALUES (?); /* trailing', { 'group::value(a;b)': '界' }), {
        changes: 2, lastInsertRowid: 2,
    });
    const prefix = "INSERT INTO items VALUES ('🌏'); SELECT 1 AS value ";
    throws(() => db.run(prefix + 'INVALID; INSERT INTO items VALUES (999)'), {
        name: 'SQLiteError', code: 'SQLITE_ERROR', byteOffset: new TextEncoder().encode(prefix).byteLength,
    });
    db.run('INSERT INTO items VALUES (4);\0INSERT INTO items VALUES (5)');
    deepStrictEqual(db.query('SELECT * FROM items').values(), [['界'], [null], ['🌏'], [4]]);
    throws(() => db.prepare('SELECT 1 AS a INVALID'), { name: 'SQLiteError', byteOffset: 14 });
    throws(() => db.run('/* unterminated'), /no valid SQL statement/);
}));

Deno.test('bun:sqlite binding getters cannot redirect a pending execution to a new cursor or closed database', () => {
    const db = new Database();
    try {
        db.run('CREATE TABLE items(value)');
        const insert = db.prepare('INSERT INTO items VALUES (:value), (2) RETURNING value');
        const reader = insert.iterate(1);
        const values = db.prepare('SELECT value FROM items');
        throws(() => insert.run({ get value() { reader.next(); return 3; } }), { code: 'SQLITE_MISUSE' });
        deepStrictEqual(reader.next().value, { value: 2 });
        strictEqual(reader.next().done, true);
        throws(() => db.run('INSERT INTO items VALUES (:value)', { get value() { db.close(); return 4; } }), /Database has closed/);
        deepStrictEqual(values.values(), [[1], [2]]);
    } finally {
        db.close(true);
    }
});

Deno.test('bun:sqlite rejects blank prepare and query without leaking native statements', () => {
    const db = new Database(':memory:');
    for (const sql of [' ', '-- only a comment', '/* only a block comment */', ';;']) {
        throws(() => db.prepare(sql), RangeError);
        throws(() => db.query(sql), RangeError);
    }
    throws(() => db.prepare(''), /Invalid SQL statement/);
    throws(() => db.query(''), /SQL query cannot be empty/);

    // throwOnError uses the immediate-close path. It would fail if any blank
    // native statement had been retained in the outstanding statement set.
    db.close(true);
});

Deno.test('bun:sqlite cache eviction remains usable but closes with its database', () => {
    const previousLimit = Database.MAX_QUERY_CACHE_SIZE;
    Database.MAX_QUERY_CACHE_SIZE = 1;
    try {
        const db = new Database(':memory:');
        const evicted = db.query<{ value: number }>('SELECT 1 AS value');
        const cached = db.query<{ value: number }>('SELECT 2 AS value');

        strictEqual(evicted.isFinalized, false);
        deepStrictEqual(evicted.get(), { value: 1 });
        strictEqual(db.query('SELECT 2 AS value'), cached);

        db.clearQueryCache();
        strictEqual(evicted.isFinalized, false);
        strictEqual(cached.isFinalized, true);
        deepStrictEqual(evicted.get(), { value: 1 });

        Database.MAX_QUERY_CACHE_SIZE = 0;
        const native = db.query('SELECT 3').native;
        db.query('SELECT 3').finalize();
        db.clearQueryCache();
        strictEqual(native.expand(), 'SELECT 3');

        db.close();
        strictEqual(evicted.isFinalized, true);
        strictEqual(cached.isFinalized, true);
        strictEqual(native.expand(), '');
        throws(() => evicted.get(), /Database has closed/);
    } finally {
        Database.MAX_QUERY_CACHE_SIZE = previousLimit;
    }
});

Deno.test('bun:sqlite close keeps prepared statements alive and finalizes queries', () => {
    const db = new Database(':memory:');
    const prepared = db.prepare('SELECT ? AS value');
    const cached = db.query('SELECT 2 AS value');
    try {
        strictEqual(db.query('SELECT 2 AS value'), cached);
        db.close();
        deepStrictEqual(prepared.get(3), { value: 3 });
        strictEqual(cached.isFinalized, true);
        throws(() => cached.get(), /Database has closed/);
        throws(() => db.query('SELECT 1'), /Database has closed/);
        db.close();
    } finally {
        prepared.finalize();
    }

    const forceClosed = new Database(':memory:');
    const forcePrepared = forceClosed.prepare('SELECT 1');
    forceClosed.close(true);
    strictEqual(forcePrepared.isFinalized, true);
    throws(() => forcePrepared.get(), /Database has closed/);
    forceClosed.close();
});

Deno.test('bun:sqlite only cached statements are retained, and surviving native handles respect close modes', async () => {
    const db = new Database();
    const gc = import.meta.use('engine').gc;
    function weakStatements() {
        const prepared = db.prepare('SELECT ? AS value');
        const cached = db.query('SELECT 2');
        return [new WeakRef(prepared), new WeakRef(prepared.native), new WeakRef(cached)];
    }
    try {
        const [prepared, handle, cached] = weakStatements();
        const native = db.prepare('SELECT 3 AS value').native;
        await new Promise(resolve => setTimeout(resolve, 5));
        gc.run();
        strictEqual(prepared.deref(), undefined);
        strictEqual(handle.deref(), undefined);
        strictEqual(cached.deref(), db.query('SELECT 2'));
        db.close();
        strictEqual(native.get()?.value, 3);
        db.close(true);
        strictEqual(native.expand(), '');
    } finally {
        db.close(true);
    }
});

Deno.test('bun:sqlite reports SQLite errors with Bun fields', () => withDatabase(db => {
    db.run('CREATE TABLE unique_values (value TEXT UNIQUE)');
    db.run('INSERT INTO unique_values VALUES (?)', 'same');
    throws(() => db.run('INSERT INTO unique_values VALUES (?)', 'same'), (error: unknown) => {
        ok(error instanceof SQLiteError);
        strictEqual(error.name, 'SQLiteError');
        strictEqual(error.code, 'SQLITE_CONSTRAINT_UNIQUE');
        strictEqual(error.errno, 2067);
        strictEqual(error.byteOffset, -1);
        return true;
    });
    db.run('PRAGMA foreign_keys = ON');
    db.run('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    db.run('CREATE TABLE constrained (id INTEGER PRIMARY KEY, required TEXT NOT NULL, checked INTEGER CHECK (checked > 0), parent INTEGER REFERENCES parent(id))');
    db.run('CREATE TABLE strict_values (value INTEGER) STRICT');
    db.run('CREATE TABLE triggered (value INTEGER)');
    db.run("CREATE TRIGGER prevent_insert BEFORE INSERT ON triggered BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    db.run("INSERT INTO constrained VALUES (1, 'present', 1, NULL)");
    for (const [sql, errno, code] of [
        ["INSERT INTO constrained VALUES (1, 'present', 1, NULL)", 1555, 'SQLITE_CONSTRAINT_PRIMARYKEY'],
        ['INSERT INTO constrained VALUES (2, NULL, 1, NULL)', 1299, 'SQLITE_CONSTRAINT_NOTNULL'],
        ["INSERT INTO constrained VALUES (2, 'present', 0, NULL)", 275, 'SQLITE_CONSTRAINT_CHECK'],
        ["INSERT INTO constrained VALUES (2, 'present', 1, 99)", 787, 'SQLITE_CONSTRAINT_FOREIGNKEY'],
        ['INSERT INTO triggered VALUES (1)', 1811, 'SQLITE_CONSTRAINT_TRIGGER'],
        ["INSERT INTO strict_values VALUES ('not an integer')", 3091, 'SQLITE_CONSTRAINT_DATATYPE'],
    ] as const) {
        throws(() => db.run(sql), (error: unknown) => {
            ok(error instanceof SQLiteError);
            strictEqual(error.errno, errno);
            strictEqual(error.code, code);
            strictEqual(error.byteOffset, -1);
            return true;
        });
    }
}));

Deno.test('bun:sqlite ignores whitespace-separated trailing comments in run', () => withDatabase(db => {
    deepStrictEqual(db.run('CREATE TABLE t (x);\n  -- one\n  -- two\n  /* three */\n'), {
        changes: 0,
        lastInsertRowid: 0,
    });
    throws(() => db.run('-- a\n  /* b */'), /no valid SQL statement/);
}));

Deno.test('bun:sqlite maps extended SQLite errnos to the matching code names', () => {
    const expected: Array<[number, string]> = [
        [261, 'SQLITE_BUSY_RECOVERY'],
        [517, 'SQLITE_BUSY_SNAPSHOT'],
        [773, 'SQLITE_BUSY_TIMEOUT'],
        [262, 'SQLITE_LOCKED_SHAREDCACHE'],
        [264, 'SQLITE_READONLY_RECOVERY'],
        [270, 'SQLITE_CANTOPEN_NOTEMPDIR'],
        [1032, 'SQLITE_READONLY_DBMOVED'],
        [779, 'SQLITE_CORRUPT_INDEX'],
        [522, 'SQLITE_IOERR_SHORT_READ'],
        [3091, 'SQLITE_CONSTRAINT_DATATYPE'],
    ];
    for (const [errno, code] of expected) {
        strictEqual(new SQLiteError('x', errno).code, code);
    }
    strictEqual(new SQLiteError('x', 0).code, 'SQLITE_OK');
    for (const errno of [999999, 2 ** 32, 1.5, NaN, Infinity]) {
        strictEqual(new SQLiteError('x', errno).code, undefined);
    }
    strictEqual(new SQLiteError('x', 999999, 'custom').code, 'custom');
});
