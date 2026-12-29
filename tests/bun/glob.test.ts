import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { join } from 'node:path';
import { Glob, type GlobScanOptions } from '../../cno/src/bun/glob/index.ts';
import { withTempDir } from '../_helpers/temp.ts';

const sorted = (values: Iterable<string>): string[] => [...values].sort();

async function scanBoth(pattern: string, options: Parameters<Glob['scan']>[0], expected: string[]): Promise<void> {
    const glob = new Glob(pattern);
    deepStrictEqual(sorted(glob.scanSync(options)), sorted(expected), `sync ${pattern}`);
    const actual: string[] = [];
    for await (const path of glob.scan(options)) actual.push(path);
    deepStrictEqual(sorted(actual), sorted(expected), `async ${pattern}`);
}

Deno.test('bun Glob: lexical matching, escaped separators and validation', () => {
    const cases: Array<[string, string, boolean]> = [
        ['*.ts', 'a.ts', true], ['*.ts', 'dir/a.ts', false],
        ['**/*.ts', 'a.ts', true], ['**/*.ts', 'dir/a.ts', true],
        ['a/?[0-9].ts', 'a/x2.ts', true], ['a/?[!0-9].ts', 'a/x2.ts', false],
        ['{src,test}/**/*.{ts,js}', 'src/a.ts', true],
        ['**/*', 'a/', false], ['**/*', 'a', true], ['**/*', 'a/b', true],
        ['file{01..03}.ts', 'file02.ts', true], ['{a..e..2}', 'c', true],
        ['file{03..01}.ts', 'file02.ts', true], ['{-03..-01}', '-02', true],
        ['{1..5..-2}', '3', true], ['{5..1..2}', '3', true],
        ['{e..a..2}', 'c', true], ['{a..e..-2}', 'c', true],
        ['{😀..😄..2}', '😂', true],
        ['{1..3..0}', '2', false], ['{a..c..0}', 'b', false],
        ['{1..3..invalid}', '2', false], ['{a..c..invalid}', 'b', false],
        ['{9007199254740992..9007199254740994}', '9007199254740992', false],
        ['{a}', 'a', true], ['{}', '', true],
        ['@(foo|bar).ts', 'bar.ts', true], ['+(a|b).ts', 'abba.ts', true],
        ['?(a).ts', '.ts', true], ['*(a|b).ts', 'abab.ts', true],
        ['!(foo).ts', 'bar.ts', true], ['!(foo).ts', 'foo.ts', false],
        ['!(a)!(b).ts', 'b.ts', true], ['!(a)!(b).ts', 'a.ts', false],
        ['*!(b).ts', 'b.ts', true], ['!(a)?', 'ab', false],
        ['!(!(a)).ts', 'a.ts', true], ['!(!(a)).ts', 'a.ts.ts', false],
        ['a/**/**', 'a', false], ['*/**', 'a/', true], ['*/**', 'a', false],
        ['!(a)[!b]', '/', true], ['!([\\d]).ts', 'd.ts', false],
        ['+(!(a)).ts', 'ab.ts', false], ['*(!(a)).ts', 'ab.ts', false],
        ['+(!(a)).ts', 'aa.ts', true], ['+(!(a)).ts', 'aaa.ts', false],
        ['?', '😀', true], ['[😀]', '😀', true],
        ['!(?)', '😀', false], ['!([😀])', '😀', false],
        ['file\\*.ts', 'file*.ts', true], ['file\\?.ts', 'file1.ts', false],
        ['!*.ts', 'a.js', true], ['!*.ts', 'a.ts', false],
        ['*.ts', '.hidden.ts', true], ['./*.ts', './a.ts', true],
        ['[\\d].ts', 'd.ts', true], ['[\\d].ts', '1.ts', false],
        ['[\\s]', 's', true], ['[\\s]', ' ', false],
        ['[\\]]', ']', true], ['[a\\-z]', '-', true],
        ['[z-a]', '[z-a]', false], ['**/', '', true],
        ['a\\/b', 'a/b', true],
        ['\\/a', '/a', true],
        ['a\\/', 'a/', true],
        ['a\\//b', 'a//b', true],
        ['a\\/\\/b', 'a//b', true],
        ['a\\\\/b', 'a/b', false],
        ['a\\\\/b', 'a\\/b', true],
        ['a\\\\\\/b', 'a\\/b', true],
        ['a\\/*', 'a/.hidden', true],
        ['a\\/.*', 'a/.hidden', true],
        ['a\\/**', 'a', false],
        ['a\\/**', 'a/', true],
        ['**\\/a', 'a', false],
        ['**\\/a', 'x/a', true],
        ['**\\/a', 'x/y/a', false],
        ['a/**\\/b', 'a/b', false],
        ['a/**\\/b', 'a/x/b', true],
        ['a/**\\/b', 'a/x/y/b', false],
        ['a\\/{b,c}', 'a/b', true],
        ['a\\/{b,c}', 'a/c', true],
        ['{a,b}\\/c', 'b/c', true],
    ];
    for (const [pattern, value, expected] of cases) {
        strictEqual(new Glob(pattern).match(value), expected, `${pattern} / ${value}`);
    }
    strictEqual(new Glob('!(a)'.repeat(40) + '.ts').match('b.ts'), true);
    strictEqual(new Glob('*a'.repeat(40) + 'b').match('a'.repeat(80)), false);
    throws(() => new Glob(1 as unknown as string), TypeError);
    throws(() => new Glob('*').match(null as unknown as string), TypeError);
    throws(() => new Glob(new Proxy(new String('*.ts'), {}) as unknown as string), TypeError);
});

