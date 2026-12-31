import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import path from 'node:path';
import posix from 'node:path/posix';
import win32 from 'node:path/win32';

Deno.test('path: posix and win32 submodules are shared namespace singletons', () => {
    strictEqual(path.posix, posix);
    strictEqual(path.win32, win32);
    strictEqual(path.posix.posix, path.posix);
    strictEqual(path.posix.win32, path.win32);
    strictEqual(path.win32.posix, path.posix);
    strictEqual(path.win32.win32, path.win32);
});

Deno.test('path: parse preserves POSIX, drive and UNC roots and trailing directories', () => {
    for (const [flavor, input, expected] of [
        [path.posix, '/', { root: '/', dir: '/', base: '', ext: '', name: '' }],
        [path.posix, '/foo/bar/', { root: '/', dir: '/foo', base: 'bar', ext: '', name: 'bar' }],
        [path.win32, 'C:\\', { root: 'C:\\', dir: 'C:\\', base: '', ext: '', name: '' }],
        [path.win32, '\\\\server\\share\\foo.txt', { root: '\\\\server\\share\\', dir: '\\\\server\\share\\', base: 'foo.txt', ext: '.txt', name: 'foo' }],
    ] as const) deepStrictEqual(flavor.parse(input), expected, input);
});

Deno.test('path: only posix.parse treats root /.. as a dot extension', () => {
    const rootParent = { root: '/', dir: '/', base: '..', ext: '', name: '..' };
    for (const input of ['/..', '/../', '/..//']) {
        deepStrictEqual(posix.parse(input), { ...rootParent, ext: '.', name: '.' }, input);
    }
    for (const input of ['//..', '//../']) deepStrictEqual(posix.parse(input), rootParent, input);
    deepStrictEqual(posix.parse('///..'), { ...rootParent, dir: '//' });
    for (const input of ['/a/..', '/./..', '/../../', '/x/../..', '..', '../', 'a/..']) {
        const parsed = posix.parse(input);
        strictEqual(parsed.ext, '', input);
        strictEqual(parsed.name, '..', input);
    }
    deepStrictEqual(posix.parse('/.'), { ...rootParent, base: '.', name: '.' });
    deepStrictEqual(posix.parse('/...'), { ...rootParent, base: '...', ext: '.' });
    deepStrictEqual(win32.parse('/..'), rootParent);
    deepStrictEqual(win32.parse('\\..'), { ...rootParent, root: '\\', dir: '\\' });
    deepStrictEqual(posix.parse('\\..'), { root: '', dir: '', base: '\\..', ext: '.', name: '\\.' });
    for (const flavor of [posix, win32]) {
        for (const input of ['/..', '..', '/.']) strictEqual(flavor.extname(input), '', input);
        strictEqual(flavor.extname('/...'), '.');
        strictEqual(flavor.format(flavor.parse('/..')), '/..');
    }
    const { root, name, ext } = posix.parse('/..');
    strictEqual(posix.format({ root, name, ext }), '/..');
});

Deno.test('path: normalize and join keep unresolved parents and respect root boundaries', () => {
    strictEqual(posix.normalize('../a/b/../../.././'), '../../');
    strictEqual(posix.normalize('/../a/.../../b/../../..'), '/');
    strictEqual(win32.normalize('..\\a/b\\../../.././'), '..\\..\\');
    strictEqual(win32.normalize('C:/foo\\bar/../../..'), 'C:\\');
    strictEqual(win32.join('', '//server', 'share', '..', 'file'), '\\\\server\\share\\file');
    strictEqual(win32.join('//', 'server', 'share', '..', 'file'), '\\server\\file');
    strictEqual(posix.join('foo.bar', '', '..hidden', 'C:\\name'), 'foo.bar/..hidden/C:\\name');
});

