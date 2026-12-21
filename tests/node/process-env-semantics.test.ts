/**
 * process.env semantics, measured against real Node v24.18.0 on win32.
 *
 * Every expectation here was captured differentially from `node` on the same
 * host (probes: D:/tmp/ag-env1.cjs .. ag-env5.cjs), not asserted from memory.
 *
 * The Proxy target must stay permanently EMPTY. `ownKeys` reports only the OS
 * environment, so an own property parked on the target breaks the ES invariant
 * "ownKeys must report every non-configurable own key" and makes Object.keys,
 * for..in, spread and JSON.stringify throw for the REST OF THE PROCESS. The
 * defineProperty tests below are the regression guard for that.
 */
import { ok, strictEqual, throws } from 'node:assert';
import * as nodeProcess from 'node:process';

const isWindows = process.platform === 'win32';
let envKeySequence = 0;

function withEnvKey<T>(label: string, fn: (key: string) => T): T {
    const key = `CNO_TEST_${label}_${process.pid}_${Date.now()}_${envKeySequence++}`;
    try {
        return fn(key);
    } finally {
        delete process.env[key];
    }
}

async function withEnvKeyAsync<T>(label: string, fn: (key: string) => Promise<T>): Promise<T> {
    const key = `CNO_TEST_${label}_${process.pid}_${Date.now()}_${envKeySequence++}`;
    try {
        return await fn(key);
    } finally {
        delete process.env[key];
    }
}

// The tests below deliberately exercise the GLOBAL `process.env`, because that
// is the object real user code touches. Note that cno currently exposes TWO
// distinct env Proxy instances (see the identity test immediately below), and
// `cno run` resolves the global to a copy baked into the binary while
// `import ... from 'node:process'` resolves to the live src/node/process/mod.ts.
// A fix to the proxy therefore only reaches user code after a REBUILD.

Deno.test('process.env: the global and node:process share one env object', () => {
    strictEqual(
        globalThis.process as unknown as object,
        (nodeProcess as unknown as { default: object }).default,
        'the process object itself should be shared',
    );
    // Compared with ok(), not strictEqual(), so a failure does not dump the
    // entire environment (which may hold tokens) into the test log.
    ok(
        (globalThis.process as unknown as { env: object }).env
            === (nodeProcess as unknown as { env: object }).env,
        'globalThis.process.env and node:process env are different Proxy instances',
    );
});

// --- case-insensitivity on Windows ------------------------------------------

Deno.test({ name: 'process.env: PATH/Path/path agree on Windows', ignore: !isWindows }, () => {
    strictEqual(typeof process.env.PATH, 'string');
    strictEqual(process.env.PATH, process.env.Path);
    strictEqual(process.env.PATH, process.env.path);
});

Deno.test({ name: 'process.env: a cross-case write hits the same slot', ignore: !isWindows }, () => {
    let key = `CnoCase1_${process.pid}_${Date.now()}`;
    while (key in process.env) key += '_';
    try {
        process.env[key] = 'first';
        strictEqual(process.env[key.toUpperCase()], 'first');
        strictEqual(process.env[key.toLowerCase()], 'first');
        process.env[key.toUpperCase()] = 'second';
        strictEqual(process.env[key], 'second');
        // exactly one key, keeping the ORIGINAL writer's casing
        const matching = Object.keys(process.env).filter(k => k.toUpperCase() === key.toUpperCase());
        strictEqual(matching.length, 1, `expected 1 key, got ${JSON.stringify(matching)}`);
        strictEqual(matching[0], key);
    } finally {
        delete process.env[key];
    }
});

Deno.test({ name: 'process.env: a cross-case delete removes the variable', ignore: !isWindows }, () => {
    let key = `CnoCase2_${process.pid}_${Date.now()}`;
    while (key in process.env) key += '_';
    try {
        process.env[key] = 'v';
        delete process.env[key.toLowerCase()];
        strictEqual(key.toUpperCase() in process.env, false);
        strictEqual(process.env[key], undefined);
        strictEqual(Object.keys(process.env).filter(k => k.toUpperCase() === key.toUpperCase()).length, 0);
    } finally {
        delete process.env[key];
    }
});

// --- enumeration ------------------------------------------------------------