Deno.test('bun Glob: character classes can match path separators', () => {
    const cases: Array<[string, string, boolean]> = [
        ['[!a].txt', '/.txt', true],
        ['[!a].txt', '//.txt', false],
        ['/[!a].txt', '/.txt', false],
        ['/[!a].txt', '//.txt', true],
        ['[a/].txt', '/.txt', true],
        ['a[!b].txt', 'a/.txt', true],
        ['**/[!a].txt', 'x//.txt', true],
        ['[!a]/**', '//foo', true],
        ['[!a].txt', 'x.txt', true],
        ['[!a].txt', 'a.txt', false],
    ];
    for (const [pattern, value, expected] of cases) {
        strictEqual(new Glob(pattern).match(value), expected, `${pattern} / ${value}`);
    }
});

Deno.test('bun Glob: method restrictions, brands and string extraction', () => {
    const glob = new Glob('*');
    strictEqual(Object.prototype.toString.call(glob), '[object Glob]');
    const invalidThis = (error: unknown): boolean => error instanceof TypeError
        && (error as TypeError & { code?: string }).code === 'ERR_INVALID_THIS';
    throws(() => Reflect.apply(Glob.prototype.match, {}, [null]), invalidThis);
    throws(() => Reflect.apply(Glob.prototype.match, Glob.prototype, ['a']), invalidThis);
    throws(() => Reflect.apply(Glob.prototype.match, new Proxy(glob, {}), ['a']), invalidThis);
    for (const method of [Glob.prototype.scan, Glob.prototype.scanSync]) {
        const reads: string[] = [];
        const options = new Proxy({}, {
            get(_target, property) {
                reads.push(String(property));
                throw new Error('option getter');
            },
        });
        throws(() => Reflect.apply(method, {}, [options]), TypeError);
        deepStrictEqual(reads, []);
    }

    class GlobSubclass extends Glob {}
    strictEqual(new GlobSubclass('*').match('a'), true);
    const alternate = Reflect.construct(Glob, ['*'], function Alternate() {});
    strictEqual(Reflect.apply(Glob.prototype.match, alternate, ['a']), true);

    const valueOfDescriptor = Object.getOwnPropertyDescriptor(String.prototype, 'valueOf')!;
    const pattern = new String('*.ts');
    const input = new String('a.ts');
    let reads = 0;
    let matched = false;
    try {
        Object.defineProperty(String.prototype, 'valueOf', {
            configurable: true,
            get() {
                reads++;
                return valueOfDescriptor.value;
            },
        });
        matched = new Glob(pattern as unknown as string).match(input as unknown as string);
    } finally {
        Object.defineProperty(String.prototype, 'valueOf', valueOfDescriptor);
    }
    strictEqual(matched, true);
    strictEqual(reads, 0);
});

