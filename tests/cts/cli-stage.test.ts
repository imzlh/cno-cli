import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno, runCnoWithInput, ADD_WASM } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage: version and help commands exit successfully', timeout: 10000 }, async () => {
    const version = await runCno(['--version']);
    strictEqual(version.code, 0, version.stderr);
    ok(/^cno\s+\d+\.\d+\.\d+/.test(version.stdout.trim()));
    ok(/\(CTS [0-9a-f]{12}\)$/.test(version.stdout.trim()), version.stdout);

    const help = await runCno(['--help']);
    strictEqual(help.code, 0, help.stderr);
    ok(help.stdout.includes('COMMANDS'));
    ok(help.stdout.includes('cno'));
});

Deno.test({ name: 'cli stage: eval runs inline code with Deno args empty', timeout: 10000 }, async () => {
    await withTempDir('cli-eval', async (root) => {
        const result = await runCno([
            'eval',
            'console.log("EVAL:" + JSON.stringify({ args: Deno.args, main: Deno.mainModule.endsWith("<eval>.ts") }))',
        ], root);
        strictEqual(result.code, 0, result.stdout + result.stderr);
        ok(result.stdout.includes('EVAL:{"args":[]'), result.stdout);
    });
});

Deno.test({ name: 'cli stage: eval supports print and extension modes', timeout: 15000 }, async () => {
    await withTempDir('cli-eval-ext', async (root) => {
        const print = await runCno(['eval', '-p', '1+2'], root);
        strictEqual(print.code, 0, print.stderr);
        strictEqual(print.stdout.trim(), '3');
        ok(!print.stderr.includes('unknown flag --p'), print.stderr);

        const asTs = await runCno(['eval', '--quiet', '--ext=ts', 'console.log((123)as(number))'], root);
        strictEqual(asTs.code, 0, asTs.stderr);
        strictEqual(asTs.stdout.trim(), '123');

        await Deno.writeTextFile(join(root, 'say_hello.js'), 'console.log("Hello!");\n');
        const cjs = await runCno(['eval', '--quiet', '--ext=cjs', "require('./say_hello')"], root);
        strictEqual(cjs.code, 0, cjs.stderr);
        strictEqual(cjs.stdout.trim(), 'Hello!');

        const cts = await runCno(['eval', '--quiet', '--ext=cts', "import test = require('./say_hello.js');"], root);
        strictEqual(cts.code, 0, cts.stderr);
        strictEqual(cts.stdout.trim(), 'Hello!');
    });
});

Deno.test({ name: 'cli stage: ESM require retains module context across async calls and bytecode', timeout: 30000 }, async () => {
    await withTempDir('cli-esm-require', async (root) => {
        for (const name of ['first', 'second']) {
            const dir = join(root, name);
            Deno.mkdirSync(dir);
            Deno.writeTextFileSync(join(dir, 'local.cjs'), `module.exports = ${JSON.stringify(name)};`);
            Deno.writeTextFileSync(join(dir, 'loader.ts'), `
                export const saved = require;
                export async function load() {
                    await Promise.resolve();
                    return [require('./local.cjs'), require.resolve('./local.cjs')];
                }
            `);
        }
        const entry = join(root, 'main.ts');
        Deno.writeTextFileSync(join(root, 'local.cjs'), 'module.exports = "entry";');
        Deno.writeTextFileSync(entry, `
            import { saved as first, load as loadFirst } from './first/loader.ts';
            import { saved as second, load as loadSecond } from './second/loader.ts';
            const loaded = await Promise.all([loadFirst(), loadSecond()]);
            console.log(JSON.stringify({
                saved: [first('./local.cjs'), second('./local.cjs')],
                loaded,
                entry: require('./local.cjs'),
                identity: first === (await import('./first/loader.ts')).saved,
            }));
        `);
        for (const flags of [[], [], ['--disable-cache']]) {
            const result = await runCno(['run', '--no-lock', ...flags, entry], root);
            strictEqual(result.code, 0, result.stderr);
            deepStrictEqual(JSON.parse(result.stdout), {
                saved: ['first', 'second'],
                loaded: [
                    ['first', join(root, 'first/local.cjs')],
                    ['second', join(root, 'second/local.cjs')],
                ],
                entry: 'entry',
                identity: true,
            });
        }
    });
});

Deno.test({ name: 'cli stage: run and implicit run pass script arguments after entry', timeout: 10000 }, async () => {
    await withTempDir('cli-run', async (root) => {
        const script = join(root, 'main.ts');
        await Deno.writeTextFile(script, `
            console.log("RUN:" + JSON.stringify({
                args: Deno.args,
            }));
        `);

        const scriptArgs = ['--arg1', 'val1', '--arg2=val2', '--', 'arg3', 'arg4'];
        const explicit = await runCno(['run', '--no-lock', script, ...scriptArgs], root);
        strictEqual(explicit.code, 0, explicit.stderr);
        ok(explicit.stdout.startsWith('RUN:'), explicit.stdout);
        deepStrictEqual(JSON.parse(explicit.stdout.slice('RUN:'.length)).args, scriptArgs);

        await Deno.writeTextFile(join(root, 'deno.json'), JSON.stringify({}));
        const withValueFlag = await runCno(['run', '--config', 'deno.json', script, 'after'], root);
        strictEqual(withValueFlag.code, 0, withValueFlag.stderr);
        ok(withValueFlag.stdout.includes('"args":["after"]'), withValueFlag.stdout);

        const dashValue = await runCno(['run', '--cache-dir', '-cache', script, 'dash'], root);
        strictEqual(dashValue.code, 0, dashValue.stderr);
        ok(!dashValue.stderr.includes('unknown flag --cache'), dashValue.stderr);
        ok(dashValue.stdout.includes('"args":["dash"]'), dashValue.stdout);

        const terminator = await runCno(['run', '--no-lock', '--', script, '--user-flag'], root);
        strictEqual(terminator.code, 0, terminator.stderr);
        ok(!terminator.stderr.includes('unknown flag --'), terminator.stderr);
        ok(terminator.stdout.includes('"args":["--user-flag"]'), terminator.stdout);

        const implicit = await runCno([script, 'positional'], root);
        strictEqual(implicit.code, 0, implicit.stderr);
        ok(implicit.stdout.includes('"args":["positional"]'), implicit.stdout);
    });
});

