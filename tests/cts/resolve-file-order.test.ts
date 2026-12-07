import { strictEqual, throws } from 'node:assert';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import { clearResolveCache, resolveFile } from '../../cts/src/utils/io.ts';
import { clearPkgCache, resolvePackagePath } from '../../cts/src/resolve/pkg.ts';
import { toPosixPath } from '../../cts/src/utils/path.ts';
import { createConfig } from '../../cts/src/config.ts';
import { ModuleResolver } from '../../cts/src/resolve/index.ts';

function tree(root: string, files: Record<string, string>): void {
    for (const [rel, body] of Object.entries(files)) {
        const p = join(root, rel);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, body);
    }
}

function withResolveTree(prefix: string, files: Record<string, string>, test: (root: string) => void): void {
    const root = makePosixTempDir(prefix);
    try {
        tree(root, files);
        clearResolveCache();
        test(root);
    } finally {
        clearResolveCache();
        rmSync(root, { recursive: true, force: true });
    }
}

// Node's LOAD_AS_FILE completes before LOAD_AS_DIRECTORY. Verified against
// `node -e "require.resolve('./x')"` on the same fixture shape: Node picks
// x.js, not x/index.js.
Deno.test('cts resolveFile: a real file beats a same-named directory index', () => {
    withResolveTree('resolve-file-order', {
        'x.js': 'module.exports = "FILE";\n',
        'x/index.js': 'module.exports = "DIR";\n',
    }, root => {
        strictEqual(resolveFile(toPosixPath(join(root, 'x'))), toPosixPath(join(root, 'x.js')));
    });
});

Deno.test('cts resolveFile: extension order is honored among files', () => {
    // EXTS order is ['.ts', '.tsx', '.js', ...] — .ts must win over .js.
    withResolveTree('resolve-file-extorder', {
        'y.ts': 'export const v = 1;\n',
        'y.js': 'module.exports = 1;\n',
    }, root => {
        strictEqual(resolveFile(toPosixPath(join(root, 'y'))), toPosixPath(join(root, 'y.ts')));
    });
});

Deno.test('cts resolveFile: extension and directory-main caches remain isolated', () => {
    withResolveTree('resolve-file-cache-exts', {
        'entry.ts': 'export const value = 1;\n',
        'entry.js': 'module.exports = 1;\n',
        'directory/package.json': '{"main":"./chosen"}',
        'directory/chosen.js': 'module.exports = 1;\n',
        'directory/chosen.ts': 'export const value = 2;\n',
        'directory/index.js': 'module.exports = 0;\n',
        'main-only/package.json': '{"main":"./chosen.js"}',
        'main-only/chosen.js': 'module.exports = 1;\n',
        'invalid/package.json': '{"main":',
        'invalid/index.js': 'module.exports = 0;\n',
    }, root => {
        const base = toPosixPath(join(root, 'entry'));
        strictEqual(resolveFile(base), `${base}.ts`);
        strictEqual(resolveFile(base, ['.js']), `${base}.js`);

        clearResolveCache();
        strictEqual(resolveFile(base, ['.js']), `${base}.js`);
        strictEqual(resolveFile(base), `${base}.ts`);

        const directory = toPosixPath(join(root, 'directory'));
        const mainOnly = toPosixPath(join(root, 'main-only'));
        const invalid = toPosixPath(join(root, 'invalid'));
        strictEqual(resolveFile(directory), `${directory}/index.js`);
        strictEqual(resolvePackagePath(directory), `${directory}/chosen.js`);
        strictEqual(resolvePackagePath(directory, ['.ts', '.js']), `${directory}/chosen.ts`);
        strictEqual(resolveFile(directory), `${directory}/index.js`);
        throws(() => resolveFile(mainOnly), /Cannot resolve/);
        strictEqual(resolvePackagePath(mainOnly), `${mainOnly}/chosen.js`);
        for (let attempt = 0; attempt < 2; attempt++) {
            throws(() => resolvePackagePath(invalid), { code: 'ERR_INVALID_PACKAGE_CONFIG' });
        }
        writeFileSync(join(directory, 'package.json'), '{"main":"./next.js"}');
        clearPkgCache();
        strictEqual(resolvePackagePath(directory), `${directory}/index.js`);
        writeFileSync(join(directory, 'next.js'), 'module.exports = 3;\n');
        clearPkgCache();
        strictEqual(resolvePackagePath(directory), `${directory}/next.js`);
    });
});

Deno.test('cts resolveFile: custom extension misses do not poison default resolution', () => {
    withResolveTree('resolve-file-cache-negative-exts', { 'entry.ts': 'export const value = 1;\n' }, root => {
        const base = toPosixPath(join(root, 'entry'));
        throws(() => resolveFile(base, ['.js']), /Cannot resolve/);
        strictEqual(resolveFile(base), `${base}.ts`);
    });
});

Deno.test('cts resolveFile: directory index still resolves when no file matches', () => {
    withResolveTree('resolve-file-dironly', { 'z/index.js': 'module.exports = "DIR";\n' }, root => {
        strictEqual(resolveFile(toPosixPath(join(root, 'z'))), toPosixPath(join(root, 'z/index.js')));
    });
});

// `foo.js` as a DIRECTORY name with an index inside (es5-ext and friends ship
// dirs whose names carry extensions). The extension loop must still find it.
Deno.test('cts resolveFile: extension-named directory index resolves', () => {
    withResolveTree('resolve-file-extdir', { 'w.js/index.js': 'module.exports = "EXTDIR";\n' }, root => {
        strictEqual(resolveFile(toPosixPath(join(root, 'w'))), toPosixPath(join(root, 'w.js/index.js')));
    });
});

