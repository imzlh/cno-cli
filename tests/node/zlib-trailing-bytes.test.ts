import { rejects, strictEqual, throws } from 'node:assert';
import * as zlib from 'node:zlib';
import { collectOutput } from '../_helpers/node-stream';

const first = zlib.gzipSync('AAA');
const second = zlib.gzipSync('BBB');
const padding = Buffer.from([0, 1, 2, 3]);
const invalid = Buffer.from([1, 2, 3]);

async function gunzipWrites(writes: Buffer[]): Promise<string> {
    const stream = zlib.createGunzip();
    const output = collectOutput(stream);
    let index = 0;
    function writeNext(error?: Error | null): void {
        if (error || stream.destroyed || stream.readableEnded) return;
        if (index === writes.length) stream.end();
        else stream.write(writes[index++], writeNext);
    }
    writeNext();
    return (await output).toString();
}

Deno.test('zlib: only a leading NUL in the trailer stops the gzip member walk', () => {
    for (const decode of [zlib.gunzipSync, zlib.unzipSync]) {
        strictEqual(decode(Buffer.concat([first, second])).toString(), 'AAABBB');
        strictEqual(decode(Buffer.concat([first, padding])).toString(), 'AAA');
        for (const size of [1, 4]) {
            strictEqual(decode(Buffer.concat([first, Buffer.alloc(size), second])).toString(), 'AAA');
        }
        throws(() => decode(Buffer.concat([first, invalid])), { code: 'Z_DATA_ERROR' });
    }
});

Deno.test('zlib: gunzip honors padding across completed writes', async () => {
    strictEqual(await gunzipWrites([first, second]), 'AAABBB');
    strictEqual(await gunzipWrites([first, padding]), 'AAA');
    strictEqual(await gunzipWrites([Buffer.concat([first, Buffer.from([0]), second])]), 'AAA');
    strictEqual(await gunzipWrites([first, Buffer.from([0]), second]), 'AAA');
    strictEqual(await gunzipWrites([first, Buffer.alloc(4), Buffer.alloc(4)]), 'AAA');
    await rejects(gunzipWrites([first, invalid]), { code: 'Z_DATA_ERROR' });
});

Deno.test('zlib: truncated input is still reported, not treated as padding', async () => {
    const truncated = first.subarray(0, -3);
    const header = second.subarray(0, 8);
    throws(() => zlib.gunzipSync(truncated), { code: 'Z_BUF_ERROR' });
    await rejects(gunzipWrites([truncated]), { code: 'Z_BUF_ERROR' });
    strictEqual(zlib.gunzipSync(Buffer.concat([first, Buffer.alloc(2), header])).toString(), 'AAA');
    await rejects(gunzipWrites([first, header]), { code: 'Z_BUF_ERROR' });
});

Deno.test('zlib: a leading NUL is not padding and must still fail', async () => {
    await rejects(gunzipWrites([Buffer.from([0]), first]), { code: 'Z_DATA_ERROR' });
    throws(() => zlib.gunzipSync(Buffer.alloc(16)), { code: 'Z_DATA_ERROR' });
});