Deno.test({ name: 'cli stage: run --cwd resolves files, config, preloads and argv from the execution directory', timeout: 45000 }, async () => {
    await withTempDir('cli-run-cwd', async (root) => {
        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`], root);
        strictEqual(setup.code, 0, setup.stderr);

        const app = join(root, 'app');
        const source = join(app, 'src space');
        await Deno.mkdir(source, { recursive: true });
        await Deno.writeTextFile(join(root, '.env'), 'CNO_RUN_CWD_ENV=invocation\n');
        await Deno.writeTextFile(join(app, '.env'), 'CNO_RUN_CWD_ENV=wrong-directory\n');
        await Deno.writeTextFile(join(app, 'data.txt'), 'execution-directory');
        await Deno.mkdir(join(root, 'maps'));
        await Deno.writeTextFile(join(root, 'maps', 'cli-map.json'), JSON.stringify({
            imports: { 'cli-map-dependency': './cli-map-dependency.ts' },
        }));
        await Deno.writeTextFile(join(root, 'maps', 'cli-map-dependency.ts'), 'export default "invocation-map";');
        await Deno.writeTextFile(join(app, 'import-map.ts'), 'import value from "cli-map-dependency"; console.log(value);\n');
        await Deno.writeTextFile(join(app, 'preload.ts'), 'Deno.env.set("CNO_RUN_PRELOAD_CWD", Deno.cwd());');
        await Deno.writeTextFile(join(app, 'deno.json'), JSON.stringify({
            imports: { 'cwd-dependency': './wrong-dep.ts' },
        }));
        await Deno.writeTextFile(join(app, 'wrong-dep.ts'), 'export default "invocation-config";');
        await Deno.writeTextFile(join(source, 'deno.json'), JSON.stringify({
            imports: { 'cwd-dependency': './dep.ts' },
        }));
        await Deno.writeTextFile(join(source, 'dep.ts'), 'export default "entry-config";');
        await Deno.writeTextFile(join(source, 'local.cjs'), 'module.exports = "relative-require";');
        const entry = join(source, 'main.ts');
        await Deno.writeTextFile(entry, `
            import process from 'node:process';
            import dependency from 'cwd-dependency';
            import { value } from './relative.ts';
            setTimeout(() => console.log(JSON.stringify({
                cwd: Deno.cwd(), nodeCwd: process.cwd(), argv: process.argv.slice(1),
                args: Deno.args, main: Deno.mainModule, dependency, value,
                required: require('./local.cjs'), data: Deno.readTextFileSync('data.txt'),
                env: Deno.env.get('CNO_RUN_CWD_ENV'), preload: Deno.env.get('CNO_RUN_PRELOAD_CWD'),
            })), 0);
        `);
        await Deno.writeTextFile(join(source, 'relative.ts'), 'export const value = "relative-import";');
        const expectedApp = Deno.realPathSync(app).replaceAll('\\', '/');
        const expectedEntry = Deno.realPathSync(entry).replaceAll('\\', '/');
        const entryUrl = pathToFileURL(entry).href;
        for (const [runDir, target] of [
            ['app', 'src space/main.ts'], [app, entry],
            [app, entryUrl], [app, `${entryUrl}?view=1#entry`],
        ]) {
            const result = await runCno([
                'run', '--no-lock', '--no-oxc', '--cache-dir', cacheDir,
                '--env-file=.env', '--preload=./preload.ts', '--cwd', runDir, target,
                '--cwd', 'script-argument',
            ], root);
            strictEqual(result.code, 0, result.stderr);
            const output = JSON.parse(result.stdout);
            strictEqual(output.cwd.replaceAll('\\', '/'), expectedApp);
            strictEqual(output.nodeCwd.replaceAll('\\', '/'), expectedApp);
            strictEqual(output.preload.replaceAll('\\', '/'), expectedApp);
            const isFileUrl = target.startsWith('file:');
            strictEqual(output.argv[0].replaceAll('\\', '/'), isFileUrl ? target : expectedEntry);
            deepStrictEqual(output.args, ['--cwd', 'script-argument']);
            deepStrictEqual(output.argv.slice(1), output.args);
            strictEqual(output.main, isFileUrl ? target : pathToFileURL(Deno.realPathSync(entry)).href);
            strictEqual(output.dependency, 'entry-config');
            strictEqual(output.value, 'relative-import');
            strictEqual(output.required, 'relative-require');
            strictEqual(output.data, 'execution-directory');
            strictEqual(output.env, 'invocation');
        }

        const importMap = await runCno([
            'run', '--no-lock', '--no-oxc', '--cache-dir=' + cacheDir,
            '--import-map=maps/cli-map.json', '--cwd=app', 'import-map.ts',
        ], root);
        strictEqual(importMap.code, 0, importMap.stderr);
        strictEqual(importMap.stdout.trim(), 'invocation-map');
    });
});

Deno.test({ name: 'cli stage: run --cwd detects extensionless files before task fallback and rejects invalid directories', timeout: 15000 }, async () => {
    await withTempDir('cli-run-cwd-routing', async (root) => {
        const cacheDir = join(root, 'cache');
        const setup = await runCno(['setup', `--cache-dir=${cacheDir}`], root);
        strictEqual(setup.code, 0, setup.stderr);

        const app = join(root, 'app');
        await Deno.mkdir(app);
        await Deno.writeTextFile(join(app, 'deno.json'), JSON.stringify({ tasks: { probe: 'echo WRONG_TASK' } }));
        await Deno.writeTextFile(join(root, 'probe'), 'console.log("INVOCATION_FILE");');
        await Deno.writeTextFile(join(app, 'probe'), 'console.log("CWD_FILE");');
        const file = await runCno(['run', '--no-lock', `--cache-dir=${cacheDir}`, '--cwd=app', 'probe'], root);
        strictEqual(file.code, 0, file.stderr);
        strictEqual(file.stdout.trim(), 'CWD_FILE');

        await Deno.rename(join(app, 'probe'), join(app, 'probe.js'));
        await Deno.writeTextFile(join(root, 'deno.json'), JSON.stringify({ tasks: { probe: 'echo CONFIG_TASK' } }));
        await Deno.writeTextFile(join(app, 'deno.json'), JSON.stringify({ tasks: { other: 'echo WRONG_TASK' } }));
        for (const [args, expected] of [
            [[], 'INVOCATION_FILE'],
            [['--config=deno.json', '--cwd=app'], 'CONFIG_TASK'],
            [['--cwd=app'], 'CWD_FILE'],
        ] as const) {
            const result = await runCno(['run', '-q', '--no-lock', `--cache-dir=${cacheDir}`, ...args, 'probe'], root);
            strictEqual(result.code, 0, result.stderr);
            strictEqual(result.stdout.trim(), expected);
        }

        await Deno.writeTextFile(join(app, 'not-a-directory'), '');
        for (const dir of ['missing', join(app, 'not-a-directory')]) {
            const failed = await runCno(['run', '--no-lock', `--cache-dir=${cacheDir}`, '--cwd', dir, join(app, 'probe.js')], root);
            strictEqual(failed.code, 1, failed.stdout + failed.stderr);
            ok(!failed.stdout.includes('CWD_FILE'), failed.stdout);
            ok(failed.stderr.trim().length > 0, 'invalid cwd must report an error');
        }
    });
});

Deno.test({ name: 'cli stage: test passes arguments after the option terminator', timeout: 10000 }, async () => {
    await withTempDir('cli-test-args', async (root) => {
        const testFile = join(root, 'args_test.ts');
        await Deno.writeTextFile(testFile, `
            import { deepStrictEqual } from 'node:assert';
            Deno.test('receives script args', () => {
                console.log('TEST_ARGS:' + JSON.stringify(Deno.args));
                deepStrictEqual(Deno.args, ['fixture', '--filter=user-value']);
            });
        `);

        const result = await runCno([
            'test',
            testFile,
            '--filter=receives',
            '--',
            'fixture',
            '--filter=user-value',
        ], root);
        strictEqual(result.code, 0, result.stderr);
        ok(result.stdout.includes('TEST_ARGS:["fixture","--filter=user-value"]'), result.stdout);
    });
});

Deno.test({ name: 'cli stage: test reports module evaluation errors', timeout: 10000 }, async () => {
    await withTempDir('cli-test-module-error', async (root) => {
        const testFile = join(root, 'broken_test.ts');
        await Deno.writeTextFile(testFile, `throw new Error('MODULE_EVALUATION_FAILED');\n`);

        const result = await runCno(['test', testFile], root);
        strictEqual(result.code, 1, result.stdout + result.stderr);
        ok(result.stderr.includes('MODULE_EVALUATION_FAILED'), result.stdout + result.stderr);
    });
});

