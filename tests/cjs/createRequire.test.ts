import { ok } from 'node:assert';

// ============================================================================
// CJS ↔ ESM interop — require of ESM, import of CJS, createRequire
// cno runtime does NOT define __dirname in ESM scope — verify that first.
// ============================================================================

Deno.test('cjs: __dirname is undefined in ESM scope', () => {
    // cno runs test files as ESM, so __dirname is not injected.
    // This is a deliberate difference from Node.js — document it.
    ok(typeof __dirname === 'undefined');
});

Deno.test('cjs: createRequire(import.meta.url) loads builtins through require', () => {
    const { createRequire } = require('node:module');
    const req = createRequire(import.meta.url);
    const assert = req('node:assert');
    assert.strictEqual(assert.ok, ok);
});
