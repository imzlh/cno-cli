import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import { createConfig } from '../../cts/src/config.ts';
import { DepScanner } from '../../src/loader/dependencies.ts';
import {
    analyzeRuntimeExports, DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING,
    extractImportRequests, requestSpecifiers,
} from '../../cts/src/scan.ts';
import { ImportScanner } from '../../cts/src/import-scanner.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { tryLoadOxc } from '../../cts/src/oxc.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { CacheWorkflow } from '../../src/loader/cache-workflow.ts';
import { writePack } from '../../src/loader/pack-writer.ts';
import { loadPack } from '../../cts/src/pack/reader.ts';
import { cacheFilename } from '../../cts/src/utils/misc.ts';

const engine = import.meta.use('engine');

Deno.test('ImportScanner primitive: oxc-first scan matches fallback request specifiers', () => {
    const oxc = tryLoadOxc();
    ok(oxc, 'oxc extension required for this gate');
    const root = makePosixTempDir('import-scanner');
    try {
        mkdirSync(root, { recursive: true });
        const file = join(root, 'mod.ts');
        const source = [
            `import type { X } from './types';`,
            `import { a } from './a.js';`,
            `export { b } from './b.js';`,
            `const r = require('./c.js');`,
        ].join('\n');
        writeFileSync(file, source);
        const scanner = new ImportScanner(oxc);
        const t0 = Date.now();
        const deps = scanner.scanFile(file).sort();
        ok(Date.now() - t0 < 500, `scanFile slow: ${Date.now() - t0}ms`);
        // type-only import may be omitted by oxc; value edges must remain.
        ok(deps.includes('./a.js'));
        ok(deps.includes('./b.js'));
        // require may or may not appear depending on oxc scan; sucrase path keeps it.
        const sucrase = requestSpecifiers(extractImportRequests(source, true)).sort();
        for (const d of deps) ok(sucrase.includes(d) || d.endsWith('.js'), `unexpected dep ${d}`);
        deepStrictEqual(
            deps.filter(d => d === './a.js' || d === './b.js'),
            ['./a.js', './b.js'],
        );
    } finally {
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('import scan cooks string specifiers and only scans global require calls', () => {
    const escaped = String.raw`
        import '\u002e/static.js';
        export * from "\x2e/export.js";
        import('\u{2e}/dynamic.js');
        require('.\x2fcommon.cjs');
    `;
    deepStrictEqual(requestSpecifiers(extractImportRequests(escaped)).sort(), [
        './common.cjs',
        './dynamic.js',
        './export.js',
        './static.js',
    ]);

    const shadowed = `
        object.require('./property.js');
        object?.require('./optional-property.js');
        function withParam(require) { require('./parameter.js'); }
        function withVar() {
            require('./function-var.js');
            var require = () => {};
        }
        {
            const require = () => {};
            require('./block.js');
        }
        require('./global.js');
    `;
    deepStrictEqual(requestSpecifiers(extractImportRequests(shadowed)), ['./global.js']);

    deepStrictEqual(requestSpecifiers(extractImportRequests(`
        require('./top-level.js');
        const require = () => {};
    `)), []);
    deepStrictEqual(requestSpecifiers(extractImportRequests(`
        import require from './loader.js';
        require('./local.js');
    `)), ['./loader.js']);
});

Deno.test('runtime export capability follows lexical module and exports references', () => {
    strictEqual(analyzeRuntimeExports('exports.answer = 42;').openExports, true);
    strictEqual(analyzeRuntimeExports('module.exports = { answer: 42 };').openExports, true);
    strictEqual(analyzeRuntimeExports('function add(exports) { return exports.answer; }').openExports, false);
    strictEqual(analyzeRuntimeExports('function read() { const module = {}; return module.id; }').openExports, false);
    strictEqual(analyzeRuntimeExports('function read() { const module = {}; { return module.id; } }').openExports, false);
    strictEqual(analyzeRuntimeExports('function read() { { var module = {}; } return module.id; }').openExports, false);
    strictEqual(analyzeRuntimeExports('function read() { const module = {}; } module.id;').openExports, true);
    strictEqual(analyzeRuntimeExports('const exports = {}; export const answer = exports.answer;').openExports, false);
    strictEqual(analyzeRuntimeExports('const value = eval("exports.answer = 42");').openExports, true);
    strictEqual(analyzeRuntimeExports('(eval)("exports.answer = 42");').openExports, true);
    strictEqual(analyzeRuntimeExports('((eval))("exports.answer = 42");').openExports, true);
    strictEqual(analyzeRuntimeExports('new (eval)("exports.answer = 42");').openExports, false);
    strictEqual(analyzeRuntimeExports('new ((eval))("exports.answer = 42");').openExports, false);
    strictEqual(analyzeRuntimeExports('(0, eval)("exports.answer = 42");').openExports, false);
    strictEqual(analyzeRuntimeExports('eval?.("exports.answer = 42");').openExports, false);
    strictEqual(analyzeRuntimeExports('function read(eval) { eval("exports.x = 1"); } const indirect = eval;').openExports, false);
    strictEqual(analyzeRuntimeExports('const value = object.exports; export { value };').openExports, false);
});

Deno.test('runtime export capability decodes escaped host and binding identifiers', () => {
    strictEqual(analyzeRuntimeExports('\\u0065xports.answer = 42;').openExports, true);
    strictEqual(analyzeRuntimeExports('const \\u0065xports = {}; \\u0065xports.answer = 42;').openExports, false);
    strictEqual(analyzeRuntimeExports('const \\u006dodule = {}; module.exports = 42;').openExports, false);
    strictEqual(analyzeRuntimeExports('\\u0065val(\'exports.answer = 42\');').openExports, true);
    strictEqual(analyzeRuntimeExports('const \\u0065val = () => {}; \\u0065val(\'exports.answer = 42\');').openExports, false);
    strictEqual(analyzeRuntimeExports('exp\\u006frts.answer = 42;').openExports, true);
    strictEqual(analyzeRuntimeExports('mod\\u0075le.exports = 42;').openExports, true);
    strictEqual(analyzeRuntimeExports('const exp\\u006frts = {}; exp\\u006frts.answer = 42;').openExports, false);
    strictEqual(analyzeRuntimeExports('const mod\\u0075le = {}; mod\\u0075le.exports = 42;').openExports, false);
});

Deno.test('runtime export capability respects declaration scopes for repeated names', () => {
    strictEqual(analyzeRuntimeExports('function read() { { let module = {}; module.exports = 1; } }').openExports, false);
    strictEqual(analyzeRuntimeExports('function read() { { let module = {}; } module.exports = 1; }').openExports, true);
    strictEqual(analyzeRuntimeExports('function read() { var exports = {}; } exports.answer = 42;').openExports, true);
});

Deno.test('runtime export analysis chooses a binding clear of original and emitted names', () => {
    const analysis = analyzeRuntimeExports(
        'exports.answer = 42;',
        'const __ctsModuleExportsComplete0: number = 0; exports.answer = 42;',
    );
    strictEqual(analysis.openExports, true);
    strictEqual(analysis.completionBinding, '__ctsModuleExportsComplete1');
    strictEqual(analyzeRuntimeExports('export const value = 42;').openExports, false);
    const escapedCollision = '__\\u0063tsModuleExportsComplete0 = 0; exports.answer = 42;';
    strictEqual(analyzeRuntimeExports('exports.answer = 42;', escapedCollision).completionBinding,
        '__ctsModuleExportsComplete1');
});

Deno.test('ImportScanner retains OXC runtime export facts when the completion name is safe', () => {
    const oxc = tryLoadOxc();
    ok(oxc, 'oxc extension required for runtime-export analysis');
    const scanner = new ImportScanner(oxc);
    const cases = [
        ['exports.answer = 42;', { openExports: true, completionBinding: DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING }],
        ['export const answer = 42;', { openExports: false }],
        ['function read(module) { return module.exports; }', { openExports: false }],
        ['function read(eval) { eval("code"); } const indirect = eval;', { openExports: false }],
        ['((eval))("exports.answer = 42");', { openExports: true, completionBinding: DEFAULT_RUNTIME_EXPORT_COMPLETION_BINDING }],
        ['const __ctsModuleExportsComplete0 = 1; exports.answer = 42;', undefined],
        ['@sealed class Subject {}', undefined],
    ] as const;
    for (const [source, expected] of cases) {
        const bytes = engine.encodeString(source);
        deepStrictEqual(scanner.analyzeRequests(source, 'subject.js', 'js', true).runtimeExports, expected, source);
        deepStrictEqual(scanner.analyzeRequestsBytes(bytes, 'subject.js', 'js', true).runtimeExports, expected, source);
    }
});

Deno.test('runtime export capability indexes scopes in large generated JavaScript', () => {
    const source = Array.from({ length: 1600 }, (_, index) =>
        `function read${index}() { const module = {}; return module.id; }`).join('\n');
    strictEqual(analyzeRuntimeExports(source).openExports, false);
});

Deno.test('ImportScanner strict mode preserves parse failures', () => {
    const root = makePosixTempDir('import-scanner-strict');
    try {
        const file = join(root, 'broken.ts');
        const wasmFile = join(root, 'broken.wasm');
        writeFileSync(file, 'import {');
        writeFileSync(wasmFile, Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01));
        const scanner = new ImportScanner(null);
        deepStrictEqual(scanner.scanFile(file), []);
        throws(() => scanner.scanFile(file, undefined, true));
        deepStrictEqual(scanner.scanFile(wasmFile), []);
        throws(() => scanner.scanFile(wasmFile, undefined, true));
        const oxc = tryLoadOxc();
        ok(oxc, 'oxc extension required for strict scan gate');
        throws(() => new ImportScanner(oxc).scanFile(file, undefined, true));
    } finally {
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('DepScanner: full graph errors and prior results retain ownership across repeated scans', async () => {
    const root = makePosixTempDir('dep-full-graph-parse');
    const main = join(root, 'main.ts');
    const cfg = createConfig({ cacheDir: join(root, 'cache'), enableOxc: false, silent: true });
    let resolver: ModuleResolver | null = null;
    try {
        writeFileSync(main, 'import {');
        resolver = new ModuleResolver(cfg, root, true);
        const scanner = new DepScanner(
            resolver, cfg, null, null, { fullGraph: true },
        );
        const result = await scanner.scanFromSpecifiers([main], root);
        strictEqual(result.errors.length, 1);
        ok((result.errors[0]?.error.length ?? 0) > 0);
        const snapshot = JSON.stringify(result);
        const next = join(root, 'next.ts');
        writeFileSync(next, 'export const value = 42;');
        strictEqual((await scanner.scanFromSpecifiers([next], root)).visited, 1);
        strictEqual((await scanner.scanFromSpecifiers([], root)).visited, 0);
        strictEqual(JSON.stringify(result), snapshot);
    } finally {
        resolver?.lockStore.close();
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('CacheWorkflow: automatic JSX freezes and packs local and remote runtime edges', async () => {
    const root = makePosixTempDir('dep-jsx-runtime-edge');
    try {
        for (const remote of [false, true]) {
            const directory = join(root, remote ? 'remote' : 'local');
            const cacheDir = join(directory, 'cache');
            const main = remote ? 'https://jsx.example.test/project/main.tsx' : join(directory, 'main.tsx');
            const sourcePath = remote ? join(cacheDir, 'http', 'https', 'jsx.example.test',
                cacheFilename(main).slice(0, 2), cacheFilename(main)) : main;
            const runtime = join(directory, remote ? 'widget/jsx-runtime.ts' : 'jsx-runtime.ts');
            mkdirSync(join(sourcePath, '..'), { recursive: true });
            mkdirSync(join(runtime, '..'), { recursive: true });
            writeFileSync(runtime, 'export const jsx = (tag, props) => [tag, props];\n');
            if (remote) {
                const dependency = 'https://jsx.example.test/project/suffix.js';
                const dependencyPath = join(cacheDir, 'http', 'https', 'jsx.example.test',
                    cacheFilename(dependency).slice(0, 2), cacheFilename(dependency));
                mkdirSync(join(dependencyPath, '..'), { recursive: true });
                writeFileSync(dependencyPath, 'export const suffix = BUILD_SUFFIX;\n');
            }
            const source = remote
                ? 'import { suffix } from "./suffix.js"; export const view = <div id={"remote-" + suffix} />;\n'
                : [
                    'import { jsx as first } from "widget/jsx-runtime";',
                    'import { jsx as second } from "widget/jsx-runtime";',
                    'export const view = <div id="jsx" />;',
                    'export const original = [first("span", { id: "first" }), second("span", { id: "second" })];',
                ].join('\n');
            writeFileSync(sourcePath, source);
            const expected = ['div', { id: remote ? 'remote-jsx' : 'jsx' }];
            const expectedOriginal = remote ? undefined : [['span', { id: 'first' }], ['span', { id: 'second' }]];
            const config = {
                cacheDir, cachedOnly: true, enableHttp: remote, enableJsr: false,
                enableNode: false, enableOxc: false, silent: true,
                jsx: 'react-jsx', jsxImportSource: 'widget',
                importMap: { 'widget/jsx-runtime': runtime },
                ...(remote ? { defines: { BUILD_SUFFIX: '"jsx"' } } : {}),
            } as const;
            const application = createLoaderApplication({
                ...config, persistLock: true, lockDir: directory,
            }, directory, { execution: false });
            try {
                const result = await new CacheWorkflow(application).scan([main], directory);
                strictEqual(result.errors.length, 0, result.errors.map(item => item.error).join('\n'));
                const mainModule = result.modules.find(module => module.localPath === sourcePath);
                ok(mainModule, 'entry source was not scanned');
                const requests = result.scannedRequests.find(item => item.parentSpecPath === mainModule.specPath);
                const runtimeRequests = requests?.requests.filter(request => request.specifier === 'widget/jsx-runtime');
                strictEqual(runtimeRequests?.length, remote ? 1 : 2);
                if (!remote) {
                    deepStrictEqual(runtimeRequests?.map(request => source.slice(request.specifierStart, request.specifierEnd)),
                        ['"widget/jsx-runtime"', '"widget/jsx-runtime"']);
                }
                deepStrictEqual(result.resolutions.filter(edge => edge.parentSpecPath === mainModule.specPath &&
                    edge.specifier === 'widget/jsx-runtime').map(edge => edge.occurrence), remote ? [1] : [0, 1]);
                ok(result.modules.some(module => module.localPath === runtime), 'generated JSX runtime was not scanned');
            } finally {
                application.cleanup();
            }
            const frozen = createLoaderApplication({
                ...config, frozen: true, lockDir: directory,
            }, directory, { execution: false });
            try {
                const namespace = await frozen.runtime.evaluateEntry(main, join(directory, '<entry>'));
                deepStrictEqual(namespace.view, expected);
                deepStrictEqual(namespace.original, expectedOriginal);
            } finally {
                frozen.cleanup();
            }
            const packPath = join(directory, 'jsx.jspack');
            const packer = createLoaderApplication({ ...config, disableLock: true }, directory, { execution: false });
            let manifest;
            try {
                manifest = await writePack(packer, main, directory, packPath);
            } finally {
                packer.cleanup();
            }
            const runtimeId = remote ? 'pack:/widget/jsx-runtime.ts' : 'pack:/jsx-runtime.ts';
            ok(manifest.modules[runtimeId], 'pack omitted generated JSX runtime module');
            ok(manifest.edges[manifest.entry]?.some(edge =>
                edge.specifier === 'widget/jsx-runtime' && edge.target === runtimeId),
            'pack omitted generated JSX runtime edge');
            ok(manifest.modules[manifest.entry]?.lang === 'js', 'pack did not lower its JSX entry');
            const packed = createLoaderApplication({
                cacheDir, disableLock: true, enableHttp: false, enableJsr: false, enableNode: false,
                enableOxc: false, silent: true,
            }, directory, { execution: false });
            try {
                loadPack(packPath, packed.resolver);
                const namespace = await packed.runtime.evaluateEntry(manifest.entry, join(directory, '<entry>'));
                deepStrictEqual(namespace.view, expected);
                deepStrictEqual(namespace.original, expectedOriginal);
            } finally {
                packed.cleanup();
            }
        }
    } finally {
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('DepScanner: warm cache reuses imports while pack-style scans bypass them', async () => {
    const root = makePosixTempDir('dep-import-cache');
    const main = `${root}/main.ts`;
    const dep = `${root}/dep.ts`;
    const other = `${root}/other.ts`;
    const config = () => createConfig({
        cacheDir: join(root, 'cache'),
        persistLock: true,
        ignoreScripts: true,
        enableOxc: false,
        silent: true,
    });
    try {
        mkdirSync(root, { recursive: true });
        writeFileSync(main, `import './dep.ts';\n`);
        writeFileSync(dep, `export const dep = 1;\n`);
        writeFileSync(other, `export const other = 1;\n`);

        const firstResolver = new ModuleResolver(config(), root, false);
        const first = await new DepScanner(firstResolver, config()).scanFromSpecifiers([main], root);
        strictEqual(first.visited, 2);
        for (const item of first.scannedRequests) {
            firstResolver.lockStore.setImportRequests(item.parentSpecPath, item.requests);
        }
        firstResolver.flushLock();
        firstResolver.lockStore.close();

        writeFileSync(main, `import './other.ts';\n`);
        const packResolver = new ModuleResolver(config(), root, true);
        const packLike = await new DepScanner(
            packResolver,
            config(),
            null,
            null,
            { fullGraph: true },
        ).scanFromSpecifiers([main], root);
        ok(packLike.modules.some(module => module.localPath === other),
            `pack-style fullGraph scan must include the current './other.ts'; got [${packLike.modules.map(m => m.localPath).join(', ')}]`);
        ok(!packLike.modules.some(module => module.localPath === dep),
            `pack-style scan must bypass the cached import edge to dep.ts; got [${packLike.modules.map(m => m.localPath).join(', ')}]`);
        packResolver.lockStore.close();

        Deno.removeSync(main);
        Deno.removeSync(dep);
        const warmConfig = createConfig({ ...config(), persistLock: false });
        const warmResolver = new ModuleResolver(warmConfig, root, true);
        const warm = await new DepScanner(warmResolver, warmConfig).scanFromSpecifiers([main], root);
        strictEqual(warm.errors.length, 0);
        ok(warm.modules.some(module => module.localPath === dep),
            `warm scan must reuse the cached import edge and re-report dep.ts after both files were deleted from disk; got [${warm.modules.map(m => m.localPath).join(', ')}]`);
        warmResolver.lockStore.close();
    } finally {
        // Exception-safe teardown: if any assertion above throws, the still-open
        // SQLite handle would make removeSync fail and mask the real error.
        // SQLite's Win32 VFS omits FILE_SHARE_DELETE, so closing is mandatory.
        try { LockStore.closeAll(); } catch {}
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test('DepScanner: warm import caches retain invalid runtime builtin edges', async () => {
    const root = makePosixTempDir('dep-runtime-builtin-cache');
    const main = `${root}/main.ts`;
    const invalid = 'bun:not-a-real-module';
    const config = () => createConfig({
        cacheDir: join(root, 'cache'),
        persistLock: true,
        enableOxc: false,
        silent: true,
    });
    try {
        writeFileSync(main, `import ${JSON.stringify(invalid)};\n`);

        const firstResolver = new ModuleResolver(config(), root, false);
        const first = await new DepScanner(firstResolver, config()).scanFromSpecifiers([main], root);
        strictEqual(first.errors.length, 1);
        const [scanned] = first.scannedRequests;
        ok(scanned);
        deepStrictEqual(scanned.requests.map(request => request.specifier), [invalid]);
        firstResolver.lockStore.setImportRequests(scanned.parentSpecPath, scanned.requests);
        firstResolver.flushLock();
        firstResolver.lockStore.close();

        const warmConfig = createConfig({ ...config(), persistLock: false });
        const warmResolver = new ModuleResolver(warmConfig, root, true);
        const warm = await new DepScanner(warmResolver, warmConfig).scanFromSpecifiers([main], root);
        strictEqual(warm.errors.length, 1,
            'a warm import cache must retry an invalid runtime builtin');
        strictEqual(warm.errors[0]?.spec, invalid);
        warmResolver.lockStore.close();
    } finally {
        try { LockStore.closeAll(); } catch {}
        Deno.removeSync(root, { recursive: true });
    }
});