Deno.test({ name: 'cli stage: run supports local query hash imports and BOM sources', timeout: 10000 }, async () => {
    await withTempDir('cli-run-local-specs', async (root) => {
        await Deno.writeTextFile(join(root, 'hello.js'), 'console.log("HELLO-JS");\n');
        await Deno.writeTextFile(join(root, 'hello.ts'), 'console.log("HELLO-TS");\n');
        await Deno.writeTextFile(join(root, 'dep.mjs'), 'export const marker = {};\n');
        await Deno.writeTextFile(join(root, 'parent.mjs'), `
            import * as dependency from './dep.mjs';
            export async function load() {
                const child = './dep.mjs';
                const dynamic = await import(child);
                const required = require(child);
                const byUrl = await import(import.meta.resolve(child));
                const byPath = await import(require.resolve(child));
                const byDot = await import(__dirname + '/./dep.mjs');
                return {
                    url: import.meta.url,
                    identity: dependency === dynamic && dynamic === required && required === byUrl && byUrl === byPath && byPath === byDot,
                    resolved: import.meta.resolve(child).endsWith('/dep.mjs') &&
                        require.resolve(child).replaceAll('\\\\', '/').endsWith('/dep.mjs'),
                };
            }
            export async function missing(specifier) {
                try { await import(specifier); }
                catch (error) { return { code: error.code, url: error.url }; }
                throw new Error('missing dependency loaded');
            }
        `);
        const suffixes = ['?redirect=./nested/../value#tail', '#nested/part.mjs'];
        const parentUrl = pathToFileURL(join(root, 'parent.mjs')).href;
        const literalParent = join(root, 'parent.mjs#nested', 'part.mjs');
        const percentPath = join(root, 'percent%20name.mjs');
        const spacedPath = join(root, 'percent name.mjs');
        await Deno.mkdir(join(root, 'parent.mjs#nested'));
        await Deno.writeTextFile(literalParent, 'export const marker = "literal"; export const url = import.meta.url;\n');
        await Deno.writeTextFile(percentPath, 'export const marker = "percent"; export const url = import.meta.url;\n');
        await Deno.writeTextFile(spacedPath, 'export const marker = "space";\n');
        await Deno.writeTextFile(join(root, 'query.ts'), `
            import './hello.js?a=b#c';
            import './hello.ts?a=b#c';
            import * as first from './parent.mjs${suffixes[0]}';
            import * as second from './parent.mjs${suffixes[1]}';
            import * as firstUrl from ${JSON.stringify(parentUrl + suffixes[0])};
            import * as literal from ${JSON.stringify(literalParent)};
            import * as literalUrl from ${JSON.stringify(pathToFileURL(literalParent).href)};
            import * as percent from ${JSON.stringify(percentPath)};
            import * as percentUrl from ${JSON.stringify(pathToFileURL(percentPath).href)};
            import * as spaced from ${JSON.stringify(pathToFileURL(spacedPath).href)};
            const modules = [await first.load(), await second.load()];
            const before = await second.missing('./missing.js');
            require.resolve(${JSON.stringify(literalParent)});
            const after = await second.missing('././missing.js');
            console.log('VIEWS:' + JSON.stringify({
                distinct: first !== second,
                aliases: first === firstUrl && first === await import(${JSON.stringify(parentUrl + suffixes[0])}) &&
                    second === await import(${JSON.stringify(parentUrl + suffixes[1])}) &&
                    require(${JSON.stringify(parentUrl + suffixes[0])}) === first &&
                    require(${JSON.stringify(parentUrl + suffixes[1])}) === second,
                literal: literal === literalUrl && literal !== second && literal.marker === 'literal' &&
                    literal.url === ${JSON.stringify(pathToFileURL(literalParent).href)},
                percent: percent === percentUrl && percent !== spaced && percent.marker === 'percent' &&
                    spaced.marker === 'space' && percent.url === ${JSON.stringify(pathToFileURL(percentPath).href)},
                modules,
                missing: [before, after],
            }));
        `);

        for (let attempt = 0; attempt < 2; attempt++) {
            const query = await runCno([
                'run', '--no-lock', `--cache-dir=${join(root, 'cache')}`, join(root, 'query.ts'),
            ], root);
            strictEqual(query.code, 0, query.stderr);
            ok(query.stdout.includes('HELLO-JS'), query.stdout);
            ok(query.stdout.includes('HELLO-TS'), query.stdout);
            const views = query.stdout.split('\n').find(line => line.startsWith('VIEWS:'));
            ok(views, query.stdout);
            deepStrictEqual(JSON.parse(views.slice('VIEWS:'.length)), {
                distinct: true,
                aliases: true,
                literal: true,
                percent: true,
                modules: suffixes.map(suffix => ({
                    url: parentUrl + suffix,
                    identity: true,
                    resolved: true,
                })),
                missing: [0, 1].map(() => ({
                    code: 'ERR_MODULE_NOT_FOUND',
                    url: pathToFileURL(join(root, 'missing.js')).href,
                })),
            });
        }

        const bom = join(root, 'bom.ts');
        await Deno.writeFile(bom, new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(`
            import './hello.js';
        `)]));

        const bomRun = await runCno(['run', bom], root);
        strictEqual(bomRun.code, 0, bomRun.stderr);
        ok(bomRun.stdout.includes('HELLO-JS'), bomRun.stdout);

        const upperDependency = join(root, 'UpperDependency.TS');
        const upperEntry = join(root, 'UpperEntry.TS');
        await Deno.writeTextFile(upperDependency, 'export const value: string = "UPPER-DEPENDENCY";\n');
        await Deno.writeTextFile(upperEntry, `
            import { value } from './UpperDependency.TS?variant=one#entry';
            const message: string = value;
            console.log(message);
        `);
        const upperRun = await runCno(['run', '--no-lock', upperEntry], root);
        strictEqual(upperRun.code, 0, upperRun.stderr);
        strictEqual(upperRun.stdout.trim(), 'UPPER-DEPENDENCY');
    });
});

Deno.test({ name: 'cli stage: run exposes entry metadata and Deno.mainModule to dependencies', timeout: 10000 }, async () => {
    await withTempDir('cli-run-import-meta', async (root) => {
        await Deno.writeTextFile(join(root, 'dep.ts'), `
            if (import.meta.main) throw new Error("dependency must not be main");
            console.log("other", Deno.mainModule.endsWith("/main.ts"));
        `);
        const main = join(root, 'main.ts');
        await Deno.writeTextFile(main, `
            import "./dep.ts";
            if (!import.meta.main) throw new Error("entry must be main");
            console.log("META:" + JSON.stringify({
                url: import.meta.url.startsWith("file://"),
                filename: import.meta.filename.replace(/\\\\/g, "/").endsWith("/main.ts"),
                dirname: import.meta.dirname.endsWith(${JSON.stringify(root)}),
                resolve: import.meta.resolve("./dep.ts").endsWith("/dep.ts"),
                main: Deno.mainModule.endsWith("/main.ts"),
            }));
        `);

        const result = await runCno(['run', main], root);
        strictEqual(result.code, 0, result.stderr);
        const lines = result.stdout.trim().split(/\r?\n/);
        strictEqual(lines.length, 2, result.stdout);
        strictEqual(lines[0], 'other true', result.stdout);
        ok(lines[1]!.startsWith('META:'), result.stdout);
        deepStrictEqual(JSON.parse(lines[1]!.slice('META:'.length)), {
            url: true, filename: true, dirname: true, resolve: true, main: true,
        });
    });
});

Deno.test({ name: 'cli stage: run selects source languages without executing imported assets', timeout: 30000 }, async () => {
    await withTempDir('cli-run-default-ts', async (root) => {
        const stdin = await runCnoWithInput(['run', '-'], 'const x: string = "foo"; console.log(x);\n', root, undefined, 10_000);
        strictEqual(stdin.code, 0, stdin.stderr);
        strictEqual(stdin.stdout.trim(), 'foo');

        const extensionless = join(root, 'extensionless');
        await Deno.writeTextFile(extensionless, 'const x: string = "foo"; console.log(x);\n');
        for (const entry of [extensionless, pathToFileURL(extensionless).href]) {
            const extlessRun = await runCno(['run', entry], root);
            strictEqual(extlessRun.code, 0, extlessRun.stderr);
            strictEqual(extlessRun.stdout.trim(), 'foo');
        }

        const packageDir = join(root, 'node_modules', 'entry-package');
        await Deno.mkdir(packageDir, { recursive: true });
        await Deno.writeTextFile(join(packageDir, 'package.json'), JSON.stringify({
            name: 'entry-package', version: '1.0.0',
        }));
        const packageEntry = join(packageDir, 'tool');
        await Deno.writeTextFile(packageEntry, 'const value: string = "package-entry"; console.log(value);\n');
        const packageRun = await runCno(['run', packageEntry], root);
        strictEqual(packageRun.code, 0, packageRun.stderr);
        strictEqual(packageRun.stdout.trim(), 'package-entry');

        const asTsJs = join(root, 'as_ts.js');
        await Deno.writeTextFile(asTsJs, 'const x: string = "foo"; console.log(x);\n');
        const typedUnknown = join(root, 'typed.unknown');
        await Deno.writeTextFile(typedUnknown, 'const value: string = "foo"; console.log(value);\n');
        for (const entry of [asTsJs, typedUnknown]) {
            const extFlag = await runCno(['run', '--ext=ts', entry], root);
            strictEqual(extFlag.code, 0, extFlag.stderr);
            strictEqual(extFlag.stdout.trim(), 'foo');
            ok(!extFlag.stderr.includes('unknown flag --ext'), extFlag.stderr);
        }

        const malformed = join(root, 'malformed.unknown');
        await Deno.writeTextFile(malformed, 'const = ;\n');
        for (const entry of [typedUnknown, malformed]) {
            const invalid = await runCno(['run', entry], root);
            strictEqual(invalid.code, 1, invalid.stdout + invalid.stderr);
            ok(invalid.stderr.trim().length > 0, invalid.stderr);
            strictEqual(invalid.stdout.trim(), '');
        }

        const assetSource = 'throw new Error("imported asset executed");';
        await Deno.writeTextFile(join(root, 'asset.unknown'), assetSource);
        const unknown = join(root, 'entry.unknown');
        await Deno.writeTextFile(unknown, `
            import asset from './asset.unknown';
            console.log('UNKNOWN:' + (asset instanceof Uint8Array &&
                new TextDecoder().decode(asset) === ${JSON.stringify(assetSource)}));
        `);
        const unknownRun = await runCno(['run', unknown], root);
        strictEqual(unknownRun.code, 0, unknownRun.stderr);
        strictEqual(unknownRun.stdout.trim(), 'UNKNOWN:true');
    });
});

