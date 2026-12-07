import { strictEqual, throws } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { withDatabase } from '../_helpers/sqlite';

Deno.test('sqlite: a lone surrogate is stored and read as valid UTF-8', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.exec('CREATE TABLE t (v)');
        db.prepare('INSERT INTO t VALUES (?)').run('x\uD800y');
        strictEqual(
            (db.prepare('SELECT hex(CAST(v AS BLOB)) AS h FROM t').get() as { h: string }).h,
            '78EFBFBD79',
        );
        strictEqual((db.prepare('SELECT v FROM t').get() as { v: string }).v, 'x\ufffdy');
    });
});

Deno.test('sqlite: a UDF may return a BigInt', () => {
    withDatabase(new DatabaseSync(':memory:'), db => {
        db.function('two', () => 2n);
        strictEqual((db.prepare('SELECT two() AS r').get() as { r: number }).r, 2);
    });
});

Deno.test('sqlite: extension enabling and loading are gated on allowExtension', () => {
    for (const operation of [
        (db: DatabaseSync) => db.enableLoadExtension(true),
        (db: DatabaseSync) => db.loadExtension('nonexistent_ext_xyz'),
    ]) {
        withDatabase(new DatabaseSync(':memory:'), db => {
            throws(() => operation(db), { code: 'ERR_INVALID_STATE' });
        });
    }
});
