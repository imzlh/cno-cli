import { strictEqual, ok, throws } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test('deno upstream: global aliases and mutable global names match Deno', () => {
    strictEqual(globalThis.self, globalThis);
    // Deno main-thread public API: window is present but undefined.
    strictEqual(globalThis.window, undefined);
    strictEqual(globalThis.navigator instanceof Navigator, true);

    const originalGlobal = globalThis.global;
    try {
        globalThis.global = 'can write global' as unknown as typeof globalThis;
        strictEqual(globalThis.global, 'can write global' as unknown as typeof globalThis);
    } finally {
        globalThis.global = originalGlobal;
    }

    const originalName = globalThis.name;
    try {
        globalThis.name = 'cno-name';
        strictEqual(name, 'cno-name');
    } finally {
        globalThis.name = originalName;
    }
});

// --- 2. Deno.env: get/set/has/delete/toObject ------------------------------

Deno.test('deno: Deno.env preserves empty snapshots and follows host key casing', () => {
    const key = 'CNO_ENV_SNAPSHOT_EMPTY';
    const previous = new Map([key, key.toLowerCase()].map((name) => [name, Deno.env.get(name)]));
    try {
        for (const name of previous.keys()) Deno.env.delete(name);
        Deno.env.set(key, '');
        const snapshot = Deno.env.toObject();
        strictEqual(Object.getPrototypeOf(snapshot), null);
        strictEqual(snapshot[key], '');
        ok(Object.keys(snapshot).includes(key));
        strictEqual(Deno.env.has(key), true);
        strictEqual(Deno.env.get(key), '');
        Deno.env.set(key, 'later');
        strictEqual(Deno.env.get(key), 'later');
        strictEqual(Deno.env.has(key), true);
        strictEqual(Deno.env.toObject()[key], 'later');
        strictEqual(Deno.env.get(key.toLowerCase()), Deno.build.os === 'windows' ? 'later' : undefined);
        strictEqual(snapshot[key], '');
        Deno.env.delete(key);
        strictEqual(Deno.env.get(key), undefined);
        strictEqual(Deno.env.has(key), false);
        strictEqual(snapshot[key], '');
        strictEqual(Deno.env.get('CNO_ORACLE_ENV_ABSENT'), undefined);
    } finally {
        for (const [name, value] of previous) {
            if (value === undefined) Deno.env.delete(name);
            else Deno.env.set(name, value);
        }
    }
});

Deno.test('deno: Deno.env rejects invalid keys and values before touching the host env', () => {
    for (const key of ['', '=', 'a=a', 'a\0a', 'A=B', 'A\0B']) {
        throws(() => Deno.env.get(key), TypeError);
        throws(() => Deno.env.set(key, 'value'), TypeError);
        throws(() => Deno.env.delete(key), TypeError);
    }
    throws(() => Deno.env.set('CNO_BAD_ENV_VALUE', 'v\0v'), TypeError);
    strictEqual(Deno.env.get('CNO_BAD_ENV_VALUE'), undefined);
});

Deno.test('deno upstream: Deno.env coerces non-symbol keys and values to strings', () => {
    const key = 123 as unknown as string;
    strictEqual(Deno.env.get(key), undefined);
    strictEqual(Deno.env.has(key), false);
    Deno.env.delete(key);

    Deno.env.set('CNO_ENV_COERCE_NULL', null as unknown as string);
    Deno.env.set('CNO_ENV_COERCE_NUMBER', 123 as unknown as string);
    Deno.env.set({ toString: () => 'CNO_ENV_OBJECT_KEY' } as unknown as string, { toString: () => 'object-value' } as unknown as string);
    try {
        strictEqual(Deno.env.get('CNO_ENV_COERCE_NULL'), 'null');
        strictEqual(Deno.env.get('CNO_ENV_COERCE_NUMBER'), '123');
        strictEqual(Deno.env.get('CNO_ENV_OBJECT_KEY'), 'object-value');
        strictEqual(Deno.env.has({ toString: () => 'CNO_ENV_OBJECT_KEY' } as unknown as string), true);
    } finally {
        Deno.env.delete('CNO_ENV_COERCE_NULL');
        Deno.env.delete('CNO_ENV_COERCE_NUMBER');
        Deno.env.delete('CNO_ENV_OBJECT_KEY');
    }

    throws(() => Deno.env.get(Symbol('key') as unknown as string), TypeError);
    throws(() => Deno.env.set('CNO_ENV_SYMBOL_VALUE', Symbol('value') as unknown as string), TypeError);
});

