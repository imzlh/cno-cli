import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadTasks, TaskRunner } from '../../src/tasks/index.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { withTaskLock } from '../_helpers/task';

Deno.test('cts task config: discovery merges in order and keeps task provenance', async () => {
    await withTaskLock('task-config', async (root, lock) => {
        const packagePath = joinPaths(root, 'package.json');
        writeFileSync(packagePath, JSON.stringify({
            name: 'task-fixture',
            version: '1.2.3',
            scripts: {
                shared: 'echo package > winner.txt',
                preshared: 'echo pre > lifecycle.txt',
                packageOnly: 'echo "$npm_package_name $npm_package_version" > package.txt',
            },
        }));
        writeFileSync(joinPaths(root, 'deno.json'), JSON.stringify({
            tasks: { shared: 'echo json > winner.txt' },
        }));
        writeFileSync(joinPaths(root, 'deno.jsonc'), `{
            // Last discovered config wins.
            "tasks": { "shared": "echo jsonc > winner.txt" }
        }`);
        const nested = joinPaths(root, 'nested');
        mkdirSync(nested);
        const loaded = loadTasks(nested, lock);
        ok(loaded);
        strictEqual(loaded.configPath, joinPaths(root, 'deno.jsonc'));
        strictEqual(await loaded.runner.run('shared'), 0);
        strictEqual(readFileSync(joinPaths(root, 'winner.txt'), 'utf8').trim(), 'jsonc');
        strictEqual(existsSync(joinPaths(root, 'lifecycle.txt')), false);
        strictEqual(await loaded.runner.run('packageOnly'), 0);
        strictEqual(readFileSync(joinPaths(root, 'package.txt'), 'utf8').trim(), 'task-fixture 1.2.3');

        const explicit = loadTasks(nested, lock, { configPath: packagePath, runCwd: nested });
        ok(explicit);
        strictEqual(explicit.configPath, packagePath);
        strictEqual(await explicit.runner.run('shared'), 0);
        strictEqual(readFileSync(joinPaths(nested, 'winner.txt'), 'utf8').trim(), 'package');
        strictEqual(readFileSync(joinPaths(nested, 'lifecycle.txt'), 'utf8').trim(), 'pre');
    });
});

Deno.test('cts task config: discovery and explicit selection distinguish empty objects from primitive fields', async () => {
    await withTaskLock('task-config', (root, lock) => {
        const parentPath = joinPaths(root, 'deno.json');
        writeFileSync(parentPath, JSON.stringify({ tasks: { parent: 'true' } }));
        for (const [file, field] of [['package.json', 'scripts'], ['deno.json', 'tasks']]) {
            const nested = joinPaths(root, field);
            mkdirSync(nested);
            const configPath = joinPaths(nested, file);
            writeFileSync(configPath, JSON.stringify({ [field]: {} }));
            const loaded = loadTasks(nested, lock);
            ok(loaded);
            strictEqual(loaded.configPath, configPath);
            deepStrictEqual(loaded.runner.matchNames('*'), []);
            strictEqual(loadTasks(nested, lock, { configPath }), null);

            writeFileSync(configPath, JSON.stringify({ [field]: 'ab' }));
            const discovered = loadTasks(nested, lock);
            ok(discovered);
            strictEqual(discovered.configPath, parentPath);
            deepStrictEqual(discovered.runner.matchNames('*'), ['parent']);
            const explicit = loadTasks(nested, lock, { configPath });
            ok(explicit);
            deepStrictEqual(explicit.runner.matchNames('*'), ['0', '1']);
        }
    });
});

Deno.test('cts task config: a malformed override does not discard valid scripts or trigger explicit fallback', async () => {
    await withTaskLock('task-config', (root, lock) => {
        const packagePath = joinPaths(root, 'package.json');
        writeFileSync(packagePath, JSON.stringify({ scripts: { packageOnly: 'true' } }));
        const brokenPath = joinPaths(root, 'deno.json');
        writeFileSync(brokenPath, '{');
        writeFileSync(joinPaths(root, 'deno.jsonc'), 'null');
        const loaded = loadTasks(root, lock);
        ok(loaded);
        strictEqual(loaded.configPath, packagePath);
        deepStrictEqual(loaded.runner.matchNames('*'), ['packageOnly']);
        strictEqual(loadTasks(root, lock, { configPath: brokenPath }), null);
        strictEqual(loadTasks(root, lock, { configPath: joinPaths(root, 'missing.json') }), null);
    });
});

