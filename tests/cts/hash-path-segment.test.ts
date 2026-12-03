import { strictEqual } from 'node:assert';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { toPosixPath } from '../../cts/src/utils/path.ts';

// Real "#" directories must survive both filesystem and encoded URL parents.
// Resolver localPath is POSIX internally, including on Windows.
for (const [name, kind, target, entrySource, targetSource] of [
    ['absolute path with "#" directory segment', 'path', 'is-implemented.js',
        'module.exports = require("./is-implemented");\n', 'module.exports = function () { return false; };\n'],
    ['file:// URL with encoded %23 path segment', 'url', 'shim.js',
        'export default 1;\n', 'export default 2;\n'],
] as const) {
    Deno.test(`cts resolve: ${name}`, () => {
        const root = join(tmpdir(), `cts-hash-${kind}-${Date.now()}`);
        const dir = join(root, 'string', '#', 'contains');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'index.js'), entrySource);
        writeFileSync(join(dir, target), targetSource);

        const rt = createLoaderApplication({
            cacheDir: join(root, '.cache'),
            disableLock: true,
            enableCache: false,
            silent: true,
            enableNode: false,
        }, root, { execution: false });
        try {
            const parent = kind === 'url'
                ? `file://${dir.replace(/#/g, '%23')}/index.js`
                : join(dir, 'index.js');
            const info = rt.resolver.resolve(`./${target}`, parent);
            strictEqual(info.localPath, toPosixPath(join(dir, target)));
        } finally {
            rt.cleanup();
            try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });
}