Deno.test('bun Glob: scan option coercion and eager validation', async () => {
    await withTempDir('bun-glob-options', async root => {
        Deno.mkdirSync(join(root, 'dir'));
        Deno.writeTextFileSync(join(root, 'file'), 'x');
        Deno.writeTextFileSync(join(root, '.dot'), 'x');

        const glob = new Glob('*');
        deepStrictEqual(sorted(glob.scanSync(new String(root) as unknown as string)), ['file']);
        deepStrictEqual(sorted(glob.scanSync({ cwd: new String(root) as unknown as string })), ['file']);
        deepStrictEqual(sorted(glob.scanSync({ cwd: root, onlyFiles: null as unknown as boolean })), ['file']);
        deepStrictEqual(sorted(glob.scanSync({ cwd: root, onlyFiles: false })), ['dir', 'file']);
        deepStrictEqual(sorted(glob.scanSync({ cwd: root, dot: Symbol('truthy') as unknown as boolean })), ['.dot', 'file']);

        const reads: string[] = [];
        const options = new Proxy({}, {
            get(_target, property) {
                reads.push(String(property));
                return property === 'cwd' ? root : undefined;
            },
        });
        glob.scanSync(options as GlobScanOptions).next();
        deepStrictEqual(reads, ['onlyFiles', 'throwErrorOnBrokenSymlink', 'followSymlinks', 'absolute', 'cwd', 'dot']);

        throws(() => glob.scanSync(1 as unknown as GlobScanOptions), /GlobScanOptions must be an object/);
        throws(() => glob.scanSync({ get cwd(): string { throw new Error('cwd getter'); } }), /cwd getter/);
        throws(() => glob.scan({ get onlyFiles(): boolean { throw new Error('onlyFiles getter'); } }), /onlyFiles getter/);
    });
});

Deno.test('bun Glob: scan options, paths, depth and iterator parity', async () => {
    await withTempDir('bun-glob', async root => {
        Deno.mkdirSync(join(root, 'sub', 'deep'), { recursive: true });
        Deno.mkdirSync(join(root, '.hidden'));
        for (const name of ['a.ts', 'b.js', '.dot.ts', 'sub/c.ts', 'sub/d.js', 'sub/deep/e.js', '.hidden/h.ts']) {
            Deno.writeTextFileSync(join(root, name), 'x');
        }
        Deno.writeTextFileSync(join(root, 'sub', '.txt'), 'x');
        await scanBoth('*.ts', root, ['a.ts']);
        await scanBoth('*.ts', { cwd: root, dot: true }, ['a.ts', '.dot.ts']);
        await scanBoth('**/*.ts', { cwd: root }, ['a.ts', 'sub/c.ts']);
        await scanBoth('**/*.ts', { cwd: root, dot: true }, ['a.ts', '.dot.ts', 'sub/c.ts', '.hidden/h.ts']);
        await scanBoth('*', { cwd: root, onlyFiles: false }, ['a.ts', 'b.js', 'sub']);
        await scanBoth('./*.ts', { cwd: root }, ['./a.ts']);
        await scanBoth('*.ts', { cwd: root, absolute: true }, [join(root, 'a.ts').replaceAll('\\', '/')]);
        await scanBoth(join(root, '*.ts').replaceAll('\\', '/'), { cwd: root }, [join(root, 'a.ts').replaceAll('\\', '/')]);
        await scanBoth('!*.ts', { cwd: root }, ['b.js']);
        await scanBoth('!sub/*.ts', { cwd: root }, []);
        strictEqual(new Glob('**/sub[!b].txt').match('sub/.txt'), true);
        await scanBoth('sub[!b].txt', { cwd: root }, []);
        await scanBoth('sub[!b].txt', { cwd: root, dot: true }, []);
        await scanBoth('**/sub[!b].txt', { cwd: root }, []);
        await scanBoth('**/sub[!b].txt', { cwd: root, dot: true }, []);
        await scanBoth('{a,b}.{ts,js}', { cwd: root }, ['a.ts', 'b.js']);
        throws(() => [...new Glob('*').scanSync({ cwd: join(root, 'missing') })]);
        throws(() => [...new Glob('*').scanSync({ cwd: join(root, 'a.ts') })], /ENOTDIR/);
        await rejects(async () => { for await (const _ of new Glob('*').scan({ cwd: join(root, 'missing') })) { /* consume */ } });
        await rejects(async () => { for await (const _ of new Glob('*').scan({ cwd: join(root, 'a.ts') })) { /* consume */ } }, /ENOTDIR/);
    });
});

