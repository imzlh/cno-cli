import { ok, strictEqual, throws } from 'node:assert';
import { decodeUtf8 } from '../_helpers/bytes.ts';

const internal = Deno[Deno.internal] as unknown as {
    pathFromURL(url: URL): string;
};

Deno.test('deno upstream: internal pathFromURL converts file URLs and rejects non-file URLs', () => {
    strictEqual(internal.pathFromURL(new URL('file:///test/directory')), '/test/directory');
    strictEqual(internal.pathFromURL(new URL('file:///space_%20.txt')), '/space_ .txt');
    throws(() => internal.pathFromURL(new URL('https://deno.land/welcome.ts')), TypeError);
});

Deno.test('deno upstream: noColor follows NO_COLOR and child ppid matches parent pid', async () => {
    for (const [NO_COLOR, expectedNoColor] of [['', false], ['1', true]] as const) {
        const output = await new Deno.Command(Deno.execPath(), {
            args: ['eval', 'console.log(JSON.stringify({ noColor: Deno.noColor, ppid: Deno.ppid }))'],
            env: { NO_COLOR },
        }).output();
        strictEqual(output.success, true);
        strictEqual(decodeUtf8(output.stdout), `${JSON.stringify({ noColor: expectedNoColor, ppid: Deno.pid })}\n`);
    }
});

Deno.test('deno upstream: uid and gid expose public OS values', () => {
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