Deno.test('process.env: keys are unique, readable, and free of unusable names', () => {
    const keys = Object.keys(process.env);
    ok(keys.length > 0);
    strictEqual(keys.length, new Set(keys).size, 'exact duplicate key');
    if (isWindows) {
        strictEqual(keys.length, new Set(keys.map(k => k.toUpperCase())).size, 'case-duplicate key');
    }
    ok(!keys.includes(''), 'empty key name enumerated');
    ok(!keys.some(k => k.includes('=')), 'key name containing = enumerated');
    // enumeration and access must agree: a listed key must be readable
    const unreadable = keys.filter(k => process.env[k] === undefined);
    strictEqual(unreadable.length, 0, `listed but unreadable: ${JSON.stringify(unreadable.slice(0, 5))}`);
});

Deno.test('process.env: for..in, getOwnPropertyNames and entries agree with keys', () => {
    const keys = Object.keys(process.env);
    const forIn: string[] = [];
    for (const k in process.env) forIn.push(k);
    strictEqual(JSON.stringify(forIn), JSON.stringify(keys));
    strictEqual(JSON.stringify(Object.getOwnPropertyNames(process.env)), JSON.stringify(keys));
    strictEqual(Object.entries(process.env).length, keys.length);
    ok(Object.values(process.env).every(v => typeof v === 'string'));
});

Deno.test('process.env: spread and Object.assign copy every key', () => withEnvKey('spread', key => {
    process.env[key] = 'sv';
    const spread = { ...process.env };
    strictEqual(spread[key], 'sv');
    strictEqual(Object.keys(spread).length, Object.keys(process.env).length);
    strictEqual(Object.keys(Object.assign({}, process.env)).length, Object.keys(process.env).length);
    strictEqual(typeof JSON.stringify(process.env), 'string');
}));

// --- value coercion (Node applies ToString; undefined does NOT delete) ------

Deno.test('process.env: values are coerced with ToString', () => {
    for (const [key, value, expected] of [
        ['CnoNum', 42, '42'],
        ['CnoObj', { a: 1 }, '[object Object]'],
        ['CnoArr', [1, 2], '1,2'],
        ['CnoBool', true, 'true'],
        ['CnoNull', null, 'null'],
        ['CnoTP', { [Symbol.toPrimitive]: () => 'viaToPrimitive' }, 'viaToPrimitive'],
        ['CnoUni', 'café-日本', 'café-日本'],
    ] as const) {
        withEnvKey(key, uniqueKey => {
            process.env[uniqueKey] = value as unknown as string;
            strictEqual(process.env[uniqueKey], expected);
        });
    }
});

Deno.test('process.env: assigning undefined stores "undefined" and does not delete', () => withEnvKey('undef', key => {
    process.env[key] = 'present';
    process.env[key] = undefined as unknown as string;
    strictEqual(process.env[key], 'undefined');
    strictEqual(key in process.env, true);
}));

Deno.test('process.env: a symbol value throws rather than becoming "Symbol(x)"', () => {
    withEnvKey('symbol-value', key => {
        throws(
            () => { process.env[key] = Symbol('s') as unknown as string; },
            (e: unknown) => e instanceof TypeError && /Cannot convert a Symbol value to a string/.test((e as Error).message),
        );
        strictEqual(process.env[key], undefined);
    });
});

Deno.test('process.env: a symbol key throws and is not parked on the target', () => {
    for (const key of [Symbol('cno-key'), Symbol.for('cno-process-env-symbol')]) {
        throws(
            () => { (process.env as Record<symbol, string>)[key] = 'v'; },
            (e: unknown) => e instanceof TypeError && /Cannot convert a Symbol value to a string/.test((e as Error).message),
        );
        strictEqual(Reflect.has(process.env, key), false);
        strictEqual(Object.getOwnPropertySymbols(process.env).length, 0);
        // and enumeration is still intact
        ok(Object.keys(process.env).length > 0);
        strictEqual(Reflect.deleteProperty(process.env, key), true);
    }
});

Deno.test('process.env: an empty-string value round-trips and enumerates', () => withEnvKey('empty', key => {
    process.env[key] = '';
    strictEqual(process.env[key], '');
    strictEqual(key in process.env, true);
    ok(Object.keys(process.env).includes(key));
    ok(Object.hasOwn(process.env, key));
}));

// --- unusable names fail silently, the way Node fails ----------------------