Deno.test({ name: 'cli stage: run propagates Deno exit codes', timeout: 15000 }, async () => {
    await withTempDir('cli-run-exit-code', async (root) => {
        const exitCodeFile = join(root, 'exit_code.js');
        await Deno.writeTextFile(exitCodeFile, `
            if (Deno.exitCode !== 0) throw new Error("bad default");
            Deno.exitCode = 42;
            console.log("Deno.exitCode", Deno.exitCode);
        `);
        const exitCode = await runCno(['run', exitCodeFile], root);
        strictEqual(exitCode.code, 42);
        ok(exitCode.stdout.includes('Deno.exitCode 42'), exitCode.stdout);

        const exitFile = join(root, 'exit.ts');
        await Deno.writeTextFile(exitFile, `
            console.log("before");
            Deno.exit(42);
            console.log("after");
        `);
        const exited = await runCno(['run', exitFile], root);
        strictEqual(exited.code, 42);
        ok(exited.stdout.includes('before'), exited.stdout);
        ok(!exited.stdout.includes('after'), exited.stdout);
    });
});

Deno.test({ name: 'cli stage: run dedupes concurrent dynamic imports already evaluating', timeout: 10000 }, async () => {
    await withTempDir('cli-run-dynamic-import', async (root) => {
        const target = join(root, 'target.ts');
        const entry = join(root, 'main.ts');
        await Deno.writeTextFile(target, `
            console.log('TARGET-START');
            const gate = (globalThis as any).__cnoImportGate;
            gate.started();
            await gate.release;
            console.log('TARGET-END');
        `);
        await Deno.writeTextFile(entry, `
            let signalStarted: () => void;
            let release: () => void;
            const started = new Promise<void>(resolve => signalStarted = resolve);
            const releaseGate = new Promise<void>(resolve => release = resolve);
            (globalThis as any).__cnoImportGate = { started: signalStarted!, release: releaseGate };
            const first = import('./target.ts').then(() => console.log('DONE'));
            await started;
            const second = import('./target.ts').then(() => console.log('DONE'));
            release!();
            await Promise.all([first, second]);
        `);

        const result = await runCno(['run', entry], root);
        strictEqual(result.code, 0, result.stderr);
        const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
        strictEqual(lines.filter((line) => line === 'TARGET-START').length, 1, result.stdout);
        strictEqual(lines.filter((line) => line === 'TARGET-END').length, 1, result.stdout);
        strictEqual(lines.filter((line) => line === 'DONE').length, 2, result.stdout);
        ok(lines.indexOf('TARGET-START') < lines.indexOf('TARGET-END'), result.stdout);
    });
});

Deno.test({ name: 'cli stage: run supports mts imports and Node main module identity', timeout: 15000 }, async () => {
    await withTempDir('cli-run-module-kinds', async (root) => {
        await Deno.writeTextFile(join(root, 'mod.mjs'), 'export const a = "a";\n');
        await Deno.writeTextFile(join(root, 'types.d.mts'), 'export type A = "a";\n');
        const mtsEntry = join(root, 'import.mts');
        await Deno.writeTextFile(mtsEntry, `
            import * as a from "./mod.mjs";
            import { type A } from "./types.d.mts";
            console.log(a.a as A);
        `);
        const mts = await runCno(['run', mtsEntry], root);
        strictEqual(mts.code, 0, mts.stderr);
        strictEqual(mts.stdout.trim(), 'a');

        const cjsEntry = join(root, 'main.cjs');
        await Deno.writeTextFile(join(root, 'child.cjs'), 'module.exports = { value: 42 };\n');
        await Deno.writeTextFile(cjsEntry, `
            const Module = require('node:module');
            const child = module.require('./child.cjs');
            console.log(require.main === module, require.main.id, require.main.filename.endsWith("main.cjs"),
                child.value, Module._load('./child.cjs', module) === child,
                Module._resolveFilename('./child.cjs', module) === require.resolve('./child.cjs'));
        `);
        const cjs = await runCno(['run', cjsEntry], root);
        strictEqual(cjs.code, 0, cjs.stderr);
        strictEqual(cjs.stdout.trim(), 'true . true 42 true true');

        await Deno.writeTextFile(join(root, 'output.cjs'), 'console.log("Hello"); module.exports = 1;\n');
        const dynamicCjsEntry = join(root, 'dynamic-cjs.ts');
        await Deno.writeTextFile(dynamicCjsEntry, `
            const moduleName = "./output.cjs";
            function getModuleName() {
                return moduleName;
            }
            await import(getModuleName());
        `);
        const dynamicCjs = await runCno(['run', dynamicCjsEntry], root);
        strictEqual(dynamicCjs.code, 0, dynamicCjs.stderr);
        strictEqual(dynamicCjs.stdout.trim(), 'Hello');
    });
});

Deno.test({ name: 'cli stage: run covers cts and js-to-ts module interop', timeout: 20000 }, async () => {
    await withTempDir('cli-run-cts-js-interop', async (root) => {
        const ctsMain = join(root, 'main.cts');
        await Deno.writeTextFile(join(root, 'import_main.cjs'), 'require("./main.cts").sayHello();\n');
        await Deno.writeTextFile(ctsMain, `
            module.exports.sayHello = function () {
                console.log("Hello");
            };
            require("./import_main.cjs");
        `);
        const ctsRun = await runCno(['run', ctsMain], root);
        strictEqual(ctsRun.code, 0, ctsRun.stderr);
        strictEqual(ctsRun.stdout.trim(), 'Hello');

        await Deno.writeTextFile(join(root, 'add.cts'), `
            export = function (a: number, b: number) {
                return a + b;
            };
        `);
        await Deno.writeTextFile(join(root, 'uses_add.cts'), `
            import add = require("./add.cts");
            console.log(add(1, 2));
        `);
        const addRun = await runCno(['run', join(root, 'uses_add.cts')], root);
        strictEqual(addRun.code, 0, addRun.stderr);
        strictEqual(addRun.stdout.trim(), '3');

        await Deno.writeTextFile(join(root, 'deno.json'), JSON.stringify({}));
        await Deno.writeTextFile(join(root, 'reexport.js'), 'export const isMod4 = true;\n');
        await Deno.writeTextFile(join(root, 'via_js.ts'), `
            import { isMod4 } from "./reexport.js";
            console.log(isMod4);
        `);
        await Deno.writeTextFile(join(root, 'print_hello.ts'), `
            export function printHello() {
                console.log("Hello");
            }
        `);
        await Deno.writeTextFile(join(root, 'deps.js'), `
            import "./print_hello.ts";
            export { printHello } from "./print_hello.ts";
        `);
        await Deno.writeTextFile(join(root, 'js_entry.js'), `
            import { printHello } from "./deps.js";
            printHello();
            console.log("success");
        `);
        // Both scenarios are plain ESM side-effect printers with disjoint
        // import chains, so one boot runs them back to back in evaluation order.
        const esmRunner = join(root, 'esm_interop.ts');
        await Deno.writeTextFile(esmRunner, `
            import "./via_js.ts";
            import "./js_entry.js";
        `);
        const esmRun = await runCno(['run', esmRunner], root);
        strictEqual(esmRun.code, 0, esmRun.stderr);
        const esmLines = esmRun.stdout.trim().split(/\r?\n/);
        strictEqual(esmLines[0], 'true', esmRun.stdout);
        // A .js file as the run entry still dispatches ESM (entry-format pin).
        const jsEntry = await runCno(['run', join(root, 'js_entry.js')], root);
        strictEqual(jsEntry.code, 0, jsEntry.stderr);
        deepStrictEqual(esmLines.slice(1), ['Hello', 'success'], esmRun.stdout);
        deepStrictEqual(jsEntry.stdout.trim().split(/\r?\n/), ['Hello', 'success'], jsEntry.stdout);

        const extensionlessJs = join(root, 'extensionless_js');
        await Deno.writeTextFile(extensionlessJs, `
            let i = 123;
            i = "hello";
            console.log("executing javascript with no extension");
        `);
        const extRun = await runCno(['run', '--ext=js', extensionlessJs], root);
        strictEqual(extRun.code, 0, extRun.stderr);
        strictEqual(extRun.stdout.trim(), 'executing javascript with no extension');
    });
});

