import { deepStrictEqual, notDeepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun:test selects scoped cases and runs hooks in Bun order, including asynchronous suites', timeout: 60000 }, async () => {
    await withTempDir('bun-test-cases', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        await Deno.writeTextFile(join(root, 'bunfig.toml'), '[test]\npreload = ["./matchers.ts"]\n');
        await Deno.writeTextFile(join(root, 'matchers.ts'), `
            import { expect } from 'bun:test';
            expect.extend({
                toHaveValue(received, value) {
                    return { pass: this.equals(received.value, value), message: () => 'wrong value' };
                },
            });
        `);
        await Deno.writeTextFile(join(root, 'cases.test.ts'), `
            import { test, it, describe, beforeAll, afterAll, beforeEach, afterEach, onTestFinished, expect } from 'bun:test';
            if (typeof jest !== 'undefined' || 'test' in globalThis) throw new Error('leaked test globals');
            const events = [];
            beforeAll(() => {
                expect.assertions(1);
                onTestFinished(() => expect(events.at(-1)).toBe('start'));
                events.push('start');
            });
            afterAll(() => console.log('BUN_EVENTS:' + JSON.stringify({ events })));
            beforeEach(() => events.push('outer before'));
            afterEach(() => events.push('outer after'));
            test('excluded', () => expect.unreachable());
            describe.only('math', async () => {
                await Promise.resolve();
                beforeAll(() => events.push('enter'));
                beforeEach(() => events.push('inner before'));
                afterEach(() => events.push('inner after 1'));
                afterEach(() => events.push('inner after 2'));
                afterAll(() => {
                    expect.assertions(1);
                    expect(events.at(-1)).toBe('finished');
                    onTestFinished(() => events.push('leave'));
                });
                it.each([{ meta: { name: 'one' }, value: 1 }, { meta: { name: 'two' }, value: 2 }])('row $meta.name', async row => {
                    events.push(row.meta.name);
                    onTestFinished(() => events.push('finished'));
                    expect(test).toBe(it);
                    expect(row).not.toHaveValue(0);
                    expect([row]).toEqual([expect.toHaveValue(row.value)]);
                    await expect(Promise.resolve(row)).resolves.toMatchObject({ value: expect.any(Number) });
                });
                test.skip('disabled', () => expect.unreachable());
                test.todo('pending');
            });
            test.only('last', done => { events.push('done'); queueMicrotask(done); });
        `);
        const run = (...args: string[]) => runCno(['bun', 'test', ...args, './cases.test.ts'], root, cache);
        const row = (name: string) => ['outer before', 'inner before', name, 'inner after 1', 'inner after 2', 'outer after', 'finished'];
        const all = await run();
        strictEqual(all.code, 0, outputOf(all));
        deepStrictEqual(jsonLine(all, 'BUN_EVENTS:').events, [
            'start', 'enter', ...row('one'), ...row('two'), 'leave', 'outer before', 'done', 'outer after',
        ]);
        const selected = await run('-t', '^math row two$');
        strictEqual(selected.code, 0, outputOf(selected));
        deepStrictEqual(jsonLine(selected, 'BUN_EVENTS:').events, ['start', 'enter', ...row('two'), 'leave']);
    });
});

Deno.test({ name: 'bun:test replays seeded shuffles without splitting suite hooks', timeout: 60000 }, async () => {
    await withTempDir('bun-test-shuffle', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const file = './shuffle.spec.ts';
        await Deno.writeTextFile(join(root, file), `
            const events = [];
            let active;
            afterAll(() => console.log('SHUFFLE:' + JSON.stringify({ events })));
            describe.each(['a', 'b'])('suite %s', suite => {
                beforeAll(() => {
                    expect(active).toBeUndefined();
                    active = suite;
                    events.push('enter ' + suite);
                });
                afterAll(() => {
                    events.push('leave ' + suite);
                    active = undefined;
                });
                test.each([1, 2, 3, 4, 5, 6, 7, 8])('row %i', index => {
                    expect(active).toBe(suite);
                    events.push(suite + index);
                });
            });
        `);
        const run = async (...args: string[]) => {
            const result = await runCno([...args, file], root, cache);
            strictEqual(result.code, 0, outputOf(result));
            const { events } = jsonLine(result, 'SHUFFLE:');
            ok(Array.isArray(events));
            const expected = ['a', 'b'].flatMap(suite => [
                `enter ${suite}`, `leave ${suite}`, ...Array.from({ length: 8 }, (_, index) => suite + (index + 1)),
            ]);
            deepStrictEqual([...events].sort(), expected.sort());
            return events;
        };
        const shuffled = await run('bun', 'test', '--seed=17');
        deepStrictEqual(await run('test', '--bun', '--seed=17'), shuffled);
        notDeepStrictEqual(await run('bun', 'test', '--seed=18'), shuffled);
    });
});

