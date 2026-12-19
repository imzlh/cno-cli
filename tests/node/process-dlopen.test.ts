/**
 * process.dlopen — same Node-API loader as CJS require('*.node').
 * Success path: repo-local N-API fixture (built from addon.c if needed).
 */
import { strictEqual, ok, throws } from 'node:assert';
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
const FIXTURE_NODE = join(
    FIXTURE_DIR,
    `cno_napi_fixture-${process.platform}-${process.arch}.node`,
);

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
        'if not exist "%SystemRoot%\System32\where.exe" exit /b 91',
        '"%SystemRoot%\System32\where.exe" cl.exe >nul 2>&1',
        'if errorlevel 2 exit /b 91',
        'if errorlevel 1 exit /b 94',
        '"%SystemRoot%\System32\where.exe" lib.exe >nul 2>&1',
        'if errorlevel 2 exit /b 91',
        'if errorlevel 1 exit /b 95',
        `cd /d "${work}" || exit /b 92`,
        `lib /nologo "/def:${join(FIXTURE_DIR, 'cno.def')}" /out:cno.lib /machine:${machine} || exit /b 93`,
        // /IMPLIB keeps cl's .lib/.exp byproducts out of the repo; only the
        // .node itself (gitignored) is written into the fixture directory.
        `cl /nologo /LD /O2 "/I${inc}" "${join(FIXTURE_DIR, 'addon.c')}" "/Fe:${FIXTURE_NODE}" /link cno.lib "/IMPLIB:${join(work, 'fixture.lib')}" || exit /b 96`,
        'exit /b 0',
    ].join('\r\n') + '\r\n');

    try {
        const r = spawnSync('cmd.exe', ['/d', '/c', bat], { encoding: 'utf8' });
        if (r.error) {
            return { kind: 'failed', reason: `failed to run cmd.exe: ${r.error.message}` };
        }
        if (r.status === 0) return { kind: 'built' };
        if (r.status === 94 || r.status === 95) {
            return { kind: 'unavailable', reason: `MSVC ${r.status === 94 ? 'cl.exe' : 'lib.exe'} is not installed for ${machine}` };
        }
        const stage = { 90: 'vcvars', 91: 'where.exe preflight', 92: 'chdir', 93: 'lib', 96: 'cl' }[r.status ?? -1] ?? 'spawn';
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

    const r = spawnSync('make', ['-C', FIXTURE_DIR, `OUT=${FIXTURE_NODE}`], { encoding: 'utf8' });
    if (r.error || r.status !== 0) {
        return {
            kind: 'failed',
            reason: [`make build failed (status ${r.status ?? r.signal})`, r.stdout, r.stderr, r.error?.message]
                .filter(Boolean).join('\n'),
        };
    }
    return { kind: 'built' };
}

/**
 * Build fixture when absent — source of truth is addon.c (+ Makefile/cno.def).
 * Returns the path, or null when no C toolchain is available to build it.
 */
function ensureNapiFixture(): string | null {
    if (existsSync(FIXTURE_NODE) && hasNativeObjectFormat(FIXTURE_NODE)
        && statSync(FIXTURE_NODE).mtimeMs >= statSync(join(FIXTURE_DIR, 'addon.c')).mtimeMs
        && statSync(FIXTURE_NODE).mtimeMs >= statSync(join(FIXTURE_DIR, 'cno.def')).mtimeMs) {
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
    ok(existsSync(FIXTURE_NODE), `build succeeded but ${FIXTURE_NODE} missing`);
    ok(
        hasNativeObjectFormat(FIXTURE_NODE),
        `${FIXTURE_NODE} is not a native object for ${process.platform}`,
    );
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
    name: 'process.dlopen: napi_get_dataview_info ignores shadowed accessors',
    ignore: napiFixture === null,
    fn: () => {
        const addon = requireNapiFixture();
        const mod: { exports?: unknown } = { exports: {} };
        process.dlopen(mod, addon);
        const fn = (mod.exports as {
            getDataViewInfo(view: DataView): { offset: number; length: number; buffer: ArrayBuffer };
        }).getDataViewInfo;

        const bytes = new Uint8Array([10, 20, 30, 40]);
        const view = new DataView(bytes.buffer, 1, 2);
        for (const name of ['buffer', 'byteOffset', 'byteLength']) {
            Object.defineProperty(view, name, {
                configurable: true,
                get() { throw new Error(`napi_get_dataview_info read ${name}`); },
            });
        }
        const result = fn(view);
        strictEqual(result.offset, 1);
        strictEqual(result.length, 2);
        strictEqual(result.buffer, bytes.buffer);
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
