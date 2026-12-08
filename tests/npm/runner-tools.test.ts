import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { runCno } from '../_helpers/npm-cli';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'uvu bin: runs a directory test suite', timeout: 60000 }, async () => {
    await import('npm:uvu');
    await withTempDir('uvu', async (dir) => {
        const testDir = join(dir, 'test');
        await Deno.mkdir(testDir);
        await Deno.writeTextFile(join(testDir, 'basic.mjs'), [
            'import { test } from "uvu";',
            'import * as assert from "uvu/assert";',
            'test("adds", () => assert.is(1 + 1, 2));',
            'test.run();',
        ].join('\n'));

        const result = await runCno(['exec', 'uvu', '--', 'test'], { cwd: dir, cacheFlag: true });
        strictEqual(result.code, 0, result.stderr);
        ok(result.stdout.includes('Passed:    1'), result.stdout);
    });
});

Deno.test({ name: 'tape bin: runs a CommonJS test file', timeout: 60000 }, async () => {
    await import('npm:tape');
    await withTempDir('tape', async (dir) => {
        await Deno.writeTextFile(join(dir, 'test.cjs'), [
            'const test = require("tape");',
            'test("adds", (t) => { t.equal(1 + 1, 2); t.end(); });',
        ].join('\n'));

        const result = await runCno(['exec', 'tape', '--', 'test.cjs'], { cwd: dir, cacheFlag: true });
        strictEqual(result.code, 0, result.stderr);
        ok(result.stdout.includes('ok 1 should be strictly equal') || result.stdout.includes('# pass  1'), result.stdout);
    });
});

Deno.test({ name: 'mocha bin: runs a CommonJS test file', timeout: 60000 }, async () => {
    await import('npm:mocha');
    await withTempDir('mocha', async (dir) => {
        await Deno.writeTextFile(join(dir, 'test.cjs'), [
            'const assert = require("node:assert");',
            'describe("adds", function () {',
            '  it("works", function () { assert.equal(1 + 1, 2); });',
            '});',
        ].join('\n'));

        const result = await runCno(['exec', 'mocha', '--', 'test.cjs'], { cwd: dir, cacheFlag: true });
        strictEqual(result.code, 0, result.stderr);
        ok(result.stdout.includes('1 passing'), result.stdout);
    });
});