Deno.test('cts resolveFile: unresolvable base still throws', () => {
    withResolveTree('resolve-file-miss', {}, root => {
        throws(() => resolveFile(toPosixPath(join(root, 'nope'))), /Cannot resolve/);
    });
});

Deno.test('cts resolver: local ESM paths reject encoded separators and dot traversal', () => {
    const root = makePosixTempDir('resolve-encoded-path');
    const entry = toPosixPath(join(root, 'entry.mjs'));
    let resolver: ModuleResolver | null = null;
    try {
        tree(root, {
            'entry.mjs': 'export {}\n',
            'dir/secret.mjs': 'export const value = 1\n',
            'outside.mjs': 'export const value = 2\n',
            'with space.mjs': 'export const value = 3\n',
            'literal%name.mjs': 'export const value = 4\n',
        });
        resolver = new ModuleResolver(createConfig({
            cacheDir: toPosixPath(join(root, 'cache')),
            disableLock: true,
        }), root, true);

        for (const spec of ['./dir%2Fsecret.mjs', './dir%5Csecret.mjs', './%2e%2e/outside.mjs']) {
            let caught: unknown;
            try {
                resolver.resolve(spec, entry);
            } catch (e) {
                caught = e;
            }
            strictEqual((caught as { code?: string } | undefined)?.code,
                'ERR_INVALID_MODULE_SPECIFIER', `must reject ${spec}`);
        }

        strictEqual(resolver.resolve('./with%20space.mjs', entry).localPath,
            toPosixPath(join(root, 'with space.mjs')),
            'encoded spaces remain valid local URL paths');
        strictEqual(resolver.resolve('./literal%name.mjs', entry).localPath,
            toPosixPath(join(root, 'literal%name.mjs')),
            'a literal percent filename still wins when decoding is invalid');
    } finally {
        resolver?.close();
        clearResolveCache();
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('cts resolver: explicit local extensions follow Bun source fallbacks', () => {
    const root = makePosixTempDir('resolve-explicit-extension');
    const entry = toPosixPath(join(root, 'entry.mjs'));
    let resolver: ModuleResolver | null = null;
    try {
        tree(root, {
            'entry.mjs': 'export {}\n',
            'typed.ts': 'export const value = 1\n',
            'view.tsx': 'export const value = 3\n',
            'preferred.js': 'export const value = 4\n',
            'preferred.ts': 'export const value = 5\n',
            'preferred.tsx': 'export const value = 6\n',
            'both.ts': 'export const value = 7\n',
            'both.tsx': 'export const value = 8\n',
            'module.mts': 'export const value = 6\n',
            'legacy.cts': 'export const value = 7\n',
            'preferred.mjs': 'export const value = 8\n',
            'preferred.mts': 'export const value = 9\n',
            'preferred.cjs': 'module.exports = 10\n',
            'preferred.cts': 'module.exports = 11\n',
            'node_modules/pkg/package.json': '{"name":"pkg","version":"1.0.0"}\n',
            'node_modules/pkg/entry.mts': 'export const value = 8\n',
            'node_modules/pkg/script.ts': 'export const value = 9\n',
            'node_modules/pkg/view.tsx': 'export const value = 10\n',
            'node_modules/pkg/legacy.cts': 'export const value = 11\n',
        });
        resolver = new ModuleResolver(createConfig({
            cacheDir: toPosixPath(join(root, 'cache')),
            disableLock: true,
        }), root, true);

        strictEqual(resolver.resolve('./typed.js', entry).localPath, toPosixPath(join(root, 'typed.ts')));
        strictEqual(resolver.resolve('./view.js', entry).localPath, toPosixPath(join(root, 'view.tsx')));
        strictEqual(resolver.resolve('./view.jsx', entry).localPath, toPosixPath(join(root, 'view.tsx')));
        strictEqual(resolver.resolve('./preferred.js', entry).localPath, toPosixPath(join(root, 'preferred.js')));
        strictEqual(resolver.resolve('./preferred.jsx', entry).localPath, toPosixPath(join(root, 'preferred.ts')));
        strictEqual(resolver.resolve('./both.js', entry).localPath, toPosixPath(join(root, 'both.ts')));
        strictEqual(resolver.resolve('./both.jsx', entry).localPath, toPosixPath(join(root, 'both.ts')));
        strictEqual(resolver.resolve('./module.mjs', entry).localPath, toPosixPath(join(root, 'module.mts')));
        strictEqual(resolver.resolve('./legacy.cjs', entry).localPath, toPosixPath(join(root, 'legacy.cts')));
        strictEqual(resolver.resolve('./preferred.mjs', entry).localPath, toPosixPath(join(root, 'preferred.mjs')));
        strictEqual(resolver.resolve('./preferred.cjs', entry).localPath, toPosixPath(join(root, 'preferred.cjs')));
        strictEqual(resolver.resolve('./node_modules/pkg/script.js', entry).localPath,
            toPosixPath(join(root, 'node_modules/pkg/script.ts')));
        strictEqual(resolver.resolve('./node_modules/pkg/view.jsx', entry).localPath,
            toPosixPath(join(root, 'node_modules/pkg/view.tsx')));
        throws(() => resolver?.resolve('./node_modules/pkg/entry.mjs', entry), /Cannot resolve/);
        throws(() => resolver?.resolve('./node_modules/pkg/legacy.cjs', entry), /Cannot resolve/);
    } finally {
        resolver?.close();
        clearResolveCache();
        rmSync(root, { recursive: true, force: true });
    }
});
