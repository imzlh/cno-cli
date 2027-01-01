import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTestChildResult } from '../../src/commands/test-result-pipe.ts';
import { collectTests, settleChild, shuffleFiles } from '../../src/commands/test.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const nativeProcess = import.meta.use('process');

async function runTestCli(args: string[], cwd?: string, env?: Record<string, string>): Promise<{ code: number; text: string }> {
    const output = await new Deno.Command(Deno.execPath(), {
        args,
        cwd,
        stdout: 'piped',
        stderr: 'piped',
        env,
    }).output();
    return {
        code: output.code,
        text: new TextDecoder().decode(output.stdout) + new TextDecoder().decode(output.stderr),
    };
}

class FakePipe {
    onread: CModuleStreams.Stream['onread'] = () => {};
    started = false;
    stopped = false;
    closed = false;

    startRead(): void {
        this.started = true;
    }

    stopRead(): void {
        this.stopped = true;
    }

    close(): void {
        this.closed = true;
    }
}

const posix = (path: string): string => path.replaceAll('\\', '/');

Deno.test('test runner still escalates cleanup when the native waiter rejects', async () => {
    const killedWith: Array<CModuleSignals.Signal | undefined> = [];
    const cleanupSignals: CModuleSignals.Signal[] = [];
    const child = { kill: (signal?: CModuleSignals.Signal) => { killedWith.push(signal); } };
    const failure = Promise.reject<CModuleProcess.ExitInfo>(new Error('wait failed'));
    strictEqual(await settleChild(child, failure, [0, 1, 1], signal => { cleanupSignals.push(signal); }), undefined);
    deepStrictEqual(killedWith, [undefined, import.meta.use('signals').signals.SIGKILL]);
    deepStrictEqual(cleanupSignals, [import.meta.use('signals').signals.SIGTERM, import.meta.use('signals').signals.SIGKILL]);
});

Deno.test('test result pipe reassembles a split JSON frame and waits for EOF', async () => {
    const pipe = new FakePipe();
    const reader = readTestChildResult(pipe);
    strictEqual(pipe.started, true);

    const expected = { passed: false, error: '\u2603', failedTests: [{ name: 'split frame' }] };
    const frame = new TextEncoder().encode(JSON.stringify(expected) + '\n');
    const utf8Start = frame.indexOf(0xe2);
    const split = utf8Start < 0 ? frame.length - 2 : utf8Start + 1;
    pipe.onread(frame.subarray(0, split), undefined);
    pipe.onread(frame.subarray(split), undefined);

    let settled = false;
    void reader.outcome.then(() => { settled = true; });
    await Promise.resolve();
    strictEqual(settled, false, 'the parent must leave fd3 open until the child finishes shutdown');

    pipe.onread(null, undefined);
    deepStrictEqual(await reader.outcome, { kind: 'result', message: expected });

    reader.close();
    ok(pipe.stopped);
    ok(pipe.closed);
});

Deno.test('test result pipe rejects non-object result frames', async () => {
    const pipe = new FakePipe();
    const reader = readTestChildResult(pipe);
    pipe.onread(new TextEncoder().encode('["not a result"]\n'), undefined);

    const outcome = await reader.outcome;
    strictEqual(outcome.kind, 'error');
    if (outcome.kind === 'error') ok(String(outcome.error).includes('result must be a JSON object'));
    reader.close();
});

