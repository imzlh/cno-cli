import { ok, strictEqual } from 'node:assert';
import { unsafe } from 'bun';

Deno.test('bun: unsafe exports binary decoding and a best-effort memory footprint', () => {
    strictEqual(unsafe.arrayBufferToString(new Uint8Array([65])), 'A');

    const footprint = unsafe.memoryFootprint();
    if (footprint !== undefined) {
        ok(Number.isSafeInteger(footprint));
        ok(footprint >= 0);
    }
});
