import { strictEqual, ok, match, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import * as os from 'node:os';
import * as util from 'node:util';

// --- os: EOL matches platform ------------------------------------------------

Deno.test('os: EOL is \\n on non-Windows', () => {
    if (os.platform() !== 'win32') {
        strictEqual(os.EOL, '\n');
    }
});

// --- os: totalmem / freemem are positive, totalmem >= freemem ---------------

Deno.test('os: totalmem >= freemem and both positive', () => {
    ok(os.totalmem() > 0);
    ok(os.freemem() > 0);
    ok(os.totalmem() >= os.freemem());
});

// --- os: loadavg returns 3 numbers on non-Windows ---------------------------

Deno.test('os: loadavg returns array of 3 numbers', () => {
    const la = os.loadavg();
    ok(Array.isArray(la));
    strictEqual(la.length, 3);
    for (const v of la) ok(typeof v === 'number');
});

// --- os: cpus returns non-empty array with expected shape -------------------

Deno.test('os: cpus returns array of CpuInfo objects', () => {
    const cpus = os.cpus();
    ok(Array.isArray(cpus));
    ok(cpus.length > 0, 'must have at least one CPU entry');
    const c = cpus[0]!;
    ok(typeof c.model === 'string');
    ok(typeof c.speed === 'number');
    ok(typeof c.times === 'object');
    ok(c.times.user >= 0);
    ok(c.times.sys >= 0);
    ok(c.times.idle >= 0);
});

// --- os: networkInterfaces returns object of arrays -------------------------

Deno.test('os: networkInterfaces returns object of interface arrays', () => {
    const nis = os.networkInterfaces();
    ok(nis && typeof nis === 'object');
    const keys = Object.keys(nis);
    ok(keys.length > 0, 'must have at least one interface family');
    for (const k of keys) {
        const arr = (nis as Record<string, unknown>)[k];
        ok(Array.isArray(arr), `${k} must be an array`);
    }
});

// --- os: userInfo returns object -------------------------------------------

Deno.test('os: userInfo returns object with uid/gid/homedir', () => {
    const u = os.userInfo();
    ok(u && typeof u === 'object');
    ok('uid' in u && 'gid' in u);
    ok(typeof u.homedir === 'string' && u.homedir.length > 0);
});

Deno.test('os: userInfo supports buffer encoding', () => {
    const u = os.userInfo({ encoding: 'buffer' });
    ok(Buffer.isBuffer(u.username));
    ok(Buffer.isBuffer(u.homedir));
    ok(u.shell === null || Buffer.isBuffer(u.shell));
});

// --- os: availableParallelism / cpus().length -------------------------------

Deno.test('os: availableParallelism is a positive integer', () => {
    const parallelism = os.availableParallelism();
    ok(Number.isInteger(parallelism) && parallelism > 0);
    strictEqual(parallelism, navigator.hardwareConcurrency);
});

// --- os: devNull / hostname() / release() -----------------------------------

Deno.test('os: devNull is string; hostname() and release() return strings', () => {
    ok(typeof os.devNull === 'string' && os.devNull.length > 0);
    ok(typeof os.hostname() === 'string' && os.hostname().length > 0);
    ok(typeof os.release() === 'string' && os.release().length > 0);
    ok(typeof os.tmpdir() === 'string' && os.tmpdir().length > 0);
    ok(typeof os.type() === 'string' && os.type().length > 0);
    ok(os.uptime() >= 0);
    ok(['LE', 'BE'].includes(os.endianness()));
});

Deno.test('os upstream: arch and machine follow Deno.build mappings', () => {
    if (Deno.build.arch === 'x86_64') {
        strictEqual(os.arch(), 'x64');
    } else if (Deno.build.arch === 'aarch64') {
        strictEqual(os.arch(), 'arm64');
    } else {
        strictEqual(os.arch(), Deno.build.arch);
    }

    if (Deno.build.arch === 'aarch64') {
        strictEqual(os.machine(), 'arm64');
    } else {
        strictEqual(os.machine(), Deno.build.arch);
    }
});

Deno.test('os upstream: homedir remains a string when HOME is unset', () => {
    const previous = Deno.env.get('HOME');
    try {
        Deno.env.delete('HOME');
        strictEqual(typeof os.homedir(), 'string');
    } finally {
        if (previous === undefined) {
            Deno.env.delete('HOME');
        } else {
            Deno.env.set('HOME', previous);
        }
    }
});

Deno.test('os: getPriority validates pid range before native call', () => {
    throws(() => os.getPriority(3.15), RangeError);
    throws(() => os.getPriority(9999999999), RangeError);
});

Deno.test('os: setPriority validates pid and priority ranges before native call', () => {
    throws(() => os.setPriority(3.15), RangeError);
    throws(() => os.setPriority(-21), RangeError);
    throws(() => os.setPriority(20), RangeError);
    throws(() => os.setPriority(0, 3.15), RangeError);
    throws(() => os.setPriority(9999999999, 0), RangeError);
});

// --- util: format interpolates ---------------------------------------------

Deno.test('util: format interpolates %s %d %j %%', () => {
    strictEqual(util.format('%s:%d', 'a', 1), 'a:1');
    strictEqual(util.format('%j', { a: 1 }), JSON.stringify({ a: 1 }));
    // Node returns the format string untouched when there are no substitution
    // args, so `%%` is NOT collapsed here. Verified against node v24.18.
    strictEqual(util.format('100%%'), '100%%');
    strictEqual(util.format('100%%', 1), '100% 1');
});

// --- util: inspect formats objects and options -----------------------------

Deno.test('util: inspect formats object with colors option', () => {
    const s = util.inspect({ a: 1, b: 'two' }, { colors: false });
    ok(s.includes('a: 1') || s.includes("'a'"));
    ok(s.includes('two'));
});

// --- util: isDeepStrictEqual -----------------------------------------------

Deno.test('util: isDeepStrictEqual compares structurally', () => {
    ok(util.isDeepStrictEqual({ a: 1 }, { a: 1 }));
    ok(!util.isDeepStrictEqual({ a: 1 }, { a: 2 }));
});

Deno.test('util: promisify preserves this binding when called with .call', async () => {
    const obj = {
        value: 42,
        method(this: { value: number }, cb: (e: any, r: number) => void) {
            cb(null, this.value);
        },
    };
    const pfn = util.promisify(obj.method);
    strictEqual(await pfn.call(obj), 42);
});

Deno.test('util: promisify rejects callback errors and exposes custom symbol on wrapper', async () => {
    const fn = (cb: (e: Error | null, r?: number) => void) => cb(new Error('bad'));
    const pfn = util.promisify(fn);
    strictEqual((pfn as any)[util.promisify.custom], pfn);
    let err: Error | null = null;
    try {
        await pfn();
    } catch (e) {
        err = e as Error;
    }
    strictEqual(err?.message, 'bad');
});

Deno.test('util: callbackify wraps undefined rejection with ERR_FALSY_VALUE_REJECTION', async () => {
    const cbFn = util.callbackify(async () => { throw undefined; });
    await new Promise<void>((resolve, reject) => {
        cbFn((err: Error & { reason?: unknown; code?: string }) => {
            try {
                ok(err instanceof Error);
                strictEqual(err.reason, undefined);
                strictEqual(err.code, 'ERR_FALSY_VALUE_REJECTION');
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    });
});

Deno.test('util: callbackify invokes callback asynchronously', async () => {
    const cbFn = util.callbackify(async () => 'ok');
    let sync = true;
    await new Promise<void>((resolve, reject) => {
        cbFn((err: Error | null, value: string) => {
            try {
                strictEqual(sync, false);
                strictEqual(err, null);
                strictEqual(value, 'ok');
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        sync = false;
    });
});

// --- util: types helper ----------------------------------------------------

Deno.test('util.types.isPromise exists', () => {
    const types = (util as typeof util & { types: { isPromise: (v: unknown) => boolean } }).types;
    ok(typeof types === 'object');
    ok(typeof types.isPromise === 'function');
    ok(types.isPromise(Promise.resolve()));
    ok(!types.isPromise({ then: 1 }));
});

Deno.test('util.types recognizes typed arrays and boxed primitives', () => {
    const types = util.types;
    ok(types.isTypedArray(new Uint16Array(2)));
    ok(!types.isTypedArray(new DataView(new ArrayBuffer(4))));
    ok(types.isArrayBufferView(new DataView(new ArrayBuffer(4))));
    ok(types.isBoxedPrimitive(new Number(1)));
    ok(types.isBoxedPrimitive(Object(Symbol('x'))));
    ok(!types.isBoxedPrimitive(Symbol('x')));
});

Deno.test('util: toUSVString replaces lone surrogates', () => {
    strictEqual(util.toUSVString('\uD800ok\uDC00'), '\uFFFDok\uFFFD');
});

Deno.test('util: parseArgs parses string and boolean options', () => {
    const parsed = util.parseArgs({
        args: ['--name', 'x', '--flag'],
        options: {
            name: { type: 'string' },
            flag: { type: 'boolean' },
        },
    });
    strictEqual(parsed.values.name, 'x');
    strictEqual(parsed.values.flag, true);
    strictEqual(parsed.positionals.length, 0);
});

Deno.test('util: parseArgs supports loose unknown options and option terminator', () => {
    const parsed = util.parseArgs({
        args: ['--name=alice', '--flag=false', '--unknown', '--', '--literal', 'file.txt'],
        options: {
            name: { type: 'string' },
            flag: { type: 'boolean' },
        },
        strict: false,
    });
    strictEqual(parsed.values.name, 'alice');
    strictEqual(parsed.values.flag, 'false');
    strictEqual(parsed.values.unknown, true);
    strictEqual(parsed.positionals.join(','), '--literal,file.txt');
});

Deno.test('util: parseArgs supports short names multiple defaults and negative booleans', () => {
    const parsed = util.parseArgs({
        args: ['-n', 'alice', '--tag=a', '--tag', 'b', '--no-color'],
        options: {
            name: { type: 'string', short: 'n' },
            tag: { type: 'string', multiple: true, default: ['base'] },
            color: { type: 'boolean', default: true },
        },
        allowNegative: true,
    });
    strictEqual(parsed.values.name, 'alice');
    strictEqual((parsed.values.tag as string[]).join(','), 'base,a,b');
    strictEqual(parsed.values.color, false);
});

Deno.test('util: parseArgs reports strict boolean inline values', () => {
    let err: any;
    try {
        util.parseArgs({
            args: ['--flag=false'],
            options: { flag: { type: 'boolean' } },
        });
    } catch (e) {
        err = e;
    }
    strictEqual(err?.code, 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE');
});

Deno.test('util: transferableAbortController returns abort controller with signal', () => {
    const controller = (util as typeof util & {
        transferableAbortController: () => AbortController;
    }).transferableAbortController();
    ok(typeof controller.abort === 'function');
    strictEqual(controller.signal.aborted, false);
    controller.abort('stop');
    strictEqual(controller.signal.aborted, true);
    strictEqual(controller.signal.reason, 'stop');
});

Deno.test('util: transferableAbortSignal returns signal-like object', () => {
    const signal = (util as typeof util & {
        transferableAbortSignal: (signal: AbortSignal) => AbortSignal;
    }).transferableAbortSignal(new AbortController().signal);
    strictEqual(typeof signal.aborted, 'boolean');
    strictEqual(typeof signal.addEventListener, 'function');
});

// --- os: cidr is derived from the netmask, not hardcoded ---------------------

Deno.test('os: networkInterfaces cidr prefix comes from the netmask', () => {
    for (const entries of Object.values(os.networkInterfaces())) {
        for (const iface of entries ?? []) {
            if (iface.cidr === null) continue;
            const [addr, prefix] = iface.cidr.split('/');
            strictEqual(addr, iface.address);
            const bits = Number(prefix);
            ok(Number.isInteger(bits));
            // A /32 (v4) or /128 (v6) must be backed by an all-ones netmask.
            if (iface.family === 'IPv4') {
                ok(bits >= 0 && bits <= 32);
                if (bits === 32) strictEqual(iface.netmask, '255.255.255.255');
                if (iface.netmask === '255.255.255.0') strictEqual(bits, 24);
                if (iface.netmask === '255.0.0.0') strictEqual(bits, 8);
            } else {
                ok(bits >= 0 && bits <= 128);
                if (iface.netmask === 'ffff:ffff:ffff:ffff::') strictEqual(bits, 64);
            }
        }
    }
});

// --- os: constants.errno holds platform errno, not libuv codes --------------

Deno.test('os: constants.errno uses platform values', () => {
    const { errno } = os.constants;
    // libuv would report -4092/4092 for EACCES; Node reports the platform value.
    strictEqual(errno.EACCES, 13);
    strictEqual(errno.ENOENT, 2);
    strictEqual(errno.EPERM, 1);
    strictEqual(errno.EEXIST, 17);
    for (const [name, value] of Object.entries(errno)) {
        // Winsock codes are legitimately 10000+; only the 4000-4100 band would
        // mean a raw libuv code leaked through.
        if (name.startsWith('WSA')) {
            ok(value >= 10000, `${name}=${value} is not a Winsock code`);
            continue;
        }
        ok(value > 0 && value < 4000, `${name}=${value} looks like a libuv code`);
    }
});

Deno.test('os: constants.UV_UDP_REUSEADDR is 4', () => {
    strictEqual(os.constants.UV_UDP_REUSEADDR, 4);
});

Deno.test('os: dlopen constants are empty on Windows', () => {
    if (os.platform() === 'win32') {
        strictEqual(Object.keys(os.constants.dlopen).length, 0);
    } else {
        strictEqual(os.constants.dlopen.RTLD_NOW, 2);
    }
});

// --- os: Symbol.toPrimitive on the zero-arg getters -------------------------

Deno.test('os: getters coerce to their value like Node', () => {
    // freemem/uptime change between the two reads, so only assert that the
    // coercion no longer yields function source.
    const volatileNames = new Set(['freemem', 'uptime']);
    const names = [
        'arch', 'availableParallelism', 'endianness', 'freemem', 'homedir',
        'hostname', 'machine', 'platform', 'release', 'tmpdir', 'totalmem',
        'type', 'uptime', 'version',
    ] as const;
    for (const name of names) {
        const fn = os[name] as unknown as () => unknown;
        const coerced = `${fn}`;
        ok(!coerced.startsWith('function'), `${name} lacks Symbol.toPrimitive`);
        if (!volatileNames.has(name)) strictEqual(coerced, String(fn()), name);
    }
});

Deno.test('os: devNull uses the lowercase Windows form', () => {
    // The literal is \\.\nul — four backslashes here escape to two, plus \\n.
    strictEqual(os.devNull, os.platform() === 'win32' ? '\\\\.\\nul' : '/dev/null');
});