Deno.test({ name: 'test runner preserves child reports and validates natural exit', timeout: 20000 }, async () => {
    await withTempDir('test-result-pipe', async (root) => {
        const file = join(root, 'large_failure.test.ts');
        await Deno.writeTextFile(file, `
            Deno.test('large diagnostic', () => {
                throw new Error('RESULT_PIPE_TAIL:' + 'x'.repeat(96 * 1024));
            });
            addEventListener('unload', () => { Deno.exitCode = 7; });
        `);

        const output = await runTestCli(['test', file, '--concurrency=1', '--timeout=2000']);
        const text = output.text;
        strictEqual(output.code, 1, text);
        const failures = text.slice(text.indexOf('Failed tests:'));
        ok(failures.includes('RESULT_PIPE_TAIL:'), text);
        ok(failures.includes('large diagnostic'), text);
        ok(text.includes('code=7'), text);
        ok(!text.includes('without reporting a result'), text);

        const moduleFailure = join(root, 'module_failure.test.ts');
        await Deno.writeTextFile(moduleFailure, `
            addEventListener('unload', () => { Deno.exitCode = 7; });
            throw new Error('RESULT_MODULE_FAILURE');
        `);
        const failedModule = await runTestCli(['test', moduleFailure, '--concurrency=1', '--timeout=2000']);
        strictEqual(failedModule.code, 1, failedModule.text);
        ok(failedModule.text.includes('RESULT_MODULE_FAILURE'), failedModule.text);
        ok(failedModule.text.includes('code=7'), failedModule.text);

        const passing = join(root, 'passing.test.ts');
        await Deno.writeTextFile(passing, `
            Deno.test('body passes', () => {});
            addEventListener('unload', () => { Deno.exitCode = 7; });
        `);
        const abnormalExit = await runTestCli(['test', passing, '--concurrency=1', '--timeout=2000']);
        strictEqual(abnormalExit.code, 1, abnormalExit.text);
        ok(abnormalExit.text.includes('code=7'), abnormalExit.text);
        ok(abnormalExit.text.includes('after reporting a result'), abnormalExit.text);

        await Deno.writeTextFile(passing, `
            Deno.test('body passes', () => {});
            addEventListener('unload', () => { Deno.kill(Deno.pid, 'SIGKILL'); });
        `);
        const missingReport = await runTestCli(['test', passing, '--concurrency=1', '--timeout=2000']);
        strictEqual(missingReport.code, 1, missingReport.text);
        ok(missingReport.text.includes('without reporting a result'), missingReport.text);

        await Deno.writeTextFile(passing, `
            import process from 'node:process';
            Deno.test('body passes', () => {});
            process.once('exit', () => { Deno.kill(Deno.pid, 'SIGKILL'); });
        `);
        const signaled = await runTestCli(['test', passing, '--concurrency=1', '--timeout=2000']);
        strictEqual(signaled.code, 1, signaled.text);
        ok(signaled.text.includes('after reporting a result'), signaled.text);

        await Deno.writeTextFile(passing, `
            Deno.test('body passes', () => {});
            setInterval(() => {}, 1000);
        `);
        const cleanedUp = await runTestCli(['test', passing, '--concurrency=1', '--timeout=2000']);
        strictEqual(cleanedUp.code, 0, cleanedUp.text);
    });
});