Deno.test({ name: 'cli stage: run loads env files before entry', timeout: 15000 }, async () => {
    await withTempDir('cli-run-env-file', async (root) => {
        await Deno.writeTextFile(join(root, 'env'), [
            'UNDEFINED_CONSTRUCTOR=${constructor}',
            'UNDEFINED_TOSTRING=${toString}',
            'UNDEFINED_GETTER=${__defineGetter__}',
            'HOST_PROTO_VALUE=${__proto__}',
            '__proto__=proto-value',
            'constructor=ctor-value',
            'toString=string-value',
            'PROTO_VALUE=${__proto__}',
            'CONSTRUCTOR_VALUE=${constructor}',
            'TOSTRING_VALUE=${toString}',
            '  FOO=BAR',
            '\t export ANOTHER_FOO=ANOTHER_${FOO}',
            'export MULTILINE="First Line',
            'Second Line"',
            'ESCAPED_NEWLINE="First Line\\nSecond Line"',
            'ESCAPED_QUOTE="First \\"Quoted\\" Line"',
            "  export SINGLE_LITERAL='${FOO}\\n # \"Quoted\" \\path' # trailing comment",
            "SINGLE_MULTILINE='First Line",
            "Second ${FOO} # Line'",
            "SINGLE_BACKSLASH='tail\\'",
            "SINGLE_EMPTY=''# trailing comment",
            'SINGLE_COPY=${SINGLE_LITERAL}',
            '',
        ].join('\n'));
        await Deno.writeTextFile(join(root, 'env_one'), '\tANOTHER_FOO=OVERRIDEN_BY_ENV_ONE\n');
        await Deno.writeTextFile(join(root, 'env_two'), 'export\tFOO=OVERRIDEN_BY_ENV_TWO\n');
        await Deno.writeTextFile(join(root, 'bad_env'), 'FOO=valid\nANOTHER_FOO=c:\\path\n');
        await Deno.writeTextFile(join(root, 'bad_export'), 'FOO=valid\nexport 1INVALID=value\n');
        await Deno.writeTextFile(join(root, 'bad_single'), "FOO=valid\nSINGLE_LITERAL='unterminated\n");
        await Deno.writeTextFile(join(root, 'bad_single_tail'), "FOO=valid\nSINGLE_LITERAL='closed' trailing\n");

        const main = join(root, 'env_file.ts');
        await Deno.writeTextFile(main, `
            console.log(JSON.stringify({
                undefinedConstructor: Deno.env.get("UNDEFINED_CONSTRUCTOR"),
                undefinedToString: Deno.env.get("UNDEFINED_TOSTRING"),
                undefinedGetter: Deno.env.get("UNDEFINED_GETTER"),
                hostProtoValue: Deno.env.get("HOST_PROTO_VALUE"),
                proto: Deno.env.get("__proto__"),
                protoValue: Deno.env.get("PROTO_VALUE"),
                constructor: Deno.env.get("CONSTRUCTOR_VALUE"),
                toString: Deno.env.get("TOSTRING_VALUE"),
            }));
            console.log(Deno.env.get("FOO"));
            console.log(Deno.env.get("ANOTHER_FOO"));
            console.log(Deno.env.get("MULTILINE"));
            console.log(Deno.env.get("ESCAPED_NEWLINE"));
            console.log(Deno.env.get("ESCAPED_QUOTE"));
            console.log(JSON.stringify({
                literal: Deno.env.get("SINGLE_LITERAL"),
                multiline: Deno.env.get("SINGLE_MULTILINE"),
                backslash: Deno.env.get("SINGLE_BACKSLASH"),
                empty: Deno.env.get("SINGLE_EMPTY"),
                copy: Deno.env.get("SINGLE_COPY"),
            }));
        `);
        const singleQuoted = JSON.stringify({
            literal: '${FOO}\\n # "Quoted" \\path',
            multiline: 'First Line\nSecond ${FOO} # Line',
            backslash: 'tail\\',
            empty: '',
            copy: '${FOO}\\n # "Quoted" \\path',
        });
        const hostEnv = {
            constructor: 'host-constructor',
            toString: 'host-toString',
            __defineGetter__: '',
            ['__proto__']: 'host-proto',
        };

        const basic = await runCno(['run', '--no-lock', '--env=./env', main], root, hostEnv);
        strictEqual(basic.code, 0, basic.stderr);
        strictEqual(basic.stderr, '');
        deepStrictEqual(basic.stdout.trim().split(/\r?\n/), [
            JSON.stringify({
                undefinedConstructor: 'host-constructor',
                undefinedToString: 'host-toString',
                undefinedGetter: '',
                hostProtoValue: 'host-proto',
                proto: 'proto-value',
                protoValue: 'proto-value',
                constructor: 'ctor-value',
                toString: 'string-value',
            }),
            'BAR',
            'ANOTHER_BAR',
            'First Line',
            'Second Line',
            'First Line',
            'Second Line',
            'First "Quoted" Line',
            singleQuoted,
        ]);

        const multiple = await runCno(['run', '--no-lock', '--env=./env', '--env=./env_one', '--env-file=./env_two', main], root, hostEnv);
        strictEqual(multiple.code, 0, multiple.stderr);
        strictEqual(multiple.stderr, '');
        deepStrictEqual(multiple.stdout.trim().split(/\r?\n/), [
            JSON.stringify({
                undefinedConstructor: 'host-constructor',
                undefinedToString: 'host-toString',
                undefinedGetter: '',
                hostProtoValue: 'host-proto',
                proto: 'proto-value',
                protoValue: 'proto-value',
                constructor: 'ctor-value',
                toString: 'string-value',
            }),
            'OVERRIDEN_BY_ENV_TWO',
            'OVERRIDEN_BY_ENV_ONE',
            'First Line',
            'Second Line',
            'First Line',
            'Second Line',
            'First "Quoted" Line',
            singleQuoted,
        ]);

        const missing = await runCno(['run', '--no-lock', '--env=./missing_env', main], root);
        strictEqual(missing.code, 0, missing.stderr);
        ok(missing.stderr.includes('Warning Failed to load env file'), missing.stderr);
        deepStrictEqual(missing.stdout.trim().split(/\r?\n/), ['{}', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', '{}']);

        for (const filename of ['bad_env', 'bad_export', 'bad_single', 'bad_single_tail']) {
            const bad = await runCno(['run', '--no-lock', `--env=./${filename}`, main], root);
            strictEqual(bad.code, 0, bad.stderr);
            ok(bad.stderr.includes('Warning Failed to parse env file'), bad.stderr);
            deepStrictEqual(bad.stdout.trim().split(/\r?\n/), ['{}', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', '{}']);
        }
    });
});

Deno.test({ name: 'cli stage: run supports process loadEnvFile', timeout: 15000 }, async () => {
    await withTempDir('cli-run-process-env-load', async (root) => {
        await Deno.writeTextFile(join(root, 'env'), 'FOO=BAR\n');
        const main = join(root, 'env_file.ts');
        await Deno.writeTextFile(main, `
            import { loadEnvFile } from "node:process";
            process.loadEnvFile("./env");
            Deno.env.delete("FOO");
            loadEnvFile(new URL("./env", import.meta.url));
            console.log(Deno.env.get("FOO"));
        `);

        const result = await runCno(['run', '--no-lock', main], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'BAR');
    });
});

Deno.test({ name: 'cli stage: run preloads modules before imports and dedupes entry preload', timeout: 15000 }, async () => {
    await withTempDir('cli-run-preload', async (root) => {
        await Deno.writeTextFile(join(root, 'preload.ts'), `
            console.log("preload starting");
            await new Promise((resolve) => setTimeout(resolve, 10));
            globalThis.__preload__ = true;
            console.log("preload finished");
        `);
        await Deno.writeTextFile(join(root, 'import.ts'), `
            console.log("import starting");
            await new Promise((resolve) => setTimeout(resolve, 10));
            globalThis.__import__ = true;
            console.log("import finished");
        `);
        const main = join(root, 'main.ts');
        await Deno.writeTextFile(main, `
            console.log("main started", globalThis.__preload__, globalThis.__import__);
        `);

        const ordered = await runCno(['--import', './import.ts', 'run', '--preload', './preload.ts', main], root);
        strictEqual(ordered.code, 0, ordered.stderr);
        deepStrictEqual(ordered.stdout.trim().split(/\r?\n/), [
            'preload starting',
            'preload finished',
            'import starting',
            'import finished',
            'main started true true',
        ]);

        const same = join(root, 'same.ts');
        await Deno.writeTextFile(same, 'console.log("executed");\n');
        const deduped = await runCno(['run', '--preload', same, same], root);
        strictEqual(deduped.code, 0, deduped.stderr);
        deepStrictEqual(deduped.stdout.trim().split(/\r?\n/), ['executed']);
    });
});

Deno.test({ name: 'cli stage: run honors NODE_OPTIONS require before cli require', timeout: 15000 }, async () => {
    await withTempDir('cli-run-node-options', async (root) => {
        await Deno.writeTextFile(join(root, 'require1.cjs'), 'console.log("require1.cjs");\n');
        await Deno.writeTextFile(join(root, 'require2.cjs'), 'console.log("require2.cjs");\n');
        await Deno.writeTextFile(join(root, 'require3.cjs'), 'console.log("require3.cjs");\n');
        const main = join(root, 'main.ts');
        await Deno.writeTextFile(main, 'console.log("main.ts");\n');

        const result = await runCno(['--require', './require3.cjs', 'run', main], root, {
            NODE_OPTIONS: '--require ./require1.cjs -r ./require2.cjs',
        });
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            'require1.cjs',
            'require2.cjs',
            'require3.cjs',
            'main.ts',
        ]);

        // node's NODE_OPTIONS tokenizer treats `\` as literal OUTSIDE double
        // quotes (verified against node v24), so an unquoted absolute Windows
        // path must survive. Escaping everywhere turned C:\a\b.cjs into C:ab.cjs.
        const nativePath = join(root, 'require1.cjs');
        const nativeAbs = await runCno(['run', main], root, {
            NODE_OPTIONS: `--require ${nativePath}`,
        });
        strictEqual(nativeAbs.code, 0, nativeAbs.stderr);
        deepStrictEqual(nativeAbs.stdout.trim().split(/\r?\n/), ['require1.cjs', 'main.ts']);
    });
});

Deno.test({ name: 'cli stage: rejects malformed quoted NODE_OPTIONS', timeout: 15000 }, async () => {
    await withTempDir('cli-node-options-invalid', async (root) => {
        const main = join(root, 'main.ts');
        await Deno.writeTextFile(main, 'console.log("must not run");\n');

        const unterminated = await runCno(['run', main], root, { NODE_OPTIONS: '--require "broken' });
        strictEqual(unterminated.code, 1);
        ok(unterminated.stderr.includes('invalid value for NODE_OPTIONS (unterminated string)'), unterminated.stderr);
        strictEqual(unterminated.stdout, '');

        const invalidEscape = await runCno(['run', main], root, { NODE_OPTIONS: '--require "broken\\' });
        strictEqual(invalidEscape.code, 1);
        ok(invalidEscape.stderr.includes('invalid value for NODE_OPTIONS (invalid escape)'), invalidEscape.stderr);
        strictEqual(invalidEscape.stdout, '');

        const beforeInspector = await runCno(['--inspect=127.0.0.1:0', 'run', main], root, {
            NODE_OPTIONS: '--require "broken',
        });
        strictEqual(beforeInspector.code, 1);
        ok(beforeInspector.stderr.includes('invalid value for NODE_OPTIONS (unterminated string)'), beforeInspector.stderr);
        ok(!beforeInspector.stdout.includes('Debugger listening'), beforeInspector.stdout);
    });
});

Deno.test({ name: 'cli stage: run supports multiple require preloads with CJS metadata', timeout: 15000 }, async () => {
    await withTempDir('cli-run-require-multiple', async (root) => {
        await Deno.writeTextFile(join(root, 'require_first.js'), `
            console.log("require_first.js loading");
            const os = require("node:os");
            console.log("require_first.js platform:", os.platform());
            globalThis.__first__ = "first";
            globalThis.__first_filename__ = __filename;
            globalThis.__first_dirname__ = __dirname;
        `);
        await Deno.writeTextFile(join(root, 'require_second.js'), `
            console.log("require_second.js loading");
            const path = require("node:path");
            console.log("require_second.js path separator:", path.sep);
            globalThis.__second__ = "second";
            globalThis.__second_filename__ = __filename;
            globalThis.__second_dirname__ = __dirname;
        `);
        const main = join(root, 'main_multiple.ts');
        await Deno.writeTextFile(main, `
            console.log("main_multiple.ts starts");
            console.log(JSON.stringify({
                first: globalThis.__first__,
                second: globalThis.__second__,
                firstFilename: globalThis.__first_filename__.replace(/\\\\/g, "/").endsWith("/require_first.js"),
                secondFilename: globalThis.__second_filename__.replace(/\\\\/g, "/").endsWith("/require_second.js"),
                firstDirname: globalThis.__first_dirname__ === Deno.cwd(),
                secondDirname: globalThis.__second_dirname__ === Deno.cwd(),
            }));
            console.log("main_multiple.ts finished");
        `);

        const result = await runCno(['--require', './require_first.js', '--require', './require_second.js', 'run', main], root);
        strictEqual(result.code, 0, result.stderr);
        const lines = result.stdout.trim().split(/\r?\n/);
        strictEqual(lines[0], 'require_first.js loading', result.stdout);
        ok(lines[1].startsWith('require_first.js platform:'), result.stdout);
        strictEqual(lines[2], 'require_second.js loading', result.stdout);
        ok(lines[3].startsWith('require_second.js path separator:'), result.stdout);
        strictEqual(lines[4], 'main_multiple.ts starts', result.stdout);
        deepStrictEqual(JSON.parse(lines[5]), {
            first: 'first',
            second: 'second',
            firstFilename: true,
            secondFilename: true,
            firstDirname: true,
            secondDirname: true,
        });
        strictEqual(lines[6], 'main_multiple.ts finished', result.stdout);
    });
});

Deno.test({ name: 'cli stage: run shares module namespaces across require and import', timeout: 15000 }, async () => {
    await withTempDir('cli-run-require-esm', async (root) => {
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
        await Deno.writeTextFile(join(root, 'sync.js'), `
            export const sync_js = 1;
            export const initialExports = exports;
            export const readLexicalExports = () => module.exports;
        `);
        await Deno.writeTextFile(join(root, 'sync.mjs'), `
            export const sync_mjs = 1;
            export const initialExports = exports;
            export const readLexicalExports = () => module.exports;
        `);
        await Deno.writeTextFile(join(root, 'async.js'), `
            await Promise.resolve();
            globalThis.__cnoAsyncModuleRuns = (globalThis.__cnoAsyncModuleRuns ?? 0) + 1;
            export const async_js = 1;
        `);
        const main = join(root, 'main.cjs');
        await Deno.writeTextFile(main, `
            const syncJs = require('./sync.js');
            const syncMjs = require('./sync.mjs');
            console.log(syncJs.sync_js, syncJs.default === syncJs.initialExports,
                syncJs.default === syncJs.readLexicalExports(), require('./sync.js') === syncJs,
                syncJs === await import('./sync.js'));
            console.log(syncMjs.sync_mjs, syncMjs.default === syncMjs.initialExports,
                syncMjs.default === syncMjs.readLexicalExports(), require('./sync.mjs') === syncMjs,
                syncMjs === await import('./sync.mjs'));
            try {
                require('./async.js');
            } catch (error) {
                console.log(error instanceof Error, error.code, globalThis.__cnoAsyncModuleRuns ?? 0);
            }
            const asyncNamespace = await import('./async.js');
            console.log(asyncNamespace.async_js, globalThis.__cnoAsyncModuleRuns,
                require('./async.js') === asyncNamespace);
        `);

        const result = await runCno(['run', main], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            '1 true true true true',
            '1 true true true true',
            'true ERR_REQUIRE_ASYNC_MODULE 0',
            '1 1 true',
        ]);
    });
});

Deno.test({ name: 'cli stage: runtime SyntaxError preserves strict module state and cached error identity', timeout: 15000 }, async () => {
    await withTempDir('cli-run-cjs-runtime-syntax', async (root) => {
        await Deno.writeTextFile(join(root, 'child.js'), `
            globalThis.__cnoRuntimeSyntaxRuns = (globalThis.__cnoRuntimeSyntaxRuns || 0) + 1;
            globalThis.__cnoRuntimeSyntaxState = [module.exports === exports, this === undefined];
            throw new SyntaxError('user runtime error');
        `);
        const main = join(root, 'main.cjs');
        await Deno.writeTextFile(main, `
            const fail = operation => {
                try { return operation(); } catch (error) { return error; }
            };
            const first = fail(() => require('./child.js'));
            const second = fail(() => require('./child.js'));
            const third = await import('./child.js').then(() => null, error => error);
            console.log(first instanceof SyntaxError, first.message,
                globalThis.__cnoRuntimeSyntaxRuns, ...globalThis.__cnoRuntimeSyntaxState,
                first === second, second === third);
        `);

        const result = await runCno(['run', main], root);
        strictEqual(result.code, 0, result.stdout + result.stderr);
        strictEqual(result.stdout.trim(), 'true user runtime error 1 true true true true');
    });
});

Deno.test({ name: 'cli stage: run preserves dynamic import TLA and failure caching', timeout: 20000 }, async () => {
    await withTempDir('cli-run-dynamic-cache', async (root) => {
        await Deno.writeTextFile(join(root, 'pending.ts'), `
            await new Promise((resolve) => setTimeout(resolve, 25));
            export default {};
        `);
        const pendingMain = join(root, 'pending_main.ts');
        await Deno.writeTextFile(pendingMain, `
            const imports = await Promise.all([
                import("./pending.ts"),
                import("./pending.ts"),
                import("./pending.ts"),
                import("./pending.ts"),
                import("./pending.ts"),
            ]);
            console.log(imports.every((item) => item === imports[0]), imports[0].default !== undefined);
        `);
        const pending = await runCno(['run', pendingMain], root);
        strictEqual(pending.code, 0, pending.stderr);
        strictEqual(pending.stdout.trim(), 'true true');

        const missingMain = join(root, 'missing_main.ts');
        const missingUrl = pathToFileURL(join(root, 'later.ts')).href;
        await Deno.writeTextFile(missingMain, `
            const assertMissingImport = error => {
                if (!(error instanceof Error) ||
                    Reflect.get(error, 'code') !== 'ERR_MODULE_NOT_FOUND' ||
                    Reflect.get(error, 'url') !== ${JSON.stringify(missingUrl)}) {
                    throw new Error('expected dynamic import miss for later.ts');
                }
            };
            try {
                await import("./later.ts");
            } catch (error) {
                assertMissingImport(error);
                console.log("first fail");
            }
            await Deno.writeTextFile("./later.ts", "console.log('created later');\\n");
            try {
                await import("./later.ts");
            } catch (error) {
                assertMissingImport(error);
                console.log("second fail");
            }
        `);
        const missing = await runCno(['run', missingMain], root);
        strictEqual(missing.code, 0, missing.stderr);
        deepStrictEqual(missing.stdout.trim().split(/\r?\n/), ['first fail', 'second fail']);

        await Deno.writeTextFile(join(root, 'throws.ts'), 'throw new Error("thrown once");\n');
        const rejectedMain = join(root, 'rejected_main.ts');
        await Deno.writeTextFile(rejectedMain, `
            for (let i = 0; i < 2; i++) {
                try {
                    await import("./throws.ts");
                } catch (error) {
                    console.log(error instanceof Error, error.message);
                }
            }
        `);
        const rejected = await runCno(['run', rejectedMain], root);
        strictEqual(rejected.code, 0, rejected.stderr);
        deepStrictEqual(rejected.stdout.trim().split(/\r?\n/), [
            'true thrown once',
            'true thrown once',
        ]);
    });
});

Deno.test({ name: 'cli stage: run covers private fields and weak references', timeout: 15000 }, async () => {
    await withTempDir('cli-run-es-runtime', async (root) => {
        // Plain language-feature observations with no flags, entry semantics or
        // module-registry interplay, so all three subjects share one boot and
        // print one marker line each.
        const esRuntime = join(root, 'es_runtime.ts');
        await Deno.writeTextFile(esRuntime, `
            class Person {
                #name: string;
                constructor(name: string) {
                    this.#name = name;
                }
                equals(other: unknown) {
                    return other &&
                        typeof other === "object" &&
                        #name in other &&
                        this.#name === other.#name;
                }
            }
            const a = new Person("alice");
            console.log(a.equals(new Person("bob")));
            console.log(a.equals(new Person("alice")));

            class Foo {
                #field = "field";
                setValue(val) {
                    this.#field = val;
                }
                getValue() {
                    return this.#field;
                }
            }
            const bar = new Foo();
            bar.setValue("PRIVATE");
            console.log(bar.getValue());

            console.log(typeof WeakRef, typeof FinalizationRegistry);
        `);
        const result = await runCno(['run', esRuntime], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['false', 'true', 'PRIVATE', 'function function']);
    });
});

Deno.test({ name: 'cli stage: run imports wasm modules from ESM CJS and CTS', timeout: 20000 }, async () => {
    await withTempDir('cli-run-wasm-module', async (root) => {
        await Deno.writeFile(join(root, 'add.wasm'), ADD_WASM);

        const esm = join(root, 'main.mjs');
        await Deno.writeTextFile(esm, `
            import wasm, { add } from "./add.wasm";
            console.log(add(1, 2));
            console.log(wasm.add(9, 3));
        `);
        const esmRun = await runCno(['run', esm], root);
        strictEqual(esmRun.code, 0, esmRun.stderr);
        deepStrictEqual(esmRun.stdout.trim().split(/\r?\n/).filter((line) => /^\d+$/.test(line)), ['3', '12']);

        const cjs = join(root, 'main.cjs');
        await Deno.writeTextFile(cjs, `
            const { add } = require("./add.wasm");
            console.log(add(4, 5));
        `);
        const cjsRun = await runCno(['run', cjs], root);
        strictEqual(cjsRun.code, 0, cjsRun.stderr);
        deepStrictEqual(cjsRun.stdout.trim().split(/\r?\n/).filter((line) => /^\d+$/.test(line)), ['9']);

        const cts = join(root, 'main.cts');
        await Deno.writeTextFile(cts, `
            import WasmModule = require("./add.wasm");
            console.log(WasmModule.add(6, 7));
        `);
        const ctsRun = await runCno(['run', cts], root);
        strictEqual(ctsRun.code, 0, ctsRun.stderr);
        deepStrictEqual(ctsRun.stdout.trim().split(/\r?\n/).filter((line) => /^\d+$/.test(line)), ['13']);
    });
});

Deno.test({ name: 'cli stage: run imports CJS files from ESM package entry points', timeout: 15000 }, async () => {
    await withTempDir('cli-run-import-common-js', async (root) => {
        await Deno.mkdir(join(root, 'node_modules', 'foo'), { recursive: true });
        await Deno.writeTextFile(join(root, 'node_modules', 'foo', 'package.json'), JSON.stringify({ main: './index.mjs' }));
        await Deno.writeTextFile(join(root, 'node_modules', 'foo', 'index.mjs'), `
            import process from "node:process";
            import path from "node:path";
            import url from "node:url";
            export default async function () {
                console.log("hello from foo node module");
                const cjsFileToImport = path.join(process.cwd(), "index.cjs");
                const cjsModule = await import(url.pathToFileURL(cjsFileToImport));
                console.log("cjsModule.cwd()", cjsModule.cwd() === process.cwd());
            }
        `);
        await Deno.writeTextFile(join(root, 'index.cjs'), `
            const process = require("process");
            console.log(process.cwd() === ${JSON.stringify(root)});
            module.exports = { cwd: process.cwd };
        `);
        const main = join(root, 'main.ts');
        await Deno.writeTextFile(main, `
            import foo from "foo";
            await foo();
        `);

        const result = await runCno(['run', main], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), [
            'hello from foo node module',
            'true',
            'cjsModule.cwd() true',
        ]);
    });
});

