// @cno-host: false
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const binary = resolve(repository, process.env.CNO_TEST_BINARY
    ?? `build/stage/cno${process.platform === 'win32' ? '.exe' : ''}`);

test('cache preparation reuses source analysis and rejects changed source hints', {
    skip: !existsSync(binary) && !process.env.CNO_TEST_BINARY ? 'Build cno or set CNO_TEST_BINARY first' : false,
    timeout: 90_000,
}, async testContext => {
    const directory = mkdtempSync(join(tmpdir(), 'cno-cache-analysis-'));
    testContext.after(() => rmSync(directory, { recursive: true, force: true }));
    const fixture = join(directory, 'fixture');
    const runtimeCache = join(directory, 'runtime-cache');
    const cliCache = join(directory, 'cli-cache');
    const driver = join(directory, 'driver.mjs');
    mkdirSync(fixture);
    const entry = join(fixture, 'entry.js');
    const source = `/* @__PURE__ */ const emoji = '😀';
import { value } from './dependency.js';
import { value as duplicate } from './dependency.js';
if (false) { require('./dependency.js'); require('./dependency.js'); }
export const result = value + duplicate;`;
    writeFileSync(entry, source);
    writeFileSync(join(fixture, 'dependency.js'), '/* @__PURE__ */ export const value = 21;');

    await build({
        absWorkingDir: repository, bundle: true, format: 'esm', platform: 'node',
        target: 'es2024', outfile: driver,
        banner: { js: 'let __cacheParseCount = 0;' },
        define: { __CNO_EMBEDDED__: 'true', __CTS_COMPILER_REVISION__: JSON.stringify('cache-analysis-reuse-test') },
        plugins: [{
            name: 'count-parser-calls',
            setup(plugin) {
                plugin.onLoad({ filter: /[/\\]sucrase[/\\]src[/\\]parser[/\\]index\.ts$/ }, ({ path }) => {
                    const contents = readFileSync(path, 'utf8');
                    const initialization = '  initParser(input, isJSXEnabled, isTypeScriptEnabled, isFlowEnabled);';
                    assert.ok(contents.includes(initialization));
                    return { loader: 'ts', contents: contents.replace(initialization, `  __cacheParseCount++;\n${initialization}`) };
                });
            },
        }],
        stdin: {
            resolveDir: repository,
            contents: `
                import { createLoaderApplication } from './src/loader/application.ts';
                import { CacheWorkflow } from './src/loader/cache-workflow.ts';
                import { ArtifactCache } from './cts/src/source/artifact.ts';
                import { EngineModuleDriver } from './cts/src/graph/native-driver.ts';
                import { ImportScanner } from './cts/src/import-scanner.ts';
                import { PayloadKind } from './cts/src/model/module.ts';
                import { SourceCacheMode } from './cts/src/load/providers.ts';
                import { Transformer } from './cts/src/source/transform.ts';
                import { V4Runtime } from './cts/src/runtime/v4.ts';
                const engine = import.meta.use('engine');
                const crypto = import.meta.use('crypto');
                let hits = 0;
                let misses = 0;
                let restores = 0;
                const loadArtifact = ArtifactCache.prototype.load;
                ArtifactCache.prototype.load = function(key) {
                    const artifact = loadArtifact.call(this, key);
                    if (artifact) hits++; else misses++;
                    return artifact;
                };
                const beginTransaction = EngineModuleDriver.prototype.beginTransaction;
                EngineModuleDriver.prototype.beginTransaction = function() {
                    const transaction = beginTransaction.call(this);
                    const restore = transaction.restore;
                    transaction.restore = function(...args) {
                        restores++;
                        return restore.apply(this, args);
                    };
                    return transaction;
                };
                const metrics = () => ({ parses: __cacheParseCount, hits, misses, restores });
                const reset = () => { __cacheParseCount = hits = misses = restores = 0; };
                const config = {
                    cacheDir: ${JSON.stringify(runtimeCache)}, lockDir: ${JSON.stringify(fixture)},
                    enableHttp: false, enableJsr: false, enableNode: false, enableOxc: false,
                    persistLock: true, ignoreScripts: true, silent: true,
                };
                async function scan() {
                    const application = createLoaderApplication(config, ${JSON.stringify(fixture)}, { execution: false });
                    try {
                        reset();
                        const result = await new CacheWorkflow(application).scan([${JSON.stringify(entry)}], ${JSON.stringify(fixture)});
                        return {
                            ...metrics(), modules: result.visited,
                            requests: result.scannedRequests.find(group => group.requests.length)?.requests,
                        };
                    } finally { application.cleanup(); }
                }
                const cold = await scan();
                const cached = await scan();
                const application = createLoaderApplication(config, ${JSON.stringify(fixture)}, { execution: false });
                let warm;
                try {
                    reset();
                    const namespace = await application.runtime.evaluateEntry(${JSON.stringify(entry)}, ${JSON.stringify(join(fixture, '<entry>'))});
                    warm = { ...metrics(), value: namespace.result };
                } finally { application.cleanup(); }

                const before = engine.encodeString('/* @__PURE__ */ import "./old.js"; export const value = 1;');
                const after = engine.encodeString('/* @__PURE__ */ import "./new.js"; export const value = 1;');
                const digest = bytes => crypto.hexEncode(crypto.sha256(bytes));
                const analysis = new ImportScanner(null).analyzeRequestsBytes(before, 'subject.js', 'js', true);
                const hint = { ...analysis, lang: 'js', sourceDigest: digest(before) };
                const invalidated = [];
                for (const mutate of [false, true]) {
                    const location = {
                        specPath: 'analysis:' + (mutate ? 'mutated' : 'changed'),
                        localPath: '/virtual/subject.js', lang: 'js', payloadKind: PayloadKind.JavaScript,
                    };
                    let stored;
                    const load = () => {
                        const source = (mutate ? before : after).slice();
                        return {
                            source, cacheMode: SourceCacheMode.Persistent,
                            descriptor: { lang: 'js', payloadKind: PayloadKind.JavaScript, sourceDigest: digest(source) },
                        };
                    };
                    const loader = {
                        cacheKey: 'analysis-hint-test',
                        resolve() { throw new Error('preparation must not resolve dependencies'); },
                        resolveAsync() { throw new Error('preparation must not resolve dependencies'); },
                        loadSync: load,
                        async load() { return load(); },
                        transform(input) { if (mutate) input.source.set(after); return input; },
                    };
                    const transformer = new Transformer({ sourceMaps: false });
                    transformer.setOxcLoader(() => null);
                    const runtime = new V4Runtime({
                        loader, transformer, importScanner: new ImportScanner(null), transformKey: 'analysis-hint-test',
                        artifactCache: { load() {}, store(_key, artifact) { stored = artifact; }, invalidate() {} },
                    });
                    try {
                        await runtime.compiler.prepareAsync(location, hint);
                        invalidated.push(stored?.requests.map(request => request.specifier));
                    } finally { runtime.dispose(); }
                }
                console.log('CACHE_ANALYSIS_REUSE=' + JSON.stringify({ cold, cached, warm, invalidated }));
            `,
        },
    });
    const run = args => {
        const result = spawnSync(binary, args, {
            cwd: repository, encoding: 'utf8', timeout: 30_000, windowsHide: true,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return result.stdout;
    };
    run(['setup', `--cache-dir=${cliCache}`]);
    const output = run(['run', `--cache-dir=${cliCache}`, '--no-lock', '--no-oxc', driver]);
    const match = /CACHE_ANALYSIS_REUSE=(.+)/.exec(output);
    assert.ok(match, output);
    const { cold, cached, warm, invalidated } = JSON.parse(match[1]);
    assert.deepEqual([cold.parses, cold.modules, cold.hits, cold.misses, cold.restores], [2, 2, 0, 2, 0]);
    assert.deepEqual([cached.parses, cached.modules, cached.hits, cached.misses, cached.restores], [2, 2, 2, 0, 2]);
    assert.deepEqual(warm, { parses: 0, hits: 2, misses: 0, restores: 2, value: 42 });
    assert.deepEqual(cold.requests.map(request => [request.operation, source.slice(request.specifierStart, request.specifierEnd)]), [
        [0, "'./dependency.js'"], [0, "'./dependency.js'"],
        [2, "'./dependency.js'"], [2, "'./dependency.js'"],
    ]);
    assert.deepEqual(invalidated, [['./new.js'], ['./new.js']]);
});