Deno.test('cts task config: task names and lifecycle use only own entries', async () => {
    await withTaskLock('task-config-prototype', async (root, lock) => {
        for (const [file, field] of [['package.json', 'scripts'], ['deno.json', 'tasks']]) {
            const configPath = joinPaths(root, file);
            const definitions = {
                ['__proto__']: file === 'deno.json'
                    ? { command: 'echo deno > result.txt', inherited: 'echo unexpected > inherited.txt' }
                    : 'echo "$npm_lifecycle_event" > result.txt',
                constructor: 'echo constructor > constructor.txt',
            };
            writeFileSync(configPath, JSON.stringify({ [field]: definitions }));
            const loaded = loadTasks(root, lock, { configPath });
            ok(loaded);
            deepStrictEqual(loaded.runner.matchNames('*'), ['__proto__', 'constructor']);
            deepStrictEqual(loaded.runner.matchNames('__proto__'), ['__proto__']);
            for (const name of ['toString', 'inherited']) {
                deepStrictEqual(loaded.runner.matchNames(name), []);
                strictEqual(await loaded.runner.run(name), 1);
            }
            strictEqual(await loaded.runner.run('__proto__'), 0);
            strictEqual(readFileSync(joinPaths(root, 'result.txt'), 'utf8').trim(),
                file === 'deno.json' ? 'deno' : '__proto__');
            strictEqual(await loaded.runner.run('constructor'), 0);
            strictEqual(readFileSync(joinPaths(root, 'constructor.txt'), 'utf8').trim(), 'constructor');
            strictEqual(existsSync(joinPaths(root, 'inherited.txt')), false);
        }

        const tasks = Object.create({ inherited: 'echo unexpected > inherited.txt', prenormal: 'false', postnormal: 'false' });
        tasks.normal = 'true';
        const runner = new TaskRunner(tasks, root, lock, { taskSources: { normal: 'package' } });
        deepStrictEqual(runner.matchNames('inherited'), []);
        strictEqual(await runner.run('inherited'), 1);
        strictEqual(await runner.run('normal'), 0);
        strictEqual(existsSync(joinPaths(root, 'inherited.txt')), false);
    });
});

Deno.test('cts task runner: post failures leave tasks retryable', async () => {
    for (const throwing of [false, true]) {
        await withTaskLock('task-post-retry', async (root, lock) => {
            let ready = false;
            const failure = new Error('post task failed');
            const runner = new TaskRunner({
                prepare: 'echo dependency >> order.txt',
                prefoo: 'echo pre >> order.txt',
                foo: { command: 'echo main >> order.txt', dependencies: ['prepare'] },
                postfoo: {
                    get command(): string {
                        if (ready) return 'echo post >> order.txt';
                        if (throwing) throw failure;
                        return 'false';
                    },
                    dependencies: ['foo'],
                },
                bar: { command: 'echo dependent >> order.txt', dependencies: ['foo'] },
            }, root, lock, { taskSources: { foo: 'package' } });

            for (const name of ['foo', 'foo', 'bar']) {
                if (throwing) await rejects(() => runner.run(name), error => error === failure);
                else strictEqual(await runner.run(name), 1);
            }
            ready = true;
            strictEqual(await runner.run('bar'), 0);
            strictEqual(await runner.run('foo'), 0);
            strictEqual(await runner.run('bar'), 0);
            deepStrictEqual(readFileSync(joinPaths(root, 'order.txt'), 'utf8').trim().split(/\r?\n/),
                ['dependency', 'pre', 'main', 'main', 'main', 'main', 'post', 'dependent']);
        });
    }
});