Deno.test('process.env: unusable keys are silent no-ops', () => {
    for (const key of ['', '\0', '=c:']) {
        strictEqual(process.env[key], undefined);
        strictEqual(key in process.env, false);
    }
    for (const [key, value] of [['CnoA=B', 'z'], ['', 'ek']] as const) {
        process.env[key] = value;
        strictEqual(process.env[key], undefined);
        ok(!Object.keys(process.env).includes(key));
    }
});

Deno.test('process.env: deleting a missing variable returns true', () => {
    strictEqual(delete process.env.CNO_NO_SUCH_VARIABLE_XYZ, true);
});

// --- descriptors ------------------------------------------------------------

Deno.test('process.env: an existing variable reports a full writable descriptor', () => {
    withEnvKey('descriptor', key => {
        process.env[key] = 'dv';
        strictEqual(process.env[key], 'dv');
        ok(key in process.env);
        const d = Object.getOwnPropertyDescriptor(process.env, key);
        ok(d, 'descriptor missing');
        strictEqual(d.value, 'dv');
        strictEqual(d.writable, true, 'writable must be spelled out; omitting it defaults to false');
        strictEqual(d.enumerable, true);
        strictEqual(d.configurable, true);
        delete process.env[key];
        strictEqual(process.env[key], undefined);
        ok(!(key in process.env));
    });
});

Deno.test('process.env: a missing variable has no descriptor', () => {
    strictEqual(Object.getOwnPropertyDescriptor(process.env, 'CNO_NO_SUCH_VARIABLE_XYZ'), undefined);
});

// --- defineProperty: the poison regression --------------------------------

Deno.test('process.env: defineProperty rejects a non-full descriptor and stays usable', () => {
    const before = Object.keys(process.env).length;
    withEnvKey('poison', key => {
        throws(
            () => Object.defineProperty(process.env, key, { value: 'p' }),
            (e: unknown) => (e as { code?: string }).code === 'ERR_INVALID_OBJECT_DEFINE_PROPERTY',
        );
        strictEqual(process.env[key], undefined);
    });
    // The critical part: the rejection must not have poisoned the target.
    ok(Object.keys(process.env).length >= before, 'Object.keys broke after a rejected defineProperty');
    let n = 0;
    for (const _k in process.env) n++;
    ok(n > 0, 'for..in broke after a rejected defineProperty');
    ok(Object.keys({ ...process.env }).length > 0, 'spread broke');
    strictEqual(typeof JSON.stringify(process.env), 'string');
});

Deno.test('process.env: defineProperty rejects an accessor descriptor', () => {
    withEnvKey('accessor', key => throws(
        () => Object.defineProperty(process.env, key, { get: () => 'g', configurable: true, enumerable: true }),
        (e: unknown) => (e as { code?: string }).code === 'ERR_INVALID_OBJECT_DEFINE_PROPERTY'
            && /accessor/.test((e as Error).message),
    ));
    ok(Object.keys(process.env).length > 0);
});

Deno.test('process.env: a full data descriptor writes through to the environment', () => withEnvKey('data-descriptor', key => {
    Object.defineProperty(process.env, key, {
        value: 'dv5', writable: true, enumerable: true, configurable: true,
    });
    strictEqual(process.env[key], 'dv5');
    ok(Object.keys(process.env).includes(key), 'defineProperty wrote to the target, not the OS');
}));

Deno.test('process.env: preventExtensions throws and the object stays extensible', () => {
    throws(() => Object.preventExtensions(process.env), TypeError);
    strictEqual(Object.isExtensible(process.env), true);
    strictEqual(Object.isFrozen(process.env), false);
    strictEqual(Object.isSealed(process.env), false);
});

// --- propagation to a child ------------------------------------------------

Deno.test('process.env: a set propagates to a spawned child', async () => withEnvKeyAsync('child', async key => {
    process.env[key] = 'childValue';
    const cmd = new Deno.Command(process.execPath, {
        args: ['run', '-'],
        stdin: 'piped',
        stdout: 'piped',
        stderr: 'piped',
    });
    const child = cmd.spawn();
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(`console.log(String(process.env[${JSON.stringify(key)}]));\n`));
    await w.close();
    const out = await child.output();
    const text = new TextDecoder().decode(out.stdout).trim();
    strictEqual(text, 'childValue', `child stderr: ${new TextDecoder().decode(out.stderr).slice(0, 200)}`);
}));