Deno.test('deno upstream: Deno.errors constructors preserve errno-style codes', () => {
    strictEqual(new Deno.errors.NotFound().code, 'ENOENT');
    strictEqual(new Deno.errors.AlreadyExists().code, 'EEXIST');
    strictEqual(new Deno.errors.PermissionDenied().code, 'EACCES');
    strictEqual(new Deno.errors.IsADirectory().code, 'EISDIR');
    strictEqual(new Deno.errors.NotADirectory().code, 'ENOTDIR');
});

// --- 8. Deno.cwd / Deno.chdir round-trip -----------------------------------

Deno.test('deno: chdir accepts root and file URL paths and rejects invalid destinations', async () => {
    const original = Deno.cwd();
    await withTempDir('deno-chdir', async (root) => {
        const spaced = join(root, 'space dir');
        Deno.mkdirSync(spaced);
        try {
            Deno.chdir('/');
            // Windows resolves '/' to the current drive root.
            if (Deno.build.os === 'windows') ok(/^[A-Za-z]:\\$/.test(Deno.cwd()), Deno.cwd());
            else strictEqual(Deno.cwd(), '/');
            Deno.chdir(new URL(`file://${spaced}`));
            strictEqual(Deno.cwd(), spaced);
            throws(() => Deno.chdir(new URL('https://example.com/not-file')), TypeError);
            throws(() => Deno.chdir(join(root, 'missing')), Deno.errors.NotFound);
            strictEqual(Deno.cwd(), spaced);
        } finally {
            Deno.chdir(original);
        }
    });
    strictEqual(Deno.cwd(), original);
});

Deno.test({
    name: 'deno upstream: cwd reports NotFound after current directory is removed',
    ignore: Deno.build.os === 'windows',
}, () => {
    const original = Deno.cwd();
    const root = Deno.makeTempDirSync({ prefix: 'cno-cwd-removed-' });
    try {
        Deno.chdir(root);
        Deno.removeSync(root);
        throws(() => Deno.cwd(), Deno.errors.NotFound);
    } finally {
        Deno.chdir(original);
    }
});

