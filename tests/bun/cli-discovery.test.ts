import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { dirname, join } from 'node:path';
import { outputOf, prepareCache, runCno, type CommandResult } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';

function events(result: CommandResult): string[] {
    return result.stdout.split(/\r?\n/).filter(line => line.startsWith('EVENT:')).map(line => line.slice(6));
}

Deno.test({ name: 'bun test: discovery combines root, path filters, loader mappings and explicit paths', timeout: 60000 }, async () => {
    await withTempDir('bun-discovery', async root => {
        const cache = join(root, 'cache');
        const project = join(root, 'project');
        prepareCache(cache);
        const write = (name: string, source: string) => {
            const file = join(project, name);
            Deno.mkdirSync(dirname(file), { recursive: true });
            Deno.writeTextFileSync(file, source);
        };
        write('bunfig.toml', `
            [loader]
            ".fixture" = "ts"
            ".jsx" = "text"
            [test]
            root = "specs"
            pathIgnorePatterns = ["specs/{ignored,fixtures}/**", "specs/case[12].test.ts"]
        `);
        for (const name of [
            'specs/src/alpha.spec.ts', 'specs/dist/beta_TEST.MJS', 'specs/build/gamma_spec.fixture',
            'specs/fixtures/helper.test.js', 'specs/plain.ts', 'outside.test.ts',
        ]) {
            write(name, `test('suite', () => {
                if (!import.meta.main) throw new Error('not the main test module');
                console.log('EVENT:${name}:' + JSON.stringify(Deno.args));
            });`);
        }
        for (const name of [
            'specs/.hidden/hidden.test.ts', 'specs/node_modules/dependency.spec.ts', 'specs/case1.test.ts',
            'specs/ignored/other.test.js', 'specs/text.test.jsx', 'specs/no.test.suffix.ts',
        ]) write(name, 'throw new Error("unexpected test module")');

        const run = (...args: string[]) => runCno(['bun', '--cwd', 'project', 'test', ...args], root, cache);
        const all = await run('--parallel=2');
        strictEqual(all.code, 0, outputOf(all));
        ok(all.stdout.includes('concurrency=2'), outputOf(all));
        deepStrictEqual(events(all).sort(), ['specs/build/gamma_spec.fixture:[]', 'specs/dist/beta_TEST.MJS:[]', 'specs/src/alpha.spec.ts:[]']);
        const filtered = await run('alpha', '--', 'specs/build', '--timeout=1');
        strictEqual(filtered.code, 0, outputOf(filtered));
        deepStrictEqual(events(filtered).sort(), [
            'specs/build/gamma_spec.fixture:[]',
            'specs/src/alpha.spec.ts:[]',
        ]);
        const explicit = await run('./specs/plain.ts', '--', 'outside.test.ts', './specs/plain.ts');
        strictEqual(explicit.code, 0, outputOf(explicit));
        deepStrictEqual(events(explicit), ['specs/plain.ts:[]', 'outside.test.ts:[]']);
        const overridden = await run('--path-ignore-patterns=specs/{src,build,dist,ignored}/**',
            '--path-ignore-patterns', 'specs/case[12].test.ts');
        strictEqual(overridden.code, 0, outputOf(overridden));
        deepStrictEqual(events(overridden), ['specs/fixtures/helper.test.js:[]']);
    });
});

Deno.test({ name: 'bun test: name matches are counted across workers; missing paths differ from empty selections', timeout: 60000 }, async () => {
    await withTempDir('bun-match', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        Deno.writeTextFileSync(join(root, 'alpha.test.ts'), `
            describe('math', () => {
                test('one', () => { throw new Error('not selected'); });
                test('two', () => console.log('EVENT:matched'));
            });
        `);
        Deno.writeTextFileSync(join(root, 'beta.spec.js'), `test('two', () => { throw new Error('wrong suite'); });`);
        Deno.writeTextFileSync(join(root, 'empty.spec.ts'), 'console.log("EVENT:empty")');
        const run = (...args: string[]) => runCno(['test', '--bun', ...args], root, cache);
        const selected = await run('alpha', 'beta', '--test-name-pattern', '^math (two|three)$', '--only-failures');
        strictEqual(selected.code, 0, outputOf(selected));
        deepStrictEqual(events(selected), ['matched']);
        ok(!outputOf(selected).includes('ok math two') && !outputOf(selected).includes('PASS'), outputOf(selected));
        const unmatched = await run('alpha', 'empty', '-t', 'no-match');
        strictEqual(unmatched.code, 1, outputOf(unmatched));
        ok(outputOf(unmatched).includes('no-match'), outputOf(unmatched));
        for (const args of [['alpha', '-t', 'unmatched', '--pass-with-no-tests'], ['empty', '-t', 'none'], ['missing', '--pass-with-no-tests']]) {
            const allowed = await run(...args);
            strictEqual(allowed.code, 0, outputOf(allowed));
        }
        for (const args of [['missing'], ['./missing.ts', '--pass-with-no-tests'], ['--parallel=0']]) {
            const rejected = await run(...args);
            strictEqual(rejected.code, 1, outputOf(rejected));
        }
        Deno.writeTextFileSync(join(root, 'bunfig.toml'), '[test]\nroot = "missing-dir"');
        const missing = await run('--pass-with-no-tests');
        strictEqual(missing.code, 1, outputOf(missing));
        ok(missing.stderr.includes('missing-dir'), outputOf(missing));
    });
});

Deno.test({ name: 'bun test: bail counts failed cases across files and suppresses later work', timeout: 60000 }, async () => {
    await withTempDir('bun-bail', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const files = ['./first.test.ts', './second.test.ts', './last.test.ts'];
        for (const file of files) {
            Deno.writeTextFileSync(join(root, file), `
                test('passing', () => console.log('EVENT:${file}'));
                test.skip('disabled', () => {});
                for (const id of [1, 2]) test('failure ' + id, () => {
                    console.log('EVENT:failed ' + id);
                    throw new Error('broken ' + id);
                });
            `);
        }
        const run = (option: string) => runCno(['bun', 'test', ...files, option, '--parallel=2', '--only-failures'], root, cache);
        const first = await run('--bail');
        strictEqual(first.code, 1, outputOf(first));
        deepStrictEqual(events(first), ['./first.test.ts', 'failed 1']);
        const limited = await run('--bail=3');
        strictEqual(limited.code, 1, outputOf(limited));
        deepStrictEqual(events(limited), ['./first.test.ts', 'failed 1', 'failed 2', './second.test.ts', 'failed 1']);
        const output = outputOf(limited);
        ok(output.includes('broken 2') && !output.includes('ok passing') && !output.includes('skip disabled'), output);
        const invalid = await run('--bail=0');
        strictEqual(invalid.code, 1, outputOf(invalid));
        deepStrictEqual(events(invalid), []);
    });
});