Deno.test({
    name: 'test runner interrupts active workers before exiting and stops queued files and reruns',
    ignore: Deno.build.os !== 'linux',
    timeout: 30000,
    async fn() {
        await withTempDir('test-runner-interrupt', async root => {
            const env = { CTS_CACHE_DIR: join(root, 'cache'), NODE_OPTIONS: '', BUN_OPTIONS: '', CTS_SILENT: 'true' };
            const setup = await runTestCli(['setup'], root, env);
            strictEqual(setup.code, 0, setup.text);
            for (const bun of [false, true]) for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
                const directory = join(root, (bun ? 'bun-' : 'deno-') + signal);
                await Deno.mkdir(directory);
                const files: string[] = [];
                const roles = ['handled', 'ignored'];
                for (const [index, role] of roles.entries()) {
                    const file = join(directory, index + '-' + role + '.test.ts');
                    files.push(file);
                    await Deno.writeTextFile(file, `
                        ${bun ? "import { test } from 'bun:test';" : 'const test = Deno.test;'}
                        test('hold', async () => {
                            setTimeout(() => Deno.exit(91), 10000);
                            let finishing = false;
                            for (const watched of new Set([${JSON.stringify(signal)}, 'SIGTERM'])) {
                                Deno.addSignalListener(watched, () => {
                                    Deno.writeTextFileSync(${JSON.stringify(role)} + '-' + watched, 'received');
                                    if (${role === 'ignored'} || finishing) return;
                                    finishing = true;
                                    setTimeout(() => {
                                        Deno.writeTextFileSync('finished', 'drained');
                                        Deno.exit(0);
                                    }, 100);
                                });
                            }
                            Deno.writeTextFileSync(${JSON.stringify(role + '.starts')}, Deno.pid + '\\n', { append: true });
                            Deno.writeTextFileSync(${JSON.stringify(role + '.tmp')}, String(Deno.pid));
                            Deno.renameSync(${JSON.stringify(role + '.tmp')}, ${JSON.stringify(role + '.ready')});
                            await new Promise(() => {});
                        });
                    `);
                }
                const queued = join(directory, '2-queued.test.ts');
                files.push(queued);
                await Deno.writeTextFile(queued, `Deno.writeTextFileSync('queued', 'started');
                    ${bun ? "import { test } from 'bun:test'; test('queued', () => {});" : "Deno.test('queued', () => {});"}`);
                const child = new Deno.Command('setsid', {
                    args: [Deno.execPath(), '--no-lock', '--cached-only',
                        ...(bun ? ['bun', 'test', '--parallel=2', '--rerun-each=2'] : ['test', '--concurrency=2']), ...files],
                    cwd: directory, stdin: 'null', stdout: 'piped', stderr: 'piped', env,
                }).spawn();
                const pids: number[] = [];
                const status = child.status.then(value => ({
                    value, aliveAtExit: pids.map(pid => nativeProcess.isAlive(pid)),
                    drainedAtExit: existsSync(join(directory, 'finished')),
                    queuedAtExit: existsSync(join(directory, 'queued')),
                }));
                const output = child.output();
                let waiting = true;
                const readiness = (async () => {
                    while (waiting && !roles.every(role => existsSync(join(directory, role + '.ready')))) {
                        await new Promise(resolve => setTimeout(resolve, 5));
                    }
                    if (waiting) for (const role of roles) pids.push(Number(readFileSync(join(directory, role + '.ready'), 'utf8')));
                })();
                const label = (bun ? 'bun' : 'deno') + ' ' + signal;
                try {
                    await withTimeout(Promise.race([
                        readiness,
                        status.then(async ({ value }) => {
                            const result = await output;
                            throw new Error(label + ' exited before readiness: ' + value.code + '\n'
                                + new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr));
                        }),
                    ]), 5000, label + ' readiness');
                    strictEqual(pids.length, roles.length, label);
                    ok(pids.every(pid => pid > 0 && pid !== child.pid), label);
                    Deno.kill(child.pid, signal);
                    const exited = await withTimeout(status, 4000, label + ' exit');
                    try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                    const result = await withTimeout(output, 1000, label + ' output');
                    const diagnostic = label + '\n' + new TextDecoder().decode(result.stderr);
                    deepStrictEqual(exited.aliveAtExit, [false, false], diagnostic);
                    strictEqual(exited.drainedAtExit, true, diagnostic);
                    strictEqual(exited.queuedAtExit, false, diagnostic);
                    strictEqual(exited.value.code, 128 + import.meta.use('signals').signals[signal]!, diagnostic);
                    strictEqual(exited.value.signal, !bun && signal === 'SIGINT' ? null : signal, diagnostic);
                    for (const role of roles) {
                        ok(existsSync(join(directory, role + '-' + signal)), diagnostic);
                        strictEqual(readFileSync(join(directory, role + '.starts'), 'utf8').trim().split('\n').length, 1, diagnostic);
                    }
                    ok(existsSync(join(directory, 'ignored-SIGTERM')), diagnostic);
                } finally {
                    waiting = false;
                    try { Deno.kill(-child.pid, 'SIGKILL'); } catch {}
                    try { child.kill('SIGKILL'); } catch {}
                    await Promise.allSettled([status, output, readiness]);
                }
            }
        });
    },
});

