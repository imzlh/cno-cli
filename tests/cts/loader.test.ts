import { ok } from 'node:assert';

// cwd is project root. This file: tests/cts/loader.test.ts
// Import base = file directory (tests/cts/), NOT cwd.
// tests/cts/ → ../ → tests/ → ../ → project root → cts/src/resolve/builtins.ts

Deno.test('cts: isBuiltinSpecifier detects node: prefix', async () => {
    const { isBuiltinSpecifier } = await import('../../cts/src/resolve/builtins.ts');
    ok(isBuiltinSpecifier('node:fs'));
    ok(isBuiltinSpecifier('fs'));
    ok(isBuiltinSpecifier('node:ffi'));
    ok(!isBuiltinSpecifier('ffi'));
    ok(!isBuiltinSpecifier('./local'));
});

Deno.test('cts: isBuiltinSpecifier only accepts known builtin subpaths', async () => {
    const { isBuiltinSpecifier } = await import('../../cts/src/resolve/builtins.ts');
    ok(isBuiltinSpecifier('fs/promises'));
    ok(isBuiltinSpecifier('node:stream/web'));
    ok(isBuiltinSpecifier('stream/iter'));
    ok(isBuiltinSpecifier('node:zlib/iter'));
    ok(!isBuiltinSpecifier('string_decoder/'));
    ok(!isBuiltinSpecifier('fs/utils'));
    ok(!isBuiltinSpecifier('node:test/reporters'));
});
