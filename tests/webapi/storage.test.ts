import { strictEqual, ok } from 'node:assert';
import { decodeUtf8 } from '../_helpers/bytes.ts';

const runIsolatedStorageEval = async (source: string) => {
    const dir = Deno.makeTempDirSync({ prefix: 'cno-storage-' });
    try {
        const output = await new Deno.Command(Deno.execPath(), {
            args: ['eval', source],
            env: { CNO_STORAGE_DIR: dir },
        }).output();
        strictEqual(output.success, true, decodeUtf8(output.stderr));
        strictEqual(decodeUtf8(output.stdout), 'ok\n');
    } finally {
        Deno.removeSync(dir, { recursive: true });
    }
};

Deno.test('webapi: localStorage retries initialization and supports key indices and clear', () => runIsolatedStorageEval(`
        const path = Deno.env.get('CNO_STORAGE_DIR') + '/.storage';
        Deno.writeTextFileSync(path, '');
        let failed = false;
        try {
            localStorage.setItem('k1', 'v1');
        } catch (error) {
            if (!error.message.includes('.storage')) throw error;
            failed = true;
        }
        if (!failed) throw new Error('storage initialized with a blocked directory');
        Deno.removeSync(path);
        localStorage.setItem('k1', 'v1');
        if (localStorage.getItem('k1') !== 'v1') throw new Error('storage retry failed');
        localStorage.setItem('k2', 'v2');
        if (localStorage.length !== 2) throw new Error('unexpected length ' + localStorage.length);
        const keys = [localStorage.key(0), localStorage.key(1)].sort();
        if (keys[0] !== 'k1' || keys[1] !== 'k2') throw new Error('unexpected keys ' + keys);
        if (localStorage.key(2) !== null) throw new Error('out-of-range key should be null');
        if (localStorage.key('1') !== localStorage.key(1)) throw new Error('key index was not coerced');
        localStorage.clear();
        if (localStorage.length !== 0) throw new Error('clear did not empty storage');
        if (localStorage.getItem('k1') !== null) throw new Error('k1 remained');
        if (localStorage.getItem('k2') !== null) throw new Error('k2 remained');
        console.log('ok');
    `));

Deno.test('webapi: localStorage and sessionStorage are independent', () => {
    const key = `cno-storage-${Deno.pid}-${Date.now()}-shared`;
    strictEqual(localStorage.getItem(key), null);
    strictEqual(sessionStorage.getItem(key), null);
    localStorage.setItem(key, 'local-value');
    sessionStorage.setItem(key, 'session-value');
    strictEqual(localStorage.getItem(key), 'local-value');
    strictEqual(sessionStorage.getItem(key), 'session-value');
    localStorage.removeItem(key);
    strictEqual(localStorage.getItem(key), null);
    strictEqual(sessionStorage.getItem(key), 'session-value');
    sessionStorage.removeItem(key);
    strictEqual(sessionStorage.getItem(key), null);
});

Deno.test('webapi upstream: storage globals are assignable without replacing storage objects', () => {
    const local = globalThis.localStorage;
    const session = globalThis.sessionStorage;
    try {
        (globalThis as typeof globalThis & { localStorage: unknown }).localStorage = 1;
        (globalThis as typeof globalThis & { sessionStorage: unknown }).sessionStorage = 1;
        strictEqual(globalThis.localStorage, local);
        strictEqual(globalThis.sessionStorage, session);
        ok(globalThis.localStorage instanceof Storage);
        ok(globalThis.sessionStorage instanceof Storage);
    } finally {
        (globalThis as typeof globalThis & { localStorage: Storage }).localStorage = local;
        (globalThis as typeof globalThis & { sessionStorage: Storage }).sessionStorage = session;
    }
});

Deno.test('webapi upstream: storage proxy supports ordinary and symbol properties', () => runIsolatedStorageEval(`
        localStorage.clear();
        localStorage.foo = 'foo';
        if (localStorage.foo !== 'foo') throw new Error('ordinary property did not round-trip');
        if (localStorage.getItem('foo') !== 'foo') throw new Error('ordinary property did not persist');
        if (!('foo' in localStorage)) throw new Error('ordinary property missing from proxy');

        const symbol = Symbol('bar');
        localStorage[symbol] = 'bar';
        if (localStorage[symbol] !== 'bar') throw new Error('symbol property did not round-trip');
        if (!(symbol in localStorage)) throw new Error('symbol property missing from proxy');
        Object.getOwnPropertyDescriptor(localStorage, Symbol('missing'));
        console.log('ok');
    `));

Deno.test('webapi upstream: storage proxy hides implementation fields', () => runIsolatedStorageEval(`
        localStorage.clear();
        const internalKeys = ['db', 'options', 'eventListeners', 'stmtCache'];

        for (const key of internalKeys) {
            if (key in localStorage) throw new Error('internal key leaked through has: ' + key);
            if (localStorage[key] !== undefined) throw new Error('internal key leaked through get: ' + key);
            if (Object.prototype.propertyIsEnumerable.call(localStorage, key)) {
                throw new Error('internal key leaked through descriptor: ' + key);
            }
        }

        const keys = Object.keys(localStorage);
        for (const key of internalKeys) {
            if (keys.includes(key)) throw new Error('internal key leaked through ownKeys: ' + key);
        }

        localStorage.db = 'stored';
        if (localStorage.db !== 'stored') throw new Error('storage key named db did not read back');
        if (localStorage.getItem('db') !== 'stored') throw new Error('storage key named db did not persist');
        if (!Object.keys(localStorage).includes('db')) throw new Error('storage key named db was hidden');
        localStorage.removeItem('db');
        console.log('ok');
    `));

Deno.test('webapi upstream: localStorage quota rejects oversize inserts and replacements atomically', () => runIsolatedStorageEval(`
        localStorage.clear();
        const bigValue = 'v'.repeat(11 * 1024 * 1024);
        const bigKey = 'k'.repeat(11 * 1024 * 1024);
        localStorage.setItem('existing', 'original');
        try {
            localStorage.setItem('existing', bigValue);
            throw new Error('oversize replacement was accepted');
        } catch (error) {
            if (error.name !== 'QuotaExceededError') throw error;
        }
        if (localStorage.getItem('existing') !== 'original') throw new Error('failed replacement changed data');
        localStorage.removeItem('existing');

        for (const [key, value, probe] of [
            ['k', bigValue, 'k'],
            [bigKey, 'v', bigKey],
            ['k'.repeat(5 * 1024 * 1024), 'v'.repeat(5 * 1024 * 1024), 'k'.repeat(5 * 1024 * 1024)],
        ]) {
            let rejected = false;
            try {
                localStorage.setItem(key, value);
            } catch (error) {
                rejected = true;
                if (!(error instanceof DOMException)) throw error;
                if (error.name !== 'QuotaExceededError') throw new Error('unexpected quota error name ' + error.name);
            }
            if (!rejected) throw new Error('oversize storage write was accepted');
            if (localStorage.getItem(probe) !== null) throw new Error('failed write stored data');
        }

        console.log('ok');
    `));