Deno.test('test discovery preserves extension scope and honors cno-host false markers', async () => {
    await withTempDir('test-host-marker', async (root) => {
        const marker = '// @cno-host: false';
        const boundary = marker.padStart(1024);
        const bomBoundary = '\uFEFF' + marker.padStart(1021);
        const included = {
            'bom_beyond_boundary.test.ts': '\uFEFF ' + marker.padStart(1021),
            'continued_boundary.test.ts': boundary + ' for now\n',
            'late_marker.test.ts': ' '.repeat(1024) + '\n' + marker,
            'marker_suffix.test.ts': marker + ' for now\n',
            'portable.test.ts': '// @cno-host: true\n',
        };
        const explicit = {
            'node_only.test.ts': marker + '\n',
            'bom_node_only.test.ts': '\uFEFF' + marker + '\n',
            'exact_boundary.test.ts': boundary,
            'bom_exact_boundary.test.ts': bomBoundary,
            'newline_boundary.test.ts': boundary + '\n',
            'node_host.test.mjs': '',
        };
        for (const [name, source] of Object.entries({ ...included, ...explicit })) {
            await Deno.writeTextFile(join(root, name), source);
        }
        const paths = (names: string[]) => names.map(name => posix(join(root, name)));
        const discovered = paths(Object.keys(included));
        const named = paths(Object.keys(explicit));
        deepStrictEqual(collectTests([root]), discovered);
        deepStrictEqual(collectTests([root, ...named, root, ...named]), [...discovered, ...named]);
    });
});

Deno.test('test discovery excludes repeated paths and glob patterns', async () => {
    await withTempDir('test-exclude', async (root) => {
        const originalCwd = Deno.cwd();
        const keep = join(root, 'keep.test.ts');
        const skipDir = join(root, 'skip');
        const skip = join(skipDir, 'throws.test.ts');
        const nestedDir = join(root, 'nested');
        const slow = join(nestedDir, 'slow_case.test.ts');
        const deepDir = join(nestedDir, 'deep');
        const deep = join(deepDir, 'slow_deep.test.ts');
        const similarDir = join(root, 'skipper');
        const similar = join(similarDir, 'kept.test.ts');
        const skipAlias = join(root, 'skip-alias');
        await Deno.mkdir(skipDir);
        await Deno.mkdir(deepDir, { recursive: true });
        await Deno.mkdir(similarDir);
        for (const file of [keep, skip, slow, deep, similar]) {
            await Deno.writeTextFile(file, 'Deno.test("ok", () => {});\n');
        }

        try {
            Deno.chdir(root);
            deepStrictEqual(collectTests([root], ['skip', '**/slow*.test.ts']), [keep, similar].map(posix));
            deepStrictEqual(collectTests([skip], ['skip']), []);
            deepStrictEqual(collectTests([root], ['nested/*']), [keep, skip, similar].map(posix));
            deepStrictEqual(collectTests([root], ['**/deep/slow_????.test.ts']), [keep, slow, skip, similar].map(posix));
            deepStrictEqual(collectTests([root], [skip]), [keep, deep, slow, similar].map(posix));
            deepStrictEqual(collectTests([root], ['nested/slow**deep.test.ts']), [keep, deep, slow, skip, similar].map(posix));

            let linked = true;
            try {
                await Deno.symlink(skipDir, skipAlias);
            } catch (error) {
                if (Deno.build.os === 'windows') linked = false;
                else throw error;
            }
            if (linked) {
                const aliased = join(skipAlias, 'throws.test.ts');
                deepStrictEqual(collectTests([skipAlias, skipDir, skip]), [posix(aliased)]);
                deepStrictEqual(collectTests([skipAlias], [skipDir]), []);
                for (const pattern of [skipAlias, 'skip-alias/*.test.ts', join(skipAlias, '*.test.ts'), 'skip-alias/**']) {
                    deepStrictEqual(collectTests([skipDir], [pattern]), []);
                    deepStrictEqual(collectTests([root], [pattern]), [keep, deep, slow, similar].map(posix));
                }
                if (Deno.build.os !== 'windows') {
                    const shortcut = join(root, 'alias.test.ts');
                    await Deno.symlink(skip, shortcut);
                    await Deno.symlink(root, join(nestedDir, 'parent'));
                    deepStrictEqual(collectTests([root, skip]), [shortcut, keep, deep, slow, similar].map(posix));
                    deepStrictEqual(collectTests([root], [shortcut]), [keep, deep, slow, similar].map(posix));
                }
            }

            const outside = join(root, '..', `${root.split(/[\\/]/).pop()}-outside`);
            await Deno.mkdir(outside);
            try {
                const outsideTest = join(outside, 'outside.test.ts');
                await Deno.writeTextFile(outsideTest, 'Deno.test("outside", () => {});\n');
                deepStrictEqual(collectTests([outside], [`../${outside.split(/[\\/]/).pop()}/*.test.ts`]), []);
            } finally {
                await Deno.remove(outside, { recursive: true });
            }
        } finally {
            Deno.chdir(originalCwd);
        }
    });
});

