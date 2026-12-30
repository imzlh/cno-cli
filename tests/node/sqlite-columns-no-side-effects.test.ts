import { deepStrictEqual, strictEqual } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';

Deno.test('sqlite: columns() on INSERT, DELETE, UPDATE and WITH DELETE does not modify rows', () => {
    const cases = [
        ['INSERT INTO t VALUES (99)', '', null],
        ['DELETE FROM t', 'INSERT INTO t VALUES (1), (2), (3)', '1,2,3'],
        ['UPDATE t SET v = v + 100', 'INSERT INTO t VALUES (1), (2)', '1,2'],
        ['WITH doomed AS (SELECT v FROM t) DELETE FROM t WHERE v IN (SELECT v FROM doomed)', 'INSERT INTO t VALUES (1), (2), (3)', '1,2,3'],
    ] as const;
    for (const [sql, seed, expected] of cases) {
        const db = new DatabaseSync(':memory:');
        try {
            db.exec('CREATE TABLE t (v)');
            if (seed) db.exec(seed);
            deepStrictEqual(db.prepare(sql).columns(), [], sql);
            strictEqual(
                (db.prepare('SELECT group_concat(v) AS g FROM t').get() as { g: string | null }).g,
                expected,
                sql,
            );
        } finally {
            db.close();
        }
    }
});

Deno.test('sqlite: columns() reports SELECT names without consuming rows', () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('CREATE TABLE t (a INTEGER, b TEXT)');
        db.exec("INSERT INTO t VALUES (1, 'x'), (2, 'y'), (3, 'z')");
        const stmt = db.prepare('SELECT a, b AS bee FROM t ORDER BY a');
        deepStrictEqual(
            stmt.columns().map((c: { name: string }) => c.name),
            ['a', 'bee'],
        );
        deepStrictEqual(stmt.all(), [
            Object.assign(Object.create(null), { a: 1, bee: 'x' }),
            Object.assign(Object.create(null), { a: 2, bee: 'y' }),
            Object.assign(Object.create(null), { a: 3, bee: 'z' }),
        ]);
        deepStrictEqual(
            db.prepare('-- leading comment\nSELECT a FROM t').columns().map((c: { name: string }) => c.name),
            ['a'],
        );
        deepStrictEqual(
            db.prepare('/* block */ SELECT b FROM t').columns().map((c: { name: string }) => c.name),
            ['b'],
        );
        deepStrictEqual(
            db.prepare('WITH cte AS (SELECT a FROM t) SELECT a FROM cte').columns().map((c: { name: string }) => c.name),
            ['a'],
        );
    } finally {
        db.close();
    }
});

Deno.test('sqlite: columns() reports empty-query metadata without invoking a UDF', () => {
    const db = new DatabaseSync(':memory:');
    try {
        let calls = 0;
        db.function('side_effect', () => ++calls);
        const stmt = db.prepare('SELECT side_effect() AS answer WHERE 0');
        deepStrictEqual(stmt.columns().map((c: { name: string }) => c.name), ['answer']);
        strictEqual(calls, 0, 'columns() must not step the statement or call its UDF');
    } finally {
        db.close();
    }
});

Deno.test({
    name: 'sqlite: columns() reports Node\'s full five-key metadata',
    ignore: true,
    fn: () => {
        const bare = (o: object) => Object.assign(Object.create(null), o);
        const db = new DatabaseSync(':memory:');
        try {
            db.exec('CREATE TABLE t (a INTEGER, b VARCHAR(9), c)');
            deepStrictEqual(db.prepare('SELECT a FROM t').columns(), [
                bare({ column: 'a', database: 'main', name: 'a', table: 't', type: 'INTEGER' }),
            ]);
            deepStrictEqual(db.prepare('SELECT b AS lbl FROM t').columns(), [
                bare({ column: 'b', database: 'main', name: 'lbl', table: 't', type: 'VARCHAR(9)' }),
            ]);
            deepStrictEqual(db.prepare('SELECT c FROM t').columns(), [
                bare({ column: 'c', database: 'main', name: 'c', table: 't', type: null }),
            ]);
            deepStrictEqual(db.prepare('SELECT a + 1 AS calc FROM t').columns(), [
                bare({ column: null, database: null, name: 'calc', table: null, type: null }),
            ]);
            deepStrictEqual(
                Object.keys(db.prepare('SELECT a FROM t').columns()[0] as object),
                ['column', 'database', 'name', 'table', 'type'],
            );
            strictEqual(Object.getPrototypeOf(db.prepare('SELECT a FROM t').columns()[0]), null);
            db.exec('INSERT INTO t VALUES (1, \'x\', 2)');
            const del = db.prepare('DELETE FROM t');
            deepStrictEqual(del.columns(), []);
            strictEqual((db.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number }).c, 1);
        } finally {
            db.close();
        }
    },
});