Deno.test({ name: 'cli stage: run lets package CJS require local JS ESM sources', timeout: 15000 }, async () => {
    await withTempDir('cli-run-npm-pkg-requires-esm-js', async (root) => {
        await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
        await Deno.mkdir(join(root, 'node_modules', 'package'), { recursive: true });
        await Deno.writeTextFile(join(root, 'node_modules', 'package', 'package.json'), JSON.stringify({
            name: 'package',
            version: '1.0.0',
        }));
        await Deno.writeTextFile(join(root, 'node_modules', 'package', 'index.js'), `
            module.exports = (file) => require(file);
        `);
        await Deno.writeTextFile(join(root, 'file.js'), `
            console.log(import.meta.url.startsWith("file://"));
            export const value = 1;
        `);
        const main = join(root, 'main.js');
        await Deno.writeTextFile(main, `
            import doRequire from "package";
            import path from "node:path";
            console.log(doRequire(path.resolve(import.meta.dirname, "file.js")).value);
        `);

        const result = await runCno(['run', main], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['true', '1']);
    });
});

Deno.test({ name: 'cli stage: run handles duplicate dynamic imports and async catch flow', timeout: 20000 }, async () => {
    await withTempDir('cli-run-dynamic-flow', async (root) => {
        await Deno.mkdir(join(root, 'subdir2'));
        await Deno.writeTextFile(join(root, 'print_hello.ts'), `
            export function printHello() {
                console.log("Hello");
            }
        `);
        await Deno.writeTextFile(join(root, 'subdir2', 'mod2.ts'), `
            import { printHello } from "../print_hello.ts";
            export function printHello2() {
                printHello();
            }
        `);
        await Deno.writeTextFile(join(root, 'mod1.ts'), `
            import { printHello2 } from "./subdir2/mod2.ts";
            console.log("mod1 instantiated");
            export function printHello3() {
                printHello2();
            }
        `);
        const parallel = join(root, 'parallel.js');
        await Deno.writeTextFile(parallel, `
            Promise.all(new Array(100).fill(null).map(() => import("./mod1.ts"))).then((imports) => {
                if (!imports.every((item) => item === imports[0])) {
                    throw new Error("More than one instance of the same module.");
                }
                imports[0].printHello3();
            });
        `);
        const parallelRun = await runCno(['run', parallel], root);
        strictEqual(parallelRun.code, 0, parallelRun.stderr);
        deepStrictEqual(parallelRun.stdout.trim().split(/\r?\n/), ['mod1 instantiated', 'Hello']);

        // double-await and async-catch are deterministic side-effect printers
        // with no entry semantics, so they share one boot. Sequential dynamic
        // imports pin the order: awaiting each import settles its top-level
        // await before the next module evaluates (a static import would let
        // async_catch's synchronous body print while double_await's TLA is
        // still pending). The concurrent-import case above keeps its own
        // boot: its subject is per-process dynamic-import deduplication.
        const doubleAwait = join(root, 'double_await.ts');
        await Deno.writeTextFile(doubleAwait, `
            const currDirInfo = await Deno.stat(".");
            const parentDirInfo = await Deno.stat("..");
            console.log(currDirInfo.isDirectory);
            console.log(parentDirInfo.isFile);
        `);
        const asyncCatch = join(root, 'async_catch.ts');
        await Deno.writeTextFile(asyncCatch, `
            function fn(): Promise<never> {
                throw new Error("message");
            }
            async function call() {
                try {
                    console.log("before await fn()");
                    await fn();
                    console.log("after await fn()");
                } catch {
                    console.log("catch");
                }
                console.log("after try-catch");
            }
            call().catch(() => console.log("outer catch"));
        `);
        const flowRunner = join(root, 'flow_runner.ts');
        await Deno.writeTextFile(flowRunner, `
            await import("./double_await.ts");
            await import("./async_catch.ts");
        `);
        const flow = await runCno(['run', flowRunner], root);
        strictEqual(flow.code, 0, flow.stderr);
        const flowLines = flow.stdout.trim().split(/\r?\n/);
        deepStrictEqual(flowLines.slice(0, 2), ['true', 'false'], flow.stdout);
        deepStrictEqual(flowLines.slice(2), [
            'before await fn()',
            'catch',
            'after try-catch',
        ], flow.stdout);
    });
});

