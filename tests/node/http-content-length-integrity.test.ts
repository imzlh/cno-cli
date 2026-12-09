// Regression: a response with an explicit Content-Length must deliver every byte,
// and must keep the Content-Length the handler set.
//
// The defect: the H1 server opportunistically gzipped any response whose handler
// supplied a Content-Length (the `!chunkedEncoding` term meant only the CL shapes
// were affected). That (a) stripped the handler's Content-Length and (b) fed body
// chunks through a streaming compressor that buffers and returns 0 bytes for the
// first chunks -- and a zero-length chunked frame IS the terminator `0\r\n\r\n`,
// so the peer stopped reading mid-body. express.static hits exactly this shape:
// it sets Content-Length from stat() and pipes a createReadStream, which served a
// truncated JS bundle ("Uncaught SyntaxError: Unexpected end of input").
//
// Both shapes below must match the source bytes by hash. `end(buffer)` is
// deliberately NOT the only case covered: a single terminal write happened to
// survive the bug (one 300KB write forces zlib to emit >0 bytes), so a test that
// only used end(buffer) would have stayed green through the outage.
import { strictEqual } from 'node:assert';
import * as http from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { close, listen } from '../_helpers/http-response';
import { withTempDir } from '../_helpers/temp.ts';

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/**
 * >64KB so the body crosses the read-stream chunk boundary and the compressor's
 * internal buffering threshold, and compressible/varied so a gzip path would
 * really engage rather than pass through.
 */
function makeAsset(): Uint8Array {
    const size = 300_025;
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
        // Printable, repetitive-but-varied: compresses well, and any byte-level
        // shift or truncation changes the hash.
        out[i] = 0x20 + ((i * 7 + (i >> 5)) % 0x5f);
    }
    return out;
}

async function assertAssetResponse(send: (response: http.ServerResponse) => void, size = asset.length): Promise<void> {
    const server = http.createServer((_request, response) => {
        response.writeHead(200, {
            'content-type': 'application/javascript',
            'content-length': String(size),
        });
        send(response);
    });
    const port = await listen(server);
    try {
        const resp = await fetch(`http://127.0.0.1:${port}/index.js`);
        const bytes = new Uint8Array(await resp.arrayBuffer());
        strictEqual(bytes.length, size, 'served byte count must equal the source length');
        strictEqual(sha256(bytes), assetHash, 'served bytes must hash-match the source');
        strictEqual(resp.headers.get('content-length'), String(size), 'Content-Length must survive to the client');
        strictEqual(resp.headers.get('content-encoding'), null, 'server must not auto-compress');
    } finally {
        await close(server);
    }
}

const asset = makeAsset();
const assetHash = sha256(asset);

Deno.test({ name: 'http: Content-Length + pipe() delivers every byte', timeout: 30000 }, () => withTempDir('cl-pipe', async (dir) => {
    const file = join(dir, 'index.js');
    writeFileSync(file, asset);
    // express.static's exact shape: CL from stat(), body from a piped stream.
    await assertAssetResponse((response) => {
        createReadStream(file).pipe(response);
    }, statSync(file).size);
}));

Deno.test({ name: 'http: Content-Length + many write() calls delivers every byte', timeout: 30000 }, async () => {
    const size = asset.length;
    await assertAssetResponse((res) => {
        // Incremental writes: the shape that a single terminal end(buffer) hid.
        const step = Math.ceil(size / 300);
        for (let off = 0; off < size; off += step) {
            res.write(asset.subarray(off, Math.min(off + step, size)));
        }
        res.end();
    });
});

Deno.test({ name: 'http: empty write() must not terminate a Content-Length body', timeout: 30000 }, async () => {
    await assertAssetResponse((res) => {
        // A zero-length chunked frame is the terminator `0\r\n\r\n`; an empty write
        // must be a no-op on the wire, never an end-of-body signal.
        res.write(new Uint8Array(0));
        res.write(asset.subarray(0, 1000));
        res.write(new Uint8Array(0));
        res.write(asset.subarray(1000));
        res.end();
    });
});