Deno.test({ name: 'deno upstream: mainModule and execPath are observable in file subprocesses', timeout: 10000 }, async () => {
    await withTempDir('deno-main-module', async (root) => {
        const script = join(root, 'main.ts');
        Deno.writeTextFileSync(script, `
            console.log(JSON.stringify({
                mainModule: Deno.mainModule,
                execPath: Deno.execPath(),
                argv0: Deno.args[0] ?? null
            }));
        `);

        const output = await new Deno.Command(Deno.execPath(), {
            args: ['run', script, 'arg0'],
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        strictEqual(output.success, true, decodeUtf8(output.stderr));
        const result = JSON.parse(decodeUtf8(output.stdout));
        strictEqual(result.mainModule, new URL(`file://${script}`).href);
        strictEqual(result.execPath, Deno.execPath());
        strictEqual(result.argv0, 'arg0');
    });
});

Deno.test('deno: args returns an independent snapshot and ignores reassignment', () => {
    const before = Deno.args.join('\0');
    const snapshot = Deno.args;
    snapshot.push('mutated');
    strictEqual(Deno.args.includes('mutated'), false);

    (Deno as unknown as { args: string[] }).args = ['ignored'];
    strictEqual(Deno.args.join('\0'), before);
});

Deno.test('deno: isatty matches stdio terminals and rejects invalid descriptors', () => {
    strictEqual(Deno.isatty(0), Deno.stdin.isTerminal());
    strictEqual(Deno.isatty(1), Deno.stdout.isTerminal());
    strictEqual(Deno.isatty(2), Deno.stderr.isTerminal());
    strictEqual(Deno.isatty(999999), false);
});

Deno.test('deno: refTimer and unrefTimer accept timer handles and reject invalid handles', async () => {
    let fired = false;
    let resolveFired!: () => void;
    const firedEvent = new Promise<void>((resolve) => { resolveFired = resolve; });
    const timer = setTimeout(() => { fired = true; resolveFired(); }, 1);
    Deno.unrefTimer(timer);
    Deno.refTimer(timer);
    Deno.unrefTimer(Number(timer));
    Deno.refTimer(Number(timer));
    Deno.unrefTimer(NaN);
    Deno.refTimer(NaN);
    throws(() => Deno.refTimer({} as unknown as number), /Invalid timer/);
    throws(() => Deno.unrefTimer({} as unknown as number), /Invalid timer/);
    await withTimeout(firedEvent, 3000, 'referenced timer callback');
    strictEqual(fired, true);
});

for (const { name, source, expected } of [
    {
        name: 'deno upstream: unrefTimer does not keep the event loop alive',
        source: `
            const timer = setTimeout(() => console.log('unexpected'), 200);
            Deno.unrefTimer(timer);
        `,
        expected: '',
    },
    {
        name: 'deno upstream: refTimer restores a previously unrefed timer',
        source: `
            const timer = setTimeout(() => console.log('fired'), 10);
            Deno.unrefTimer(timer);
            Deno.refTimer(timer);
        `,
        expected: 'fired\n',
    },
    {
        name: 'deno upstream: mixed ref and unref timers exit after referenced work',
        source: `
            setTimeout(() => console.log('1'), 20);
            setTimeout(() => console.log('2'), 40);
            const timer = setTimeout(() => console.log('unexpected'), 5000);
            Deno.unrefTimer(timer);
        `,
        expected: '1\n2\n',
    },
]) {
    Deno.test({ name, timeout: 10000 }, async () => {
        const output = await new Deno.Command(Deno.execPath(), {
            args: ['eval', source], stdout: 'piped', stderr: 'piped',
        }).output();
        strictEqual(output.code, 0, decodeUtf8(output.stderr));
        strictEqual(decodeUtf8(output.stdout), expected);
    });
}

Deno.test({ name: 'deno: exitCode accepts only integer numbers and drives Deno.exit', timeout: 10000 }, async () => {
    const check = await new Deno.Command(Deno.execPath(), {
        args: ['eval', `
            Deno.exitCode = 7;
            console.log('number=' + Deno.exitCode);
            for (const value of ['8', NaN, Infinity, {}, null, 1n]) {
                try {
                    Deno.exitCode = value;
                    console.log('accepted');
                } catch (error) {
                    console.log(error instanceof TypeError ? 'type-error' : error instanceof RangeError ? 'range-error' : 'other-error');
                }
            }
            try {
                Deno.exitCode = 3.14;
                console.log('accepted');
            } catch (error) {
                console.log(error instanceof RangeError ? 'range-error' : 'other-error');
            }
        `],
    }).output();
    strictEqual(check.success, false);
    strictEqual(check.code, 7);
    strictEqual(decodeUtf8(check.stderr), '');
    strictEqual(decodeUtf8(check.stdout).trim(), [
        'number=7',
        'type-error',
        'range-error',
        'range-error',
        'type-error',
        'type-error',
        'type-error',
        'range-error',
    ].join('\n'));

    const exited = await new Deno.Command(Deno.execPath(), {
        args: ['eval', `Deno.exitCode = 9; Deno.exit();`],
    }).output();
    strictEqual(exited.success, false);
    strictEqual(exited.code, 9);
    strictEqual(exited.signal, null);
});
