import { strictEqual } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLoaderApplication } from '../../src/loader/application.ts';
import { toPosixPath } from '../../cts/src/utils/path.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('path alias /* must not remap existing absolute paths', () => withTempDir('alias-abs', root => {
    mkdirSync(join(root, 'public'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'entry.ts'), 'export const x = 1;\n');

    const rt = createLoaderApplication({
        cacheDir: join(root, '.cache'),
        disableLock: true,
        enableCache: false,
        silent: true,
        enableNode: false,
        pathAliases: { '/*': [join(root, 'public') + '/*', join(root, '') + '/*'] },
        baseUrl: root,
    }, root, { execution: false });
    try {
        const abs = join(root, 'src', 'entry.ts');
        const info = rt.resolver.resolve(abs, join(root, '<entry>'));
        strictEqual(info.localPath, toPosixPath(abs));
    } finally {
        rt.cleanup();
    }
}));