Deno.test({ name: 'test runner applies exclude aliases before spawning children', timeout: 15000 }, async () => {
    await withTempDir('test-exclude-runner', async (root) => {
        const keep = join(root, 'keep.test.ts');
        const bomHost = join(root, 'bom_host.test.ts');
        const skipDir = join(root, 'skip');
        const skip = join(skipDir, 'throws.test.ts');
        const nestedDir = join(root, 'nested');
        const slow = join(nestedDir, 'slow_case.test.ts');
        await Deno.mkdir(skipDir);
        await Deno.mkdir(nestedDir);
        await Deno.writeTextFile(keep, 'Deno.test("kept", () => {});\n');
        await Deno.writeTextFile(bomHost, '\uFEFF// @cno-host: false\nthrow new Error("BOM_HOST_MARKER_FILE_WAS_RUN");\n');
        await Deno.writeTextFile(skip, 'throw new Error("EXCLUDED_DIRECTORY_RAN");\n');
        await Deno.writeTextFile(slow, 'throw new Error("EXCLUDED_GLOB_RAN");\n');

        const output = await runTestCli(['test', '--concurrency=1', '--exclude=skip', '--ignore=**/slow*', root], root);
        const text = output.text;
        strictEqual(output.code, 0, text);
        ok(text.includes('1/1'), text);
        ok(!text.includes('EXCLUDED_DIRECTORY_RAN'), text);
        ok(!text.includes('EXCLUDED_GLOB_RAN'), text);
        ok(!text.includes('BOM_HOST_MARKER_FILE_WAS_RUN'), text);

        const comma = await runTestCli(['test', '--concurrency=1', '--ignore=skip,**/slow*', root], root);
        const commaText = comma.text;
        strictEqual(comma.code, 0, commaText);
        ok(commaText.includes('1/1'), commaText);
        ok(!commaText.includes('BOM_HOST_MARKER_FILE_WAS_RUN'), commaText);

        const empty = await runTestCli(['test', '--permit-no-files', `--exclude=${keep}`, keep]);
        const emptyText = empty.text;
        strictEqual(empty.code, 0, emptyText);
        ok(emptyText.includes('0/0'), emptyText);

        const rejectedEmpty = await runTestCli(['test', `--exclude=${keep}`, keep]);
        const rejectedText = rejectedEmpty.text;
        strictEqual(rejectedEmpty.code, 1, rejectedText);
        ok(rejectedText.includes('No test modules found'), rejectedText);
    });
});

Deno.test('test runner shuffle is deterministic per seed and preserves the file set', () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    deepStrictEqual(shuffleFiles(files, 42), shuffleFiles(files, 42));
    deepStrictEqual(shuffleFiles([], 1), []);
    deepStrictEqual(shuffleFiles(['only'], 1), ['only']);
    for (const seed of [0, 1, 42, 987654321]) {
        const shuffled = shuffleFiles(files, seed);
        deepStrictEqual([...shuffled].sort(), [...files].sort());
        ok(!shuffled.every((file, index) => file === files[index]), `seed ${seed} must move something`);
    }
    ok(shuffleFiles(files, 1).join(',') !== shuffleFiles(files, 2).join(','));
});

Deno.test({ name: 'test runner --no-run discovers files without executing them', timeout: 15000 }, async () => {
    await withTempDir('test-no-run', async (root) => {
        const good = join(root, 'good.test.ts');
        const bad = join(root, 'bad.test.ts');
        await Deno.writeTextFile(good, 'Deno.test("good", () => {});\n');
        await Deno.writeTextFile(bad, 'throw new Error("NO_RUN_STILL_LOADED");\n');

        const output = await runTestCli(['test', '--no-run', root], root);
        const text = output.text;
        strictEqual(output.code, 0, text);
        ok(text.includes('found 2 test modules'), text);
        ok(!text.includes('NO_RUN_STILL_LOADED'), text);

        // An empty set is still an error: --no-run proves discovery, not absence.
        const none = await runTestCli(['test', '--no-run', join(root, 'missing')], root);
        const noneText = none.text;
        strictEqual(none.code, 1, noneText);
        ok(noneText.includes('No test modules found'), noneText);
    });
});

