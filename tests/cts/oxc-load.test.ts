import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { tryLoadOxc, oxcExtPath } from '../../cts/src/oxc.ts';

Deno.test('tryLoadOxc: reuses bootstrap-registered oxc (no re-register fail)', () => {
    const ext = oxcExtPath();
    ok(ext, 'native OXC extension must be discoverable (CTS_EXT_PATH or <exe>/ext)');

    const oxc = tryLoadOxc();
    ok(oxc, 'tryLoadOxc must succeed when oxc is already registered or loadable');

    const source = 'import { answer } from "./answer.ts";\nexport const value = answer;';
    const deps = oxc.scanImports(source, 'fixture.ts');
    deepStrictEqual(deps, ['./answer.ts'], 'native scan returns the source dependency');
    strictEqual(tryLoadOxc(), oxc);
});