Deno.test({ name: 'cli stage: run resolves runtime-written dynamic imports and requires', timeout: 30000 }, async () => {
    await withTempDir('cli-run-dynamic-written', async (root) => {
        for (const [mode, flags] of [
            ['plain', []],
            ['precache', ['--precache']],
            ['reload', ['--reload']],
        ] as const) {
            const dir = join(root, mode);
            await Deno.mkdir(dir);
            const directMain = join(dir, 'direct.ts');
            await Deno.writeTextFile(directMain, `
                Deno.writeTextFileSync("./a.ts", "console.log(1);");
                await import("./a.ts");
                Deno.writeTextFileSync("./a.ts", "console.log(2);");
                Deno.writeTextFileSync("./required.cjs", 'module.exports = "required";');
                Deno.writeTextFileSync("./package.json", JSON.stringify({ imports: { "#late": "./required.cjs" } }));
                console.log(require("./required.cjs"), require("#late"));
            `);
            const firstDirect = await runCno(['run', ...flags, directMain], dir);
            strictEqual(firstDirect.code, 0, firstDirect.stderr);
            ok(!firstDirect.stderr.includes('(in pre-caching)'), firstDirect.stderr);
            deepStrictEqual(firstDirect.stdout.trim().split(/\r?\n/), ['1', 'required required']);
            const secondDirect = await runCno(['run', ...flags, directMain], dir);
            strictEqual(secondDirect.code, 0, secondDirect.stderr);
            ok(!secondDirect.stderr.includes('(in pre-caching)'), secondDirect.stderr);
            deepStrictEqual(secondDirect.stdout.trim().split(/\r?\n/), ['1', 'required required']);

            await Deno.writeTextFile(join(dir, 'dep.ts'), 'import "./b.ts";\n');
            const depMain = join(dir, 'dep_main.ts');
            await Deno.writeTextFile(depMain, `
                Deno.writeTextFileSync("./b.ts", "console.log(1);");
                const specifier = "./dep.ts" + "";
                await import(specifier);
                await import("./b.ts");
                Deno.writeTextFileSync("./b.ts", "console.log(2);");
            `);
            const firstDep = await runCno(['run', ...flags, depMain], dir);
            strictEqual(firstDep.code, 0, firstDep.stderr);
            ok(!firstDep.stderr.includes('(in pre-caching)'), firstDep.stderr);
            strictEqual(firstDep.stdout.trim(), '1');
            const secondDep = await runCno(['run', ...flags, depMain], dir);
            strictEqual(secondDep.code, 0, secondDep.stderr);
            ok(!secondDep.stderr.includes('(in pre-caching)'), secondDep.stderr);
            strictEqual(secondDep.stdout.trim(), '1');
        }
    });
});