Deno.test({ name: 'test runner --timeout kills a stalled worker ahead of the env fallback', timeout: 15000 }, async () => {
    await withTempDir('test-timeout', async (root) => {
        const stalled = join(root, 'stalled.test.ts');
        await Deno.writeTextFile(stalled, [
            'Deno.test("stalled", async () => {',
            '    await new Promise((resolve) => setTimeout(resolve, 10_000));',
            '});',
        ].join('\n'));

        // The flag must win over CNO_TEST_CHILD_TIMEOUT_MS, not lose to it.
        const output = await runTestCli(['test', '--jobs=1', '--timeout=500', root], root, { CNO_TEST_CHILD_TIMEOUT_MS: '60000' });
        const text = output.text;
        strictEqual(output.code, 1, text);
        ok(text.includes('timed out after 500ms'), text);

        const invalid = await runTestCli(['test', '--timeout=abc', root], root);
        const invalidText = invalid.text;
        strictEqual(invalid.code, 1, invalidText);
        ok(invalidText.includes('--timeout must be a positive integer'), invalidText);

        const bare = await runTestCli(['test', '--timeout', root], root);
        const bareText = bare.text;
        strictEqual(bare.code, 1, bareText);
        ok(bareText.includes('--timeout must be a positive integer'), bareText);
    });
});

Deno.test({ name: 'test runner preserves kernel and command regions in every child', timeout: 15000 }, async () => {
    await withTempDir('test-result-pipe-argv', async (root) => {
        const env = { CTS_CACHE_DIR: join(root, 'cache'), NODE_OPTIONS: '', CNO_TEST_CHILD_TIMEOUT_MS: '5000' };
        const setup = await runTestCli(['setup'], root, env);
        strictEqual(setup.code, 0, setup.text);
        const files = [join(root, 'first.test.ts'), join(root, 'second.test.ts')];
        await Deno.writeTextFile(join(root, 'preload.cjs'), 'globalThis.kernelPreloaded = (globalThis.kernelPreloaded ?? 0) + 1;\n');
        const kernelArgs = ['-C', 'test-condition', '--conditions=second-condition', '--require=./preload.cjs'];
        const scriptArgs = ['--filter=script-value', '--inspect', '--require', 'script-value', '--', ''];
        const source = `
            import process from 'node:process';
            import { deepStrictEqual, strictEqual } from 'node:assert';
            Deno.test('selected', () => {
                if (JSON.stringify(process.execArgv) !== ${JSON.stringify(JSON.stringify(kernelArgs))}) {
                    throw new Error('unexpected execArgv: ' + JSON.stringify(process.execArgv));
                }
                deepStrictEqual(Deno.args, ${JSON.stringify(scriptArgs)});
                deepStrictEqual(process.argv.slice(2), Deno.args);
                strictEqual(globalThis.kernelPreloaded, 1);
                console.log('CHILD_ARGV_PROBE:' + import.meta.url);
            });
            Deno.test('excluded', () => { throw new Error('command filter was lost'); });
        `;
        for (const file of files) await Deno.writeTextFile(file, source);

        const output = await runTestCli([
            ...kernelArgs, 'test', '--concurrency=2', '--filter=/^selected$/',
            '--inspect-wait=127.0.0.1:0', '--conditions=ignored', '--require=missing.cjs',
            ...files, '--', ...scriptArgs,
        ], root, env);
        const text = output.text;
        strictEqual(output.code, 0, text);
        ok(text.includes('concurrency=2'), text);
        ok(!text.includes('Debugger listening'), text);
        strictEqual(text.split(/\r?\n/).filter(line => line.startsWith('CHILD_ARGV_PROBE:')).length, files.length, text);
    });
});
