import { strictEqual } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';

Deno.test('sqlite: a REAL written as a Number reads back unchanged', { ignore: false }, () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('CREATE TABLE t (v)');
        db.prepare('INSERT INTO t VALUES (?)').run(1e18);
        strictEqual((db.prepare('SELECT typeof(v) AS ty FROM t').get() as { ty: string }).ty, 'real');
        strictEqual((db.prepare('SELECT v FROM t').get() as { v: number }).v, 1e18);
    } finally {
        db.close();
    }
});

Deno.test('sqlite: readBigInts is exact at the int64 boundaries', { ignore: false }, () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('CREATE TABLE t (v INTEGER)');
        const ins = db.prepare('INSERT INTO t VALUES (?)');
        for (const v of [9007199254740992n, 1000000000000000000n, 4611686018427387904n, 9223372036854775807n]) {
            db.exec('DELETE FROM t');
            ins.run(v);
            const s = db.prepare('SELECT v FROM t');
            s.setReadBigInts(true);
            strictEqual((s.get() as { v: bigint }).v, v);
        }
    } finally {
        db.close();
    }
});
