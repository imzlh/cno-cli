import { strictEqual, ok } from 'node:assert';

// ============================================================================
// Web API — MessageChannel / MessagePort
// ============================================================================

Deno.test('webapi: MessagePort postMessage with transfer', async () => {
    const { MessageChannel } = require('node:worker_threads');
    const { port1, port2 } = new MessageChannel();
    const buf = new ArrayBuffer(8);
    new Float64Array(buf)[0] = 99.5;
    const result = await new Promise<any>((resolve) => {
        port1.onmessage = (e) => resolve(e.data);
        port2.postMessage({ buf }, [buf]);
    });
    ok(result.buf instanceof ArrayBuffer);
    strictEqual(new Float64Array(result.buf)[0], 99.5);
    port1.close();
    port2.close();
});
