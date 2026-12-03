import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { decodeUtf8 } from '../_helpers/bytes.ts';

const internal = Deno[Deno.internal] as unknown as {
    inspectArgs(args: unknown[]): string;
    pathFromURL(url: URL): string;
};

Deno.test('deno upstream: internal pathFromURL converts file URLs and rejects non-file URLs', () => {
    strictEqual(internal.pathFromURL(new URL('file:///test/directory')), '/test/directory');
    strictEqual(internal.pathFromURL(new URL('file:///space_%20.txt')), '/space_ .txt');
    throws(() => internal.pathFromURL(new URL('https://deno.land/welcome.ts')), TypeError);
});

Deno.test('deno upstream: internal inspectArgs is exposed for test helpers', () => {
    strictEqual(internal.inspectArgs([{ a: 1 }, 'x']), '{ a: 1 } x');
});

Deno.test('deno upstream: selected ESNext collection and typed-array helpers are present', () => {
    const union = new Set([1, 2, 3]).union(new Set([3, 4, 5]));
    deepStrictEqual([...union], [1, 2, 3, 4, 5]);

    const sorted = Float16Array.from([11.25, 2, -22.5, 1]).toSorted((a, b) => a - b);
    deepStrictEqual(Array.from(sorted), [-22.5, 1, 2, 11.25]);
});

Deno.test('deno upstream: noColor follows NO_COLOR only when non-empty', async () => {
    for (const [NO_COLOR, expected] of [['', 'false\n'], ['1', 'true\n']] as const) {
        const output = await new Deno.Command(Deno.execPath(), {
            args: ['eval', 'console.log(Deno.noColor)'],
            env: { NO_COLOR },
        }).output();
        strictEqual(output.success, true);
        strictEqual(decodeUtf8(output.stdout), expected);
    }
});

Deno.test('deno upstream: memory usage respects RSS and heap bounds', () => {
    const usage = Deno.memoryUsage();
    ok(usage.rss >= usage.heapTotal);
    ok(usage.heapTotal >= usage.heapUsed);
});

Deno.test('deno upstream: execPath uid and gid expose public OS values', () => {
    const execPath = Deno.execPath();
    strictEqual(Deno.statSync(execPath).isFile, true);

    if (Deno.build.os === 'windows') {
        strictEqual(Deno.uid(), null);
        strictEqual(Deno.gid(), null);
    } else {
        const uid = Deno.uid();
        const gid = Deno.gid();
        ok(Number.isInteger(uid) && uid >= 0);
        ok(Number.isInteger(gid) && gid >= 0);
    }
});

Deno.test('deno upstream: child process ppid matches parent pid', async () => {
    const child = await new Deno.Command(Deno.execPath(), {
        args: ['eval', 'console.log(Deno.ppid)'],
        env: { NO_COLOR: '1' },
    }).output();
    strictEqual(child.success, true);
    strictEqual(Number(decodeUtf8(child.stdout).trim()), Deno.pid);
});

Deno.test('deno upstream: timer web compatibility edge cases', async () => {
    for (const thisArg of [null, undefined, globalThis]) {
        await new Promise<void>((resolve) => {
            setTimeout.call(thisArg, () => resolve(), 1);
        });
    }

    // Node and Deno accept arbitrary timer receivers, as fake-timer libraries require.
    for (const thisArg of [0, '', true, false, {}, [], 'foo', () => {}, Object.prototype]) {
        const handle = setTimeout.call(thisArg, () => {}, 1);
        clearTimeout(handle);
    }
});
