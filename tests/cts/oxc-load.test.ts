import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { tryLoadOxc, oxcExtPath } from '../../cts/src/oxc.ts';

Deno.test('tryLoadOxc: reuses bootstrap-registered oxc (no re-register fail)', () => {
    // cno main always registerExtensions() before CLI code. tryLoadOxc used to
    // call import.meta.register again, catch "already registered", return null,
    // and fall back to Sucrase even though the native extension was registered.
    const ext = oxcExtPath();
    ok(ext, 'native OXC extension must be discoverable (CTS_EXT_PATH or <exe>/ext)');

    const oxc = tryLoadOxc();
    ok(oxc, 'tryLoadOxc must succeed when oxc is already registered or loadable');

    const source = 'import { answer } from "./answer.ts";\nexport const value = answer;';
    const deps = oxc.scanImports(source, 'fixture.ts');
    deepStrictEqual(deps, ['./answer.ts'], 'native scan returns the source dependency');
    // Second load must hit module cache, not re-register.
    strictEqual(tryLoadOxc(), oxc);
});

Deno.test('oxc as ext: re-register is harmless for tryLoadOxc', () => {
    // The old bug: register → throw already registered → return null → Sucrase.
    const path = oxcExtPath();
    ok(path);
    let threw = false;
    try {
        import.meta.register('oxc', path!);
    } catch {
        threw = true;
    }
    // Either first register in process or already registered — both ok.
    const oxc = tryLoadOxc();
    ok(oxc, `tryLoadOxc must work after re-register attempt (threw=${threw})`);
});
