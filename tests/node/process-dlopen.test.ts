/**
 * process.dlopen — same Node-API loader as CJS require('*.node').
 * Success path: repo-local N-API fixture (built from addon.c if needed).
 */
import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { existsSync, mkdtempSync, openSync, readSync, closeSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { createRequire, Module } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/napi-addon/', import.meta.url));
/**
 * A .node is a platform-native shared library, so the artifact is tagged with
 * platform+arch. An untagged name let a Linux-built ELF sit in the tree and be
 * handed to a Windows cno.exe, which reported "is not a valid Win32
 * application" — a stale-artifact bug that looked like a missing dlopen.
 */
const fixtureBase = join(FIXTURE_DIR, `cno_napi_fixture-${process.platform}-${process.arch}`);
const FIXTURE_NODE = `${fixtureBase}.node`;
const LEGACY_NODE = `${fixtureBase}-v8.node`;
const FUTURE_NODE = `${fixtureBase}-v11.node`;
const fixtureVersions = new Map([[FIXTURE_NODE, 10], [LEGACY_NODE, 8], [FUTURE_NODE, 11]]);

type FixtureBuildResult =
    | { kind: 'built' }
    | { kind: 'unavailable'; reason: string }
    | { kind: 'failed'; reason: string };

/** Magic bytes the host loader will accept, per platform. */
function hasNativeObjectFormat(file: string): boolean {
    let fd: number;
    try {
        fd = openSync(file, 'r');
    } catch {
        return false;
    }
    try {
        const head = Buffer.alloc(4);
        if (readSync(fd, head, 0, 4, 0) < 4) return false;
        if (process.platform === 'win32') return head[0] === 0x4d && head[1] === 0x5a; // "MZ"
        if (process.platform === 'darwin') {
            const be = head.readUInt32BE(0);
            // Mach-O 32/64 (either endianness) or a universal binary.
            return be === 0xfeedface || be === 0xfeedfacf ||
                be === 0xcefaedfe || be === 0xcffaedfe ||
                be === 0xcafebabe || be === 0xbebafeca;
        }
        return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46; // ELF
    } finally {
        closeSync(fd);
    }
}

/** Locate a Visual Studio install with the requested target compiler. */
function findMsvcRoot(machine: 'x64' | 'arm64'): string | null {
    const vcvarsName = `vcvars${machine === 'arm64' ? 'arm64' : '64'}.bat`;
    const fromEnv = process.env.VSINSTALLDIR;
    if (fromEnv && existsSync(join(fromEnv, 'VC/Auxiliary/Build', vcvarsName))) return fromEnv;
    const vswhere = join(
        process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)',
        'Microsoft Visual Studio/Installer/vswhere.exe',
    );
    if (!existsSync(vswhere)) return null;
    const r = spawnSync(vswhere, [
        '-all', '-products', '*',
        '-property', 'installationPath',
    ], { encoding: 'utf8' });
    if (r.error) throw new Error(`failed to run vswhere: ${r.error.message}`, { cause: r.error });
    if (r.status !== 0) {
        throw new Error(`vswhere failed with status ${r.status ?? r.signal}: ${r.stderr ?? ''}`);
    }
    const roots = (r.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
    for (const root of roots) {
        if (!existsSync(root)) throw new Error(`vswhere returned a missing Visual Studio path: ${root}`);
        if (existsSync(join(root, 'VC/Auxiliary/Build', vcvarsName))) return root;
    }
    return null;
}

function hasMsvcCommand(command: string): boolean {
    const result = spawnSync('where.exe', [command], { encoding: 'utf8', windowsHide: true });
    if (result.error) throw new Error(`failed to probe ${command}: ${result.error.message}`, { cause: result.error });
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    throw new Error(`where.exe failed while probing ${command} (status ${result.status ?? result.signal}): ${result.stderr ?? ''}`);
}

/**
 * Build the fixture with MSVC.
 *
 * PE/COFF cannot leave imports undefined the way `--allow-shlib-undefined`
 * does on ELF, so the napi_* calls are bound through an import library
 * generated from cno.def against the host executable's own export table —
 * the node.lib trick, minus the shipped .lib.
 */
function buildFixtureMsvc(): FixtureBuildResult {
    // MSVC spells the same target differently in each place: the batch file is
    // vcvars64/vcvarsarm64, while /machine wants x64/arm64.
    const machine = process.arch === 'arm64' ? 'arm64' : 'x64';
    const vsRoot = findMsvcRoot(machine);
    if (!vsRoot) {
        if (!hasMsvcCommand('cl.exe')) {
            return { kind: 'unavailable', reason: `no Visual Studio ${machine} target toolchain or cl.exe on PATH` };
        }
        return { kind: 'failed', reason: `cl.exe is on PATH but no Visual Studio ${machine} target setup could be found` };
    }
    const vcvars = join(vsRoot, `VC/Auxiliary/Build/vcvars${machine === 'arm64' ? 'arm64' : '64'}.bat`);

    // FIXTURE_DIR is <repo>/tests/node/fixtures/napi-addon/ — four levels down.
    const inc = join(FIXTURE_DIR, '../../../../circu.js/deps/nodeapi');
    const work = mkdtempSync(join(tmpdir(), 'cno-napi-fixture-'));
    // vcvars only mutates its own cmd environment, so the whole toolchain
    // invocation has to live inside one batch file.
    const bat = join(work, 'build.bat');
    writeFileSync(bat, [
        '@echo off',
        `call "${vcvars}" >nul 2>&1 || exit /b 90`,
        `cd /d "${work}" || exit /b 92`,
        `lib /nologo "/def:${join(FIXTURE_DIR, 'cno.def')}" /out:cno.lib /machine:${machine} || exit /b 93`,
        // /IMPLIB keeps cl's .lib/.exp byproducts out of the repo; only the
        // .node itself (gitignored) is written into the fixture directory.
        ...Array.from(fixtureVersions, ([file, version]) =>
            `cl /nologo /LD /O2 /DNAPI_VERSION=${version} "/I${inc}" "${join(FIXTURE_DIR, 'addon.c')}" "/Fe:${file}" /link cno.lib "/IMPLIB:${join(work, 'fixture.lib')}" || exit /b 96`),
        'exit /b 0',
    ].join('\r\n') + '\r\n');

    try {
        const r = spawnSync('cmd.exe', ['/d', '/c', bat], { encoding: 'utf8' });
        if (r.error) {
            return { kind: 'failed', reason: `failed to run cmd.exe: ${r.error.message}` };
        }
        if (r.status === 0) return { kind: 'built' };
        const stage = { 90: 'vcvars', 92: 'chdir', 93: 'lib', 96: 'cl' }[r.status ?? -1] ?? 'spawn';
        return {
            kind: 'failed',
            reason: [`MSVC ${stage} failed (status ${r.status ?? r.signal})`, r.stdout, r.stderr]
                .filter(Boolean).join('\n'),
        };
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

/** Build the fixture with make + a POSIX C compiler. */
function probeExecutable(command: string, args: string[]): string | null {
    const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
    if (result.error?.code === 'ENOENT') return `${command} is not installed`;
    if (result.error) {
        throw new Error(`failed to probe ${command}: ${result.error.message}`, { cause: result.error });
    }
    if (result.status !== 0) {
        throw new Error(`${command} preflight failed with status ${result.status ?? result.signal}: ${result.stderr ?? ''}`);
    }
    return null;
}

function buildFixturePosix(): FixtureBuildResult {
    const missingMake = probeExecutable('make', ['--version']);
    if (missingMake) return { kind: 'unavailable', reason: missingMake };

    const compilerSetting = process.env.CC;
    if (compilerSetting === undefined) {
        const missingCompiler = probeExecutable('cc', ['--version']);
        if (missingCompiler) return { kind: 'unavailable', reason: missingCompiler };
    } else if (compilerSetting.trim() && !/\s/.test(compilerSetting.trim())) {
        const missingCompiler = probeExecutable(compilerSetting.trim(), ['--version']);
        if (missingCompiler) return { kind: 'unavailable', reason: missingCompiler };
    }
    // A compound CC value (for example `ccache gcc`) is valid make syntax.
    // Its availability is decided by the actual build, never by a guessed parse.

    for (const [file, version] of fixtureVersions) {
        const r = spawnSync('make', ['-C', FIXTURE_DIR, `OUT=${file}`, `NAPI_VERSION=${version}`], { encoding: 'utf8' });
        if (r.error || r.status !== 0) {
            return {
                kind: 'failed',
                reason: [`make build failed (status ${r.status ?? r.signal})`, r.stdout, r.stderr, r.error?.message]
                    .filter(Boolean).join('\n'),
            };
        }
    }
    return { kind: 'built' };
}

/**
 * Build fixture when absent — source of truth is addon.c (+ Makefile/cno.def).
 * Returns the path, or null when no C toolchain is available to build it.
 */
function ensureNapiFixture(): string | null {
    const sourceTime = Math.max(...['addon.c', 'cno.def', 'Makefile'].map(name =>
        statSync(join(FIXTURE_DIR, name)).mtimeMs));
    if (Array.from(fixtureVersions.keys()).every(file => hasNativeObjectFormat(file)
        && statSync(file).mtimeMs >= sourceTime)) {
        return FIXTURE_NODE;
    }

    const result = process.platform === 'win32' ? buildFixtureMsvc() : buildFixturePosix();
    if (result.kind === 'unavailable') {
        if (process.env.CI?.toLowerCase() === 'true') {
            throw new Error(`required CI toolchain unavailable for process.dlopen coverage: ${result.reason}`);
        }
        console.log(`skip: cannot build N-API fixture: ${result.reason}`);
        return null;
    }
    if (result.kind === 'failed') {
        throw new Error(`failed to build N-API fixture in ${FIXTURE_DIR}:\n${result.reason}`);
    }
    for (const file of fixtureVersions.keys()) {
        ok(hasNativeObjectFormat(file), `${file} is not a native object for ${process.platform}`);
    }
    return FIXTURE_NODE;
}

const napiFixture = ensureNapiFixture();

function requireNapiFixture(): string {
    if (napiFixture === null) throw new Error('Node-API fixture was unavailable despite a non-ignored test');
    return napiFixture;
}


function packageDir(spec: string): string | null {
    try {
        const pkg = require.resolve(`${spec}/package.json`);
        return pkg.slice(0, pkg.lastIndexOf('/'));
    } catch (error) {
        const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
        if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ENOENT') throw error;

        const lookupPaths = require.resolve.paths(spec);
        if (lookupPaths === null) throw error;
        for (const lookupPath of lookupPaths) {
            try {
                statSync(join(lookupPath, spec));
            } catch (pathError) {
                const pathCode = pathError !== null && typeof pathError === 'object'
                    ? Reflect.get(pathError, 'code') : undefined;
                if (pathCode !== 'ENOENT') throw pathError;
                continue;
            }
            throw error;
        }
        return null;
    }
}

function fileExists(path: string): boolean {
    try {
        statSync(path);
        return true;
    } catch (error) {
        const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR') return false;
        throw error;
    }
}

Deno.test('process.dlopen: rejects bad module/filename args', () => {
    throws(() => process.dlopen(null as unknown as object, 'x.node'), TypeError);
    throws(() => process.dlopen({}, ''), TypeError);
    throws(() => process.dlopen({}, 1 as unknown as string), TypeError);
});

Deno.test('process.dlopen: missing file fails closed', () => {
    const mod: { exports?: unknown } = { exports: {} };
    throws(() => process.dlopen(mod, '/tmp/grok-goal-90f99bded2f5/implementer/definitely-missing-addon.node'), (error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        ok(/Error loading shared library|ERR_DLOPEN|not found|No such file|failed|cannot load/i.test(msg), msg);
        strictEqual(/is not supported/.test(msg), false, msg);
        ok(mod.exports === undefined || typeof mod.exports === 'object');
        return true;
    });
});

Deno.test('module: failed native require removes its cache entry for a retry', () => {
    const root = mkdtempSync(join(tmpdir(), 'cno-invalid-napi-'));
    const addon = join(root, 'invalid.node');
    writeFileSync(addon, 'not a native addon');
    const req = createRequire(join(root, 'entry.cjs'));
    try {
        for (let attempt = 0; attempt < 2; attempt++) {
            throws(() => req(addon));
            strictEqual(req.cache[addon], undefined, 'failed addon loads must not remain cached');
        }
    } finally {
        delete req.cache[addon];
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test({
    name: 'process.dlopen: loads Node-API fixture into module.exports',
    ignore: napiFixture === null,
    fn: () => {
        const addon = requireNapiFixture();
        const mod: { exports?: unknown } = { exports: {} };
        process.dlopen(mod, addon);

        ok(mod.exports !== null && typeof mod.exports === 'object', 'exports object set');
        const exp = mod.exports as { tag: string; hello(): string };
        strictEqual(exp.tag, 'cno-napi-fixture');
        strictEqual(exp.hello(), 'from-napi');
    },
});

Deno.test({
    name: 'process.dlopen: Node-API 10 negotiates per-addon reference semantics',
    ignore: napiFixture === null,
    fn: () => {
        type Addon = { version: number; inspectReference(value: unknown, count: number): unknown };
        const modern = require(FIXTURE_NODE) as Addon;
        const legacy = require(LEGACY_NODE) as Addon;
        strictEqual(process.versions.napi, '10');
        strictEqual(modern.version, 10);
        strictEqual(legacy.version, 10);
        for (const value of [null, undefined, false, 42, 7n, 'hello']) {
            strictEqual(legacy.inspectReference(value, 1), 1, 'v8 requires napi_invalid_arg');
            deepStrictEqual(modern.inspectReference(value, 1), { initial: value, count: 0 });
            deepStrictEqual(modern.inspectReference(value, 0), { count: 0 });
        }
        for (const value of [Symbol('local'), Symbol.for('shared'), Symbol.iterator, {}, () => {}]) {
            const expected = { initial: value, weak: value, count: 1 };
            deepStrictEqual(modern.inspectReference(value, 1), expected);
            deepStrictEqual(legacy.inspectReference(value, 0), expected);
        }
        const original = {};
        const mod = { exports: original };
        throws(() => process.dlopen(mod, FUTURE_NODE), /Node-API version 11.*10/i);
        strictEqual(mod.exports, original);
    },
});

Deno.test({
    name: 'process.dlopen: Node-API 10 preserves string encodings, ownership and property keys',
    ignore: napiFixture === null,
    fn: () => {
        const addon = require(FIXTURE_NODE) as { stringProperties(): Record<string, string> };
        deepStrictEqual(addon.stringProperties(), {
            '\xc3\xa9': '\xe9\0\xff',
            '\xe9': '\ud83d\ude00\ud800',
            '中\0文': '42',
        });
    },
});

const wideViewRanges = process.arch.endsWith('64') ? [[2 ** 32, 0], [0, 2 ** 32]] : [];

type ViewAddon = {
    bufferView(input: unknown, offset: number, length: number): Buffer | number;
    createView(type: number, input: unknown, offset: number, length: number): ArrayBufferView | number;
    getViewInfo(input: unknown): {
        buffer: ArrayBufferLike; offset: number; length: number; bytes: number; detached: boolean;
    } | number;
};

Deno.test({
    name: 'process.dlopen: Node-API 10 Buffer views share storage and enforce bounds',
    ignore: napiFixture === null,
    fn: () => {
        const addon = require(FIXTURE_NODE) as ViewAddon;
        const bytes = new Uint8Array([10, 20, 30, 40]);
        const view = addon.bufferView(bytes.buffer, 1, 2);
        ok(Buffer.isBuffer(view));
        strictEqual(view.buffer, bytes.buffer);
        strictEqual(view.byteOffset, 1);
        strictEqual(view.byteLength, 2);
        deepStrictEqual(addon.getViewInfo(view), { buffer: bytes.buffer, offset: 1, length: 2, bytes: 2, detached: false });
        view[0] = 50;
        strictEqual(bytes[1], 50);
        bytes[2] = 60;
        strictEqual(view[1], 60);
        const empty = addon.bufferView(bytes.buffer, 4, 0);
        ok(Buffer.isBuffer(empty));
        strictEqual(empty.byteLength, 0);
        strictEqual(empty.byteOffset, 4);
        const detached = new ArrayBuffer(2);
        structuredClone(detached, { transfer: [detached] });
        const detachedView = addon.bufferView(detached, 0, 0);
        ok(Buffer.isBuffer(detachedView));
        strictEqual(detachedView.buffer, detached);
        strictEqual(detachedView.byteLength, 0);
        throws(() => addon.bufferView(detached, 0, 1), RangeError);
        strictEqual(addon.bufferView(bytes, 0, 1), 1, 'expected napi_invalid_arg');
        strictEqual(addon.bufferView(new SharedArrayBuffer(4), 0, 1), 1, 'expected napi_invalid_arg');
        for (const [offset, length] of [[3, 2], [5, 0], [1, 0xffffffff], ...wideViewRanges]) {
            throws(() => addon.bufferView(bytes.buffer, offset, length), {
                name: 'RangeError', code: 'ERR_OUT_OF_RANGE',
            });
        }
    },
});

Deno.test({
    name: 'module: require loads and caches a native Node-API addon',
    ignore: napiFixture === null,
    fn: () => {
        const addon = requireNapiFixture();
        const req = createRequire(join(FIXTURE_DIR, 'entry.cjs'));
        const cached = req.cache[addon];
        delete req.cache[addon];
        try {
            const first = req(addon) as { tag: string; hello(): string };
            strictEqual(first.tag, 'cno-napi-fixture');
            strictEqual(first.hello(), 'from-napi');

            const loadedModule = req.cache[addon] as Module;
            ok(loadedModule instanceof Module, 'require.cache should contain the native Module instance');
            strictEqual(loadedModule.filename, addon);
            strictEqual(loadedModule.loaded, true);
            strictEqual(loadedModule.exports, first);
            ok(loadedModule.parent?.children.includes(loadedModule), 'parent.children should include the loaded addon');
            strictEqual(req(addon), first, 'repeated require should return the exact cached addon exports');

            delete req.cache[addon];
            const second = req(addon);
            ok(second !== first, 'deleting require.cache should load a fresh native exports object');
            strictEqual(req.cache[addon]!.exports, second);
        } finally {
            delete req.cache[addon];
            if (cached !== undefined) req.cache[addon] = cached;
        }
    },
});

Deno.test({
    name: 'process.dlopen: failed wrap/finalizer keeps native ownership with addon',
    ignore: napiFixture === null,
    fn: () => {
        const addon = requireNapiFixture();
        const mod: { exports?: unknown } = { exports: {} };
        process.dlopen(mod, addon);
        const fn = (mod.exports as {
            tryFailedAttachment(mode: number, target: object): number;
        }).tryFailedAttachment;

        for (const mode of [0, 1]) {
            const encoded = fn(mode, Object.preventExtensions({}));
            const status = Math.trunc(encoded / 100);
            const synchronousFinalizers = encoded % 100;
            ok(status !== 0, `mode ${mode}: attaching to a non-extensible object must fail`);
            strictEqual(synchronousFinalizers, 0,
                `mode ${mode}: a failed attachment must not run the addon finalizer`);
        }
    },
});

Deno.test({
    name: 'process.dlopen: Node-API views use native constructors and enforce alignment and bounds',
    ignore: napiFixture === null,
    fn: () => {
        const { createView, getViewInfo } = require(FIXTURE_NODE) as ViewAddon;
        const typedArrays = [
            Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
            Float32Array, Float64Array, BigInt64Array, BigUint64Array, Float16Array,
        ];
        const dataViewType = -1;
        const uint16Type = typedArrays.indexOf(Uint16Array);
        const shared = new SharedArrayBuffer(16);
        for (const [type, constructor] of typedArrays.entries()) {
            const typed = createView(type, shared, 8, 1);
            ok(typed instanceof constructor, constructor.name);
            strictEqual(typed.buffer, shared);
            deepStrictEqual(getViewInfo(typed), {
                buffer: shared, offset: 8, length: 1, bytes: constructor.BYTES_PER_ELEMENT, detached: false,
            });
        }
        const sharedView = createView(dataViewType, shared, 3, 5);
        ok(sharedView instanceof DataView);
        strictEqual(sharedView.buffer, shared);
        deepStrictEqual(getViewInfo(sharedView), { buffer: shared, offset: 3, length: 5, bytes: 5, detached: false });
        const buffer = new ArrayBuffer(8);
        const words = createView(uint16Type, buffer, 2, 3);
        ok(words instanceof Uint16Array);
        strictEqual(words.buffer, buffer);
        strictEqual(words.byteOffset, 2);
        strictEqual(words.length, 3);
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'DataView')!;
        let view;
        try {
            Object.defineProperty(globalThis, 'DataView', {
                configurable: true,
                get() { throw new Error('read global DataView'); },
            });
            view = createView(dataViewType, buffer, 1, 7);
        } finally {
            Object.defineProperty(globalThis, 'DataView', descriptor);
        }
        ok(view instanceof DataView);
        strictEqual(view.buffer, buffer);
        strictEqual(view.byteOffset, 1);
        strictEqual(view.byteLength, 7);
        view.setUint16(1, 0x4242);
        strictEqual(words[0], 0x4242);
        throws(() => createView(uint16Type, buffer, 1, 8), {
            name: 'RangeError', code: 'ERR_NAPI_INVALID_TYPEDARRAY_ALIGNMENT',
        });
        const detached = new ArrayBuffer(1);
        detached.transfer();
        for (const type of [dataViewType, uint16Type]) {
            strictEqual(createView(type, words, 0, 1), 1, 'expected napi_invalid_arg');
            const empty = createView(type, buffer, 8, 0);
            ok(typeof empty !== 'number');
            strictEqual(empty.byteOffset, 8);
            strictEqual(empty.byteLength, 0);
            deepStrictEqual(getViewInfo(createView(type, detached, 0, 0)), {
                buffer: detached, offset: 0, length: 0, bytes: 0, detached: true,
            });
            for (const [offset, length] of [[6, type === uint16Type ? 2 : 3], [10, 0], ...wideViewRanges]) {
                throws(() => createView(type, buffer, offset, length), {
                    name: 'RangeError',
                    code: type === uint16Type ? 'ERR_NAPI_INVALID_TYPEDARRAY_LENGTH' : 'ERR_NAPI_INVALID_DATAVIEW_ARGS',
                });
            }
        }
    },
});

Deno.test({
    name: 'process.dlopen: Node-API view metadata follows native storage across resize and detachment',
    ignore: napiFixture === null,
    fn: () => {
        const { getViewInfo } = require(FIXTURE_NODE) as ViewAddon;
        const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
        const words = new Uint16Array(buffer, 2, 3);
        const view = new DataView(buffer, 1);
        for (const input of [words, view]) {
            for (const name of ['buffer', 'byteOffset', 'byteLength', 'length']) {
                Object.defineProperty(input, name, {
                    get() { throw new Error(`read shadowed ${name}`); },
                });
            }
        }
        for (const input of [buffer, Object.create(Buffer.prototype), new Proxy(words, {})]) {
            strictEqual(getViewInfo(input), 1, 'expected napi_invalid_arg');
        }
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Buffer')!;
        let info;
        try {
            Object.defineProperty(globalThis, 'Buffer', {
                configurable: true,
                get() { throw new Error('read global Buffer'); },
            });
            info = getViewInfo(words);
        } finally {
            Object.defineProperty(globalThis, 'Buffer', descriptor);
        }
        ok(typeof info !== 'number');
        strictEqual(info.buffer, buffer);
        deepStrictEqual(info, { buffer, offset: 2, length: 3, bytes: 6, detached: false });
        deepStrictEqual(getViewInfo(view), { buffer, offset: 1, length: 7, bytes: 7, detached: false });
        buffer.resize(4);
        deepStrictEqual(getViewInfo(words), { buffer, offset: 0, length: 0, bytes: 0, detached: false });
        deepStrictEqual(getViewInfo(view), { buffer, offset: 1, length: 3, bytes: 3, detached: false });
        buffer.resize(9);
        deepStrictEqual(getViewInfo(words), { buffer, offset: 2, length: 3, bytes: 6, detached: false });
        deepStrictEqual(getViewInfo(view), { buffer, offset: 1, length: 8, bytes: 8, detached: false });
        buffer.transfer();
        for (const input of [words, view]) {
            deepStrictEqual(getViewInfo(input), { buffer, offset: 0, length: 0, bytes: 0, detached: true });
        }
    },
});

const betterSqlite3Root = packageDir('better-sqlite3');
const betterSqlite3Addon = betterSqlite3Root === null
    ? null
    : join(betterSqlite3Root, 'build/Release/better_sqlite3.node');
const betterSqlite3SkipReason = betterSqlite3Addon === null
    ? 'package not installed'
    : fileExists(betterSqlite3Addon) ? undefined : 'native addon not built';

Deno.test({
    name: `process.dlopen: legacy better-sqlite3 fails closed like require${betterSqlite3SkipReason ? ` (skip: ${betterSqlite3SkipReason})` : ''}`,
    timeout: 15000,
    ignore: betterSqlite3SkipReason !== undefined,
}, () => {
    if (betterSqlite3Addon === null) throw new Error('ignored better-sqlite3 test has no package path');
    const addon = betterSqlite3Addon;
    const mod: { exports?: unknown } = { exports: {} };
    try {
        process.dlopen(mod, addon);
        ok(false, 'legacy addon must not load');
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        ok(
            /legacy Node\/V8|only Node-API|ERR_DLOPEN|Error loading shared library/i.test(msg),
            msg,
        );
    }
});

Deno.test({
    name: 'process.dlopen: Node-API v10 reports TSFN exceptions without leaking them into later callbacks',
    ignore: napiFixture === null,
    timeout: 15000,
}, () => {
    for (const path of [FIXTURE_NODE, LEGACY_NODE]) {
        const child = spawnSync(process.execPath, ['eval', `
            const addon = { exports: {} };
            process.dlopen(addon, ${JSON.stringify(path)});
            const events = [];
            process.on('uncaughtException', (error, origin) => {
                if (origin === 'uncaughtException') events.push(error.message);
            });
            process.on('warning', warning => {
                if (warning.name === 'DeprecationWarning' && warning.message.includes('Uncaught Node-API callback')) {
                    events.push(warning.code);
                }
            });
            process.on('exit', () => console.log(events.sort().join(','), addon.exports.hello()));
            addon.exports.queueCallbackErrors(() => {
                events.push('invoked');
                throw new Error('default');
            }, new Error('fatal'));
        `], { encoding: 'utf8', timeout: 5000 });
        strictEqual(child.status, 0, child.stderr);
        strictEqual(child.stdout.trim(), path === FIXTURE_NODE
            ? 'complete,custom,default,fatal,finalize,invoked from-napi'
            : 'DEP0168,DEP0168,DEP0168,complete,fatal,invoked from-napi');
    }
});
