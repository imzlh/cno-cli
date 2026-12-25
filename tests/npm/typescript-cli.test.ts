import { ok, strictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runCno } from '../_helpers/npm-cli';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'typescript bin: cno exec resolves tsc and forwards compiler options', timeout: 210000 }, async () => {
    const tsc = 'npm:typescript@6.0.3/tsc';
    await withTempDir('tsc', async (dir) => {
        const source = join(dir, 'index.ts');
        // BigInt requires an ES2020+ target, so this fails if --target is not
        // forwarded. --listFiles proves tsc ran; --noEmit is checked below.
        await Deno.writeTextFile(source, 'const value: bigint = 1n;\n');

        // Compile through the pinned package bin and check both resolution and
        // forwarding of compiler flags.
        const result = await runCno(
            ['exec', tsc, '--noEmit', '--ignoreConfig', '--target', 'es2022', '--lib', 'es2022', '--listFiles', source],
            { cwd: dir, cacheFlag: true, timeoutMs: 180000 },
        );
        strictEqual(result.code, 0, `tsc compile failed or timed out: ${result.stderr || result.stdout}`);
        const output = `${result.stdout}\n${result.stderr}`;
        const normalize = (value: string) => Deno.build.os === 'windows'
            ? value.replaceAll('\\', '/').toLowerCase()
            : value;
        ok(
            normalize(output).includes(normalize(source)),
            `tsc did not report compiling ${source}; output tail:\n${output.slice(-4096)}`,
        );
        strictEqual(existsSync(join(dir, 'index.js')), false, 'tsc --noEmit must not emit JavaScript');
    });
});