Deno.test({ name: 'bun:test focuses each suite independently, reruns fresh files and preserves root hooks', timeout: 60000 }, async () => {
    await withTempDir('bun-test-focus', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const file = './focus.spec.ts';
        const run = (...args: string[]) => runCno(['bun', 'test', file, ...args], root, cache);
        await Deno.writeTextFile(join(root, file), `
            const events = [];
            beforeAll(() => events.push('start'));
            afterAll(() => console.log('FOCUS:' + JSON.stringify(events)));
            test('not focused', () => expect.unreachable());
            describe.only('first', () => {
                beforeAll(() => events.push('enter'));
                afterAll(() => events.push('leave'));
                test('not selected', () => expect.unreachable());
                describe('inner', () => {
                    test.only('selected', () => {
                        expect.assertions(2);
                        expect('expect' in globalThis).toBeFalse();
                        expect(typeof mock).toBe('undefined');
                        expectTypeOf(() => 1).returns.not.toBeString();
                        events.push('selected');
                    });
                    test('also excluded', () => expect.unreachable());
                });
            });
            describe.only('second', () => {
                test('repeat', { repeats: 1 }, () => events.push('repeat'));
                it('last', () => events.push('last'));
            });
        `);
        const repeated = await run('--rerun-each=2');
        strictEqual(repeated.code, 0, outputOf(repeated));
        const perFile = ['start', 'enter', 'selected', 'leave', 'repeat', 'repeat', 'last'];
        const records = repeated.stdout.split(/\r?\n/).filter(line => line.startsWith('FOCUS:'));
        deepStrictEqual(records.map(line => JSON.parse(line.slice('FOCUS:'.length))), [perFile, perFile]);
        await Deno.writeTextFile(join(root, file), `
            const events = [];
            beforeAll(() => events.push('start'));
            afterAll(() => console.log('ONLY:' + JSON.stringify({ events })));
            describe('skipped', () => {
                beforeAll(() => expect.unreachable());
                test('not focused', () => expect.unreachable());
            });
        `);
        const noFocus = await run('--only');
        strictEqual(noFocus.code, 0, outputOf(noFocus));
        deepStrictEqual(jsonLine(noFocus, 'ONLY:').events, ['start']);
    });
});

Deno.test({ name: 'bun:test shares the cno runner without leaking globals, and restores mocks after use', timeout: 60000 }, async () => {
    await withTempDir('bun-test-expect', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const file = './assertions.test.ts';
        await Deno.writeTextFile(join(root, file), `
            import { expect, mock, spyOn, test } from 'bun:test';
            const target = Object.create({ read(key) { return this.id + key; } });
            target.id = 4;
            test('check', async () => {
                expect.assertions(19);
                expect('expect' in globalThis).toBeFalse();
                expect(require('bun:test').test).toBe(test);
                const read = spyOn(target, 'read').mockReturnValueOnce(0);
                expect(target.read(5)).toBe(0);
                expect(target.read(6)).toBe(10);
                expect(read).toHaveBeenNthCalledWith(2, 6);
                expect(read).toHaveReturnedWith(10);
                expect(read).toHaveNthReturnedWith(1, 0);
                expect(read).lastReturnedWith(10);
                const id = spyOn(target, 'id').mockReturnValue(7);
                expect(target.read(6)).toBe(13);
                expect(id).toBeCalledTimes(1);
                mock.restore();
                expect(Object.hasOwn(target, 'read')).toBeTrue();
                expect(target.read(6)).toBe(10);
                expect(target).toContainAllKeys(['id', 'read']);
                expect(target).toContainValues([4, expect.any(Function)]);
                const run = mock().mockResolvedValueOnce({ ok: true }).mockRejectedValue(new TypeError('broken'));
                await expect(run('first')).resolves.toHaveProperty('ok', true);
                await expect(run('second')).rejects.toThrow(/broken/);
                expect(run).toHaveBeenCalledTimes(2);
                expect(run.mock.calls).toEqual([['first'], ['second']]);
                mock.clearAllMocks();
                expect(run).not.toHaveBeenCalled();
                console.log('MOCK_OK');
            });
            Deno.test('ordinary', () => console.log('DENO_OK'));
        `);
        const result = await runCno(['test', '--no-oxc', file], root, cache);
        strictEqual(result.code, 0, outputOf(result));
        ok(result.stdout.includes('MOCK_OK') && result.stdout.includes('DENO_OK'), outputOf(result));
        const outside = await runCno(['run', file], root, cache);
        ok(outside.code !== 0 && outputOf(outside).includes('outside of the test runner'), outputOf(outside));
    });
});

