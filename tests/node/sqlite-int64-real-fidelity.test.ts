import { strictEqual, throws } from 'node:assert';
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

Deno.test('sqlite: readBigInts returns the exact int64 past 2**53', { ignore: false }, () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('CREATE TABLE big (v INTEGER)');
        db.exec('INSERT INTO big VALUES (9007199254740993)');
        const wide = db.prepare('SELECT v FROM big');
        wide.setReadBigInts(true);
        strictEqual((wide.get() as { v: bigint }).v, 9007199254740993n);

        // readBigInts OFF must still throw -- that half already matches node and
        // is asserted here so a fix cannot regress it by loosening both paths.
        const narrow = db.prepare('SELECT v FROM big');
        throws(
            () => narrow.get(),
            (err: unknown) => (err as { code?: string })?.code === 'ERR_OUT_OF_RANGE',
        );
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
