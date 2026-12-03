import { deepStrictEqual, strictEqual } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';

type SqliteErr = Error & { code?: string; errcode?: number; errstr?: string };

function freshDb(): InstanceType<typeof DatabaseSync> {
    const db = new DatabaseSync(':memory:');
    db.exec(
        'CREATE TABLE u (k INTEGER PRIMARY KEY, v TEXT UNIQUE, nn TEXT NOT NULL, ck INTEGER CHECK (ck > 5));'
        + 'CREATE TABLE child (id INTEGER, parent INTEGER REFERENCES u(k));',
    );
    db.exec("INSERT INTO u (k, v, nn, ck) VALUES (1, 'a', 'x', 10)");
    return db;
}

function capture(fn: () => void): SqliteErr {
    try {
        fn();
    } catch (e) {
        return e as SqliteErr;
    }
    throw new Error('expected a throw, got none');
}

Deno.test('sqlite errcode: constraint kinds retain extended codes and enumerable shape', () => {
    const db = freshDb();
    try {
        db.exec('PRAGMA foreign_keys = ON');
        const cases = [
            ["INSERT INTO u (k, v, nn, ck) VALUES (2, 'a', 'y', 10)", 2067],
            ["INSERT INTO u (k, v, nn, ck) VALUES (1, 'b', 'y', 10)", 1555],
            ["INSERT INTO u (k, v, nn, ck) VALUES (3, 'c', NULL, 10)", 1299],
            ["INSERT INTO u (k, v, nn, ck) VALUES (4, 'd', 'y', 1)", 275],
            ['INSERT INTO child (id, parent) VALUES (1, 999)', 787],
        ] as const;
        for (const [sql, errcode] of cases) {
            const error = capture(() => db.exec(sql));
            strictEqual(error.code, 'ERR_SQLITE_ERROR', sql);
            strictEqual(error.errstr, 'constraint failed', sql);
            strictEqual(error.errcode, errcode, sql);
            if (errcode === 2067) strictEqual(error.message, 'UNIQUE constraint failed: u.v');
            deepStrictEqual(Object.keys(error).sort(), ['code', 'errcode', 'errstr'], sql);
        }
    } finally {
        db.close();
    }
});

Deno.test('sqlite errcode: non-constraint errors report SQLITE_ERROR and the logic-error string', () => {
    const db = freshDb();
    try {
        for (const sql of ['SELECT FROM WHERE', 'SELECT * FROM nope', 'SELECT nope FROM u']) {
            const error = capture(() => db.exec(sql));
            strictEqual(error.code, 'ERR_SQLITE_ERROR', sql);
            strictEqual(error.errstr, 'SQL logic error', sql);
            strictEqual(error.errcode, 1, sql);
        }
    } finally {
        db.close();
    }
});