Deno.test('bun Glob: negated scans preserve suffix shape and depth', async () => {
    await withTempDir('bun-glob-negated-depth', async root => {
        Deno.mkdirSync(join(root, 'sub', 'deep', 'more'), { recursive: true });
        Deno.mkdirSync(join(root, 'other', 'deep'), { recursive: true });
        Deno.mkdirSync(join(root, 'sub2'));
        for (const name of [
            'root.ts', 'root.js',
            'sub/s.ts', 'sub/s.js',
            'sub/deep/d.ts', 'sub/deep/d.js', 'sub/deep/more/m.ts',
            'other/o.ts', 'other/o.js', 'other/deep/od.ts', 'other/deep/od.js',
            'sub2/z.ts',
        ]) {
            Deno.writeTextFileSync(join(root, name), 'x');
        }

        await scanBoth('!sub/*.ts', { cwd: root }, ['other/o.ts', 'sub2/z.ts']);
        await scanBoth('!sub/deep/*.ts', { cwd: root }, ['other/deep/od.ts']);
        await scanBoth('!sub/*/*.ts', { cwd: root }, ['other/deep/od.ts']);
        await scanBoth('!**/*.ts', { cwd: root }, []);
    });
});

Deno.test('bun Glob: scan preserves escaped literal metacharacters', async () => {
    await withTempDir('bun-glob-escaped-literals', async root => {
        const windows = Deno.build.os === 'windows';
        const names = windows
            ? ['[draft].ts']
            : ['file*.ts', 'file?.ts', 'file1.ts', '[draft].ts', 'dir*/inside.ts'];
        if (!windows) Deno.mkdirSync(join(root, 'dir*'));
        for (const name of names) {
            Deno.writeTextFileSync(join(root, name), 'x');
        }
        await scanBoth('\\[draft\\].ts', { cwd: root }, ['[draft].ts']);
        if (!windows) {
            await scanBoth('file\\*.ts', { cwd: root }, ['file*.ts']);
            await scanBoth('file\\?.ts', { cwd: root }, ['file?.ts']);
            await scanBoth('dir\\*/inside.ts', { cwd: root }, ['dir*/inside.ts']);
        }
    });
});

Deno.test('bun Glob: symlink traversal, cycle protection and broken-link errors', async () => {
    await withTempDir('bun-glob-links', async root => {
        Deno.mkdirSync(join(root, 'dir'));
        Deno.writeTextFileSync(join(root, 'dir', 'a.ts'), 'x');
        Deno.symlinkSync('dir', join(root, 'link'));
        Deno.symlinkSync('..', join(root, 'dir', 'cycle'));
        Deno.symlinkSync('missing', join(root, 'broken'));
        await scanBoth('**/*.ts', { cwd: root }, ['dir/a.ts']);
        await scanBoth('**/*.ts', { cwd: root, followSymlinks: true }, ['dir/a.ts', 'link/a.ts']);
        await scanBoth('broken', { cwd: root, onlyFiles: false }, ['broken']);
        await scanBoth('broken', { cwd: root }, []);
        Deno.writeTextFileSync(join(root, 'ok.ts'), 'x');
        throws(() => [...new Glob('*.ts').scanSync({ cwd: root, throwErrorOnBrokenSymlink: true })]);
        throws(() => [...new Glob('broken').scanSync({ cwd: root, throwErrorOnBrokenSymlink: true })]);
        await rejects(async () => { for await (const _ of new Glob('broken').scan({ cwd: root, throwErrorOnBrokenSymlink: true })) { /* consume */ } });
    });
});