Deno.test('path.posix.resolve reads cwd only for relative inputs', () => {
    const original = process.cwd;
    let calls = 0;
    try {
        process.cwd = () => {
            calls++;
            return '/cwd/raw\\name';
        };
        strictEqual(posix.resolve('ignored', '/root', '', 'child'), '/root/child');
        strictEqual(posix.relative('/root', '/child'), '../child');
        strictEqual(calls, 0);
        strictEqual(posix.resolve('child'), process.platform === 'win32' ? '/cwd/raw/name/child' : '/cwd/raw\\name/child');
        strictEqual(calls, 1);
    } finally {
        process.cwd = original;
    }
});

Deno.test('path.win32.resolve normalizes separators and dot segments', () => {
    for (const [input, expected] of [
        ['C:/foo/', 'C:\\foo'],
        ['C:/foo//bar', 'C:\\foo\\bar'],
        ['C:\\foo\\\\bar\\', 'C:\\foo\\bar'],
        ['//server/share/dir/', '\\\\server\\share\\dir'],
        ['C:/', 'C:\\'],
        ['//srv/share/a/../b', '\\\\srv\\share\\b'],
        ['//?/C:/foo/../bar', '\\\\?\\C:\\bar'],
        ['//./pipe/foo/../bar', '\\\\.\\pipe\\bar'],
        ['C:/first//nested/../last', 'C:\\first\\last'],
    ]) strictEqual(win32.resolve(input), expected, input);
    strictEqual(win32.resolve('C:/foo/', 'bar/'), 'C:\\foo\\bar');
    strictEqual(win32.relative('C:/foo/', 'C:/foo/bar/'), 'bar');
    strictEqual(posix.resolve(), posix.resolve(''));
});

Deno.test('path: win32 dirname preserves drive, UNC and device root boundaries', () => {
    for (const [input, expected] of [
        ['', '.'],
        ['x', '.'],
        ['/', '/'],
        ['\\', '\\'],
        ['C:', 'C:'],
        ['C:x', 'C:'],
        ['C:\\', 'C:\\'],
        ['C:\\a\\b\\', 'C:\\a'],
        ['\\\\srv\\share', '\\\\srv\\share'],
        ['\\\\srv\\share\\', '\\\\srv\\share\\'],
        ['\\\\srv\\share\\file', '\\\\srv\\share\\'],
        ['\\\\srv', '\\'],
        ['\\\\srv\\', '\\'],
        ['//srv\\share/file', '//srv\\share/'],
        ['\\\\srv\\\\share\\file', '\\\\srv\\\\share\\'],
        ['\\\\?\\', '\\'],
        ['\\\\?\\C:', '\\\\?\\C:'],
        ['\\\\?\\C:\\file', '\\\\?\\C:\\'],
        ['\\\\.\\pipe\\name', '\\\\.\\pipe\\'],
        ['\\\\?\\UNC\\srv\\share\\file', '\\\\?\\UNC\\srv\\share'],
    ] as const) strictEqual(path.win32.dirname(input), expected, input);
});

Deno.test('path: win32 toNamespacedPath handles drive and UNC absolute paths', () => {
    strictEqual(path.win32.toNamespacedPath('C:\\foo\\bar'), '\\\\?\\C:\\foo\\bar');
    strictEqual(path.win32._makeLong('C:\\foo\\bar'), '\\\\?\\C:\\foo\\bar');
    strictEqual(path.win32.toNamespacedPath('\\\\server\\share\\foo'), '\\\\?\\UNC\\server\\share\\foo');
    strictEqual(path.win32.toNamespacedPath('\\\\?\\C:\\foo'), '\\\\?\\C:\\foo');
    strictEqual(path.posix.toNamespacedPath('/tmp/file'), '/tmp/file');
    strictEqual(path.posix._makeLong('/a/b'), '/a/b');
});

Deno.test('path: win32 drive-relative and cross-drive relative edges', () => {
    strictEqual(path.win32.isAbsolute('C:'), false);
    strictEqual(path.win32.isAbsolute('C:\\'), true);
    strictEqual(path.win32.normalize('C:foo\\..\\bar'), 'C:bar');
    strictEqual(path.win32.relative('C:\\a\\b', 'D:\\x'), 'D:\\x');
    strictEqual(path.win32.relative('C:\\a\\b', 'C:\\a\\c\\d'), '..\\c\\d');
});