Deno.test({ name: 'cli stage: run handles concurrent stdio reads and writes', timeout: 20000 }, async () => {
    await withTempDir('cli-run-stdio', async (root) => {
        const stdinMain = join(root, 'stdin_read.ts');
        await Deno.writeTextFile(stdinMain, `
            const out = new Uint8Array(50);
            await Promise.all(Array.from({ length: 50 }, async (_, i) => {
                const buf = new Uint8Array(1);
                const n = await Deno.stdin.read(buf);
                if (n !== 1) throw new Error("bad read " + n);
                out[i] = buf[0];
            }));
            await Deno.stdout.write(out);
        `);
        const input = '01234567890123456789012345678901234567890123456789';
        const stdin = await runCnoWithInput(['run', stdinMain], input, root, undefined, 15_000);
        strictEqual(stdin.code, 0, stdin.stderr);
        strictEqual(stdin.stdout, input);

        const stdoutMain = join(root, 'stdout_write.ts');
        await Deno.writeTextFile(stdoutMain, `
            const encoder = new TextEncoder();
            for (let i = 0; i < 25; i++) {
                await Promise.all([
                    Deno.stdout.write(encoder.encode("Hello, ")),
                    Deno.stdout.write(encoder.encode("world! " + i)),
                    Deno.stdout.write(encoder.encode("\\n")),
                ]);
            }
        `);
        const stdout = await runCno(['run', '--no-lock', stdoutMain], root);
        strictEqual(stdout.code, 0, stdout.stderr);
        strictEqual(stdout.stdout.split(/\r?\n/).filter(Boolean).length, 25, stdout.stdout);

        const mixedMain = join(root, 'stdout_mixed.ts');
        await Deno.writeTextFile(mixedMain, `
            const encoder = new TextEncoder();
            for (let i = 0; i < 25; i++) {
                console.log("Hello");
                await Deno.stdout.write(encoder.encode("Hello\\n"));
            }
        `);
        const mixed = await runCno(['run', '--no-lock', mixedMain], root);
        strictEqual(mixed.code, 0, mixed.stderr);
        strictEqual(mixed.stdout.trim().split(/\r?\n/).filter((line) => line === 'Hello').length, 50, mixed.stdout);
    });
});

Deno.test({ name: 'cli stage: stdin helper kills a child that exceeds its deadline', timeout: 10000 }, async () => {
    await withTempDir('cli-stage-child-deadline', async (root) => {
        const entry = join(root, 'hang.ts');
        await Deno.writeTextFile(entry, 'while (true) {}\n');
        let failure: unknown;
        try {
            await runCnoWithInput(['run', '--no-lock', entry], '', root, undefined, 1_500);
        } catch (error) {
            failure = error;
        }
        ok(failure instanceof Error && failure.message.includes('within 1500ms'), String(failure));
        ok(!failure.message.includes('did not exit after SIGKILL'), failure.message);
    });
});

Deno.test({ name: 'cli stage: run drains duplex stdio beyond the pipe buffer', timeout: 30000 }, async () => {
    await withTempDir('cli-stage-duplex', async (root) => {
        // A child that echoes input while both output pipes stream back: without
        // concurrent drainage the harness deadlocks once either pipe fills.
        const echoScript = join(root, 'echo.ts');
        await Deno.writeTextFile(echoScript, `
            const buffer = new Uint8Array(65536);
            let total = 0;
            for (;;) {
                const read = await Deno.stdin.read(buffer);
                if (read === null || read === 0) break;
                total += read;
                const chunk = buffer.slice(0, read);
                await Promise.all([Deno.stdout.write(chunk), Deno.stderr.write(chunk)]);
            }
            if (total === 0) throw new Error('empty input');
        `);
        const input = '0123456789abcdef'.repeat(64 * 1024); // 1 MiB per pipe.
        const result = await runCnoWithInput(['run', '--no-lock', echoScript], input, root, undefined, 25_000);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout, input);
        strictEqual(result.stderr, input);
    });
});