Deno.test({ name: 'bun:test forwards retry, todo, timeout and matcher failures to the parent process', timeout: 60000 }, async () => {
    await withTempDir('bun-test-failures', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const file = './states.test.ts';
        const run = (...args: string[]) => runCno(['bun', 'test', ...args, file], root, cache);
        await Deno.writeTextFile(join(root, file), `
            import { afterAll, afterEach, beforeEach, describe, expect, onTestFinished, test } from 'bun:test';
            const events = [];
            describe('retry', () => {
                let attempts = 0;
                beforeEach(() => events.push('start'));
                afterEach(() => events.push('end'));
                test('flaky', () => {
                    onTestFinished(() => events.push('finished'));
                    expect(++attempts).toBe(2);
                });
                test.failing('known bug', () => {
                    onTestFinished(() => { throw new Error('cleanup diagnostic'); });
                    throw new Error('known failure');
                });
            });
            test.todo('unexpectedly fixed', () => events.push('todo'));
            test.failing('unexpectedly fixed', () => events.push('failing'));
            test('unexpectedly missing', () => { events.push('missing'); expect.hasAssertions(); });
            test('stop repeating', { repeats: 2, retry: 0 }, () => {
                events.push('repeat');
                throw new Error('repeat failed');
            });
            afterAll(() => console.log('ATTEMPTS:' + JSON.stringify({ events })));
        `);
        const retry = await run('--retry=1', '-t', '^retry ');
        strictEqual(retry.code, 0, outputOf(retry));
        deepStrictEqual(jsonLine(retry, 'ATTEMPTS:').events, ['start', 'end', 'finished', 'start', 'end', 'finished', 'start', 'end']);
        ok(outputOf(retry).includes('cleanup diagnostic') && !outputOf(retry).includes('known failure'), outputOf(retry));
        const terminal = await run('--todo', '--retry=1', '-t', '^(unexpectedly|stop)');
        strictEqual(terminal.code, 1, outputOf(terminal));
        deepStrictEqual(jsonLine(terminal, 'ATTEMPTS:').events, ['todo', 'failing', 'missing', 'repeat']);
        for (const text of ['marked as todo', 'marked as failing', 'Expected at least one assertion', 'repeat failed']) {
            ok(outputOf(terminal).includes(text), outputOf(terminal));
        }
        await Deno.writeTextFile(join(root, file), `
            import { afterEach, afterAll, describe, expect, onTestFinished, test } from 'bun:test';
            let cleanups = 0;
            afterEach(() => cleanups++);
            afterAll(() => console.log('CLEANUPS:' + cleanups));
            test('stuck', async () => await new Promise(() => {}));
            test('blocked', () => Bun.sleepSync(20), 5);
            test.failing('unexpected timeout', () => new Promise(() => {}), 5);
            test.failing('cleanup timeout', () => {
                onTestFinished(() => new Promise(() => {}), 5);
                throw new Error('known failure');
            });
            test('wrong', () => {
                const delayed = new Promise(resolve => setTimeout(() => resolve(3), 1));
                expect(delayed).resolves.not.toBe(3);
            });
            test('missing', () => expect.hasAssertions());
            describe('cleanup', () => {
                afterEach(() => { throw new Error('cleanup failed'); });
                afterEach(() => cleanups++);
                afterAll(() => console.log('TEARDOWN_OK'));
                test('nested', () => onTestFinished(() => cleanups++));
            });
        `);
        const failed = await run('--timeout=30');
        ok(failed.code !== 0, outputOf(failed));
        for (const text of [
            'stuck timed out after 30ms', 'blocked timed out after 5ms', 'unexpected timeout timed out after 5ms',
            'onTestFinished timed out after 5ms', 'not.toBe', 'Expected at least one assertion', 'cleanup failed', 'TEARDOWN_OK', 'CLEANUPS:6',
        ]) {
            ok(outputOf(failed).includes(text), outputOf(failed));
        }
    });
});