Deno.test('path: public methods reject non-string path arguments', () => {
    const invalid = 1 as unknown as string;
    throws(() => posix.join('a', invalid), TypeError);
    throws(() => posix.relative('/a', invalid), TypeError);
    for (const method of ['normalize', 'resolve', 'basename', 'dirname', 'extname', 'parse'] as const) {
        throws(() => posix[method](invalid), TypeError, method);
    }
    strictEqual(posix.resolve(invalid, '/root'), '/root');
    throws(() => posix.resolve('/root', invalid), { code: 'ERR_INVALID_ARG_TYPE', message: /paths\[1\]/ });
    throws(() => win32.resolve('C:/root', invalid), { code: 'ERR_INVALID_ARG_TYPE', message: /paths\[1\]/ });
    throws(() => path.posix.format(null as unknown as path.FormatInputPathObject), TypeError);
});

Deno.test('path: matchesGlob handles common patterns without runtime dependencies', () => {
    strictEqual(path.posix.matchesGlob('src/main.ts', 'src/*.ts'), true);
    strictEqual(path.posix.matchesGlob('src/lib/main.ts', 'src/*.ts'), false);
    strictEqual(path.posix.matchesGlob('src/lib/main.ts', 'src/**/*.ts'), true);
    strictEqual(path.posix.matchesGlob('src/main.js', 'src/*.{js,ts}'), true);
    strictEqual(path.posix.matchesGlob('src/main.ts', 'src/main.?s'), true);
    strictEqual(path.posix.matchesGlob('src/a.ts', 'src/[ab].ts'), true);
    strictEqual(path.posix.matchesGlob('.env', '*'), false);
    strictEqual(path.win32.matchesGlob('src\\lib\\main.ts', 'src\\**\\*.ts'), true);
    const longNegation = '!(a)'.repeat(40) + '.ts';
    for (const [value, pattern, expected] of [
        ['', '', true], ['/', '', false], ['', '**', true], ['', '*', false], ['', '**/*', false],
        ['a/', 'a/**', true], ['a', 'a/**', false], ['a/', 'a/*', false],
        ['ab.ts', '!(a)!(b).ts', true], ['a.ts', '!(a)!(b).ts', false],
        ['b.ts', '!(a)!(b).ts', false], ['b.ts', '*!(b).ts', true],
        ['bb.ts', '!(a)!(b).ts', true], ['ab', '!(a)?', false],
        ['a.ts', '!(!(a)).ts', false], ['a.ts.ts', '!(!(a)).ts', true],
        ['a.ts', 'a@(!(b)).ts', true], ['ab.ts', 'a@(!(b)).ts', false],
        ['abb', '+(!(a)b)', true], ['b.ts', '@(!(b)*).ts', true],
        ['b.ts', '!(a)!(!(?))?', false], ['a.ts', '+(a|!(*))', false],
        ['.ts', '@(?(a)).ts', true], ['', '@(?(a))', false],
        ['😀', '?', false], ['😀', '[😀]', false],
        ['😀', '!(?)', true], ['😀', '!([😀])', true],
        ['b.ts', longNegation, true], ['a', '!(!(a))'.repeat(40), false],
    ] as const) strictEqual(path.posix.matchesGlob(value, pattern), expected, value + ' / ' + pattern);
    throws(() => path.matchesGlob(1 as unknown as string, '*'), TypeError);
});

Deno.test('path: format inserts extension dots and preserves empty base directories', () => {
    strictEqual(path.posix.format({ dir: '/a', name: 'b', ext: 'js' }), '/a/b.js');
    strictEqual(path.win32.format({ dir: 'C:\\a', name: 'b', ext: 'js' }), 'C:\\a\\b.js');
    strictEqual(path.posix.format({ root: '/', name: 'b', ext: 'js' }), '/b.js');
    strictEqual(path.posix.format({ dir: '/a', base: '' }), '/a/');
});
