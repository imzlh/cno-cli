import { ok, strictEqual, throws } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { unsafe } from 'bun';
import * as bunModule from 'bun';

Deno.test('bun: unsafe.memoryFootprint exposes a best-effort safe byte count', () => {
    strictEqual(Object.hasOwn(bunModule, 'arrayBufferToString'), false);
    strictEqual(unsafe.arrayBufferToString(new Uint8Array([65, 66, 67])), 'ABC');
    strictEqual(unsafe.arrayBufferToString(new Uint8Array([65, 255])), 'A\u00ff');
    strictEqual(unsafe.arrayBufferToString(new Uint16Array([0x0041, 0x03a9])), 'A\u03a9');

    const footprint = unsafe.memoryFootprint();
    if (footprint !== undefined) {
        ok(Number.isSafeInteger(footprint));
        ok(footprint >= 0);
    }

    throws(() => unsafe.arrayBufferToString(new DataView(new ArrayBuffer(1))), {
        name: 'TypeError', message: 'Expected an ArrayBuffer', code: 'ERR_INVALID_ARG_TYPE',
    });

    const foreign = runInNewContext(`(() => {
        const value = new Uint8Array([65, 66]);
        Object.defineProperty(value, 'buffer', { get() { throw new Error('shadowed'); } });
        return value;
    })()`);
    strictEqual(unsafe.arrayBufferToString(foreign), 'AB');

    const detached = new ArrayBuffer(1);
    structuredClone(detached, { transfer: [detached] });
    strictEqual(unsafe.arrayBufferToString(detached), '');
});
