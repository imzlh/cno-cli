/**
 * Unit tests for HistoryStore — drives the real shipped module via sqlite3.
 */
import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { join } from 'node:path';
import { runCnoWithInput } from '../_helpers/cli-stage-run';
import { withTempDir } from '../_helpers/temp.ts';
import { HistoryStore, HISTORY_DB_NAME } from '../../src/commands/repl/history.ts';
import { JSColorizer } from '../../src/commands/repl/colorizer.ts';
import { CompletionEngine } from '../../src/commands/repl/completion.ts';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const sqlite3 = import.meta.use('sqlite3');

function stripAnsi(value: string): string {
    return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

async function runRepl(
    input: string,
    cwd?: string,
    env?: Record<string, string>,
    timeoutMs = 7_000,
): Promise<string> {
    return await withTempDir('repl-home', async (tempHome) => {
        const home = env?.HOME ?? env?.USERPROFILE ?? tempHome;
        const output = await runCnoWithInput(
            ['repl'],
            input,
            cwd,
            { ...env, HOME: home, USERPROFILE: home },
            timeoutMs,
        );
        return stripAnsi(`${output.stdout}\n${output.stderr}`);
    });
}

function readDbLines(path: string): string[] {
    const db = sqlite3.open(path, sqlite3.O_READONLY);
    try {
        const rows = db.prepare('SELECT line FROM history ORDER BY id ASC').all();
        return rows
            .map((r: { line?: unknown }) => r.line)
            .filter((l: unknown): l is string => typeof l === 'string');
    } finally {
        try { db.close(); } catch { /* */ }
    }
}

Deno.test('HistoryStore: deduplicated appends persist immediately and reload after close', async () => {
    await withTempDir('hist-store-persist', (root) => {
        const path = join(root, HISTORY_DB_NAME);
        const store = new HistoryStore({ path });
        ok(store.append('x'));
        ok(!store.append('x'));
        ok(store.append('y'));
        deepStrictEqual(store.lines(), ['x', 'y']);
        deepStrictEqual(readDbLines(path), ['x', 'y']);
        store.close();
        store.close();
        const reopened = new HistoryStore({ path });
        deepStrictEqual(reopened.lines(), ['x', 'y']);
        reopened.close();
    });
});

Deno.test('HistoryStore: migrateFromTextFile imports legacy text once', async () => {
    await withTempDir('hist-store-migrate', (root) => {
        const path = join(root, HISTORY_DB_NAME);
        const text = join(root, '.cno_history');
        fs.writeFile(text, engine.encodeString('old one\r\nold two\r\n'), 0o600);
        const store = new HistoryStore({ path });
        store.migrateFromTextFile(text);
        deepStrictEqual(store.lines(), ['old one', 'old two']);
        deepStrictEqual(readDbLines(path), ['old one', 'old two']);
        // Second migrate is a no-op when memory already has lines.
        store.migrateFromTextFile(text);
        deepStrictEqual(store.lines(), ['old one', 'old two']);
        store.close();
    });
});

Deno.test('HistoryStore: prev/next navigate in-memory list', () => {
    const store = new HistoryStore({ path: null });
    store.append('a');
    store.append('b');
    store.resetCursor();
    strictEqual(store.prev('draft'), 'b');
    strictEqual(store.prev('draft'), 'a');
    strictEqual(store.next(), 'b');
    strictEqual(store.next(), 'draft');
    store.close();
});

Deno.test('HistoryStore: indexed history reloads and prunes across reopen', async () => {
    await withTempDir('hist-store-limit', (root) => {
        const path = join(root, HISTORY_DB_NAME);
        const database = sqlite3.open(path, sqlite3.O_CREATE | sqlite3.O_READWRITE);
        try {
            database.exec(`
                CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL, ts INTEGER NOT NULL);
                CREATE INDEX history_id_desc ON history(id DESC);
                INSERT INTO history(id, line, ts) VALUES
                    (-100, 'old negative', 0), (-7, '1', 1), (0, 'old zero', 0),
                    (3, '2', 2), (19, '3', 3), (500, '4', 4);
            `);
        } finally {
            database.close();
        }
        const store = new HistoryStore({ path, limit: 3 });
        try {
            deepStrictEqual(store.lines(), ['2', '3', '4']);
            ok(store.append('5'));
            deepStrictEqual(store.lines(), ['3', '4', '5']);
            deepStrictEqual(readDbLines(path), ['3', '4', '5']);
            const migrated = sqlite3.open(path, sqlite3.O_READONLY);
            try {
                const indexes = migrated.prepare('PRAGMA index_list(history)');
                try {
                    deepStrictEqual(indexes.all(), []);
                } finally {
                    indexes.finalize();
                }
            } finally {
                migrated.close();
            }
        } finally {
            store.close();
        }
        const reopened = new HistoryStore({ path, limit: 3 });
        try {
            deepStrictEqual(reopened.lines(), ['3', '4', '5']);
            ok(reopened.append('6'));
            deepStrictEqual(reopened.lines(), ['4', '5', '6']);
            deepStrictEqual(readDbLines(path), ['4', '5', '6']);
        } finally {
            reopened.close();
        }
    });
});

Deno.test('REPL colorizer: incomplete syntax and comment boundaries preserve lexer state', () => {
    const colorizer = new JSColorizer();
    ok(colorizer.colorize("'unterminated").invalid);
    ok(colorizer.colorize('/unterminated').invalid);
    ok(colorizer.colorize('({]').invalid);
    strictEqual(colorizer.colorize('/* unterminated').state, '/');
    strictEqual(colorizer.colorize('/*/').state, '/');
    strictEqual(colorizer.colorize('/**/').state, '');
    deepStrictEqual(colorizer.colorize('//\r\n1').styles, ['comment', 'comment', 'comment', 'default', 'number']);
    deepStrictEqual(colorizer.colorize('//\u20281').styles, ['comment', 'comment', 'comment', 'comment']);
    strictEqual(colorizer.colorize('`unterminated').state, '`');
    for (const source of ['({[', '({[1]}) /* unfinished', '({[1]}) `unfinished']) {
        const result = colorizer.colorize(source);
        strictEqual(result.invalid, false);
        ok(result.state);
    }
    for (const source of ['({[1]})', '({[1]}) /* complete */', '({[1]}) `complete`']) {
        const result = colorizer.colorize(source);
        strictEqual(result.invalid, false);
        strictEqual(result.state, '');
    }
    ok(colorizer.colorize('({[1)').invalid);
    deepStrictEqual(colorizer.colorize('(\n).help').styles.slice(-4), Array(4).fill('directive'));
});

Deno.test('REPL completion: ordinary paths work and throwing accessors are contained', () => {
    const completion = new CompletionEngine();
    ok(completion.getCompletions('console.lo', 10).completions.includes('log'));
    const key = '__cno_repl_completion_throwing__';
    Object.defineProperty(globalThis, key, {
        configurable: true,
        get() { throw new Error('completion getter'); },
    });
    try {
        deepStrictEqual(completion.getCompletions(`${key}.`, key.length + 1).completions, []);
    } finally {
        delete (globalThis as Record<string, unknown>)[key];
    }
});

Deno.test({ name: 'REPL serializes piped lines and preserves EOF order', timeout: 10000 }, async () => {
    const output = await runRepl(
        'globalThis.replOrder = []\n' +
        'await new Promise(r => setTimeout(() => { replOrder.push(1); r(0) }, 30))\n' +
        'replOrder.push(2)\n' +
        'replOrder\n' +
        '.q\n',
    );
    // Node's inspect (and cno's) renders an array with inner padding:
    // `[ 1, 2 ]`, not `[1, 2]`. The intent here is the ordering — the awaited
    // timer must land before the next piped line — not the spacing.
    ok(output.includes('[ 1, 2 ]'), output);
});

Deno.test({ name: 'REPL .load preserves the supplied TypeScript path', timeout: 10000 }, async () => {
    await withTempDir('repl-load', async (root) => {
        await Deno.writeTextFile(join(root, 'loaded.ts'), 'globalThis.replLoaded = 17;\n');
        const output = await runRepl('.load loaded.ts\nreplLoaded\n.q\n', root, { HOME: root });
        ok(output.includes('17'), output);
        ok(!output.includes('loaded.ts.js'), output);
    });
});

Deno.test({ name: 'REPL recovers after invalid syntax and accepts the next line', timeout: 10000 }, async () => {
    const output = await runRepl("'unterminated\n1 + 2\n.q\n");
    ok(output.includes('TransformError'), output);
    ok(output.includes('\n3\n'), output);
});

Deno.test({ name: 'REPL completion lists only after a second Tab', timeout: 10000 }, async () => {
    const oneTab = await runRepl('con\t\n.q\n');
    const twoTabs = await runRepl('con\t\t\n.q\n');
    ok(!oneTab.includes('confirm      console      constructor'), oneTab);
    ok(twoTabs.includes('confirm      console      constructor'), twoTabs);
});
