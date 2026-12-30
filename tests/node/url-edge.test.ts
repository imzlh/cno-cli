import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as url from 'node:url';
import * as path from 'node:path';

Deno.test('url: parse splits host, path, query, hash', () => {
    const u = url.parse('https://user:pass@host.com:8080/p?a=1#frag', false);
    strictEqual(u.protocol, 'https:');
    strictEqual(u.host, 'host.com:8080');
    strictEqual(u.hostname, 'host.com');
    strictEqual(u.port, '8080');
    strictEqual(u.pathname, '/p');
    strictEqual(u.hash, '#frag');
    strictEqual(u.auth, 'user:pass');

    const encoded = url.parse('http://u%40v@example.com/');
    strictEqual(encoded.auth, 'u@v');
    strictEqual(encoded.href, 'http://u%40v@example.com/');
    for (const auth of ['%zz', '%E0%A4%A']) {
        throws(() => url.parse(`http://${auth}@example.com/`), URIError);
    }
    const padded = url.parse('\0\x1f\u00a0\ufeffhttp://' + '\t'.repeat(4096) + 'ab/p\tq?x=\ty#z\tq\ufeff\u00a0\x1f\0');
    strictEqual(padded.host, 'ab');
    strictEqual(padded.pathname, '/p%09q');
    strictEqual(padded.search, '?x=%09y');
    strictEqual(padded.hash, '#z%09q');
});

Deno.test('url: parse with parseQueryString returns parsed query', () => {
    const u = url.parse('http://x/?a=1&b=2', true);
    ok(u.query && typeof u.query === 'object');
    const q = u.query as Record<string, unknown>;
    strictEqual(q.a, '1');
    strictEqual(q.b, '2');
});

Deno.test('url: resolve handles URL and bare-path bases', () => {
    strictEqual(url.resolve('http://a/b/c/d', '../g'), 'http://a/b/g');
    strictEqual(url.resolve('http://a/b/c/d', '/g'), 'http://a/g');
    strictEqual(url.resolve('http://a/b/c/d', 'g'), 'http://a/b/c/g');
    strictEqual(url.resolve('/a/b/c', 'd'), '/a/b/d');
});

Deno.test('url: fileURLToPath and pathToFileURL round-trip', () => {
    const filename = path.resolve('/tmp/foo.txt');
    const file = url.pathToFileURL(filename);
    strictEqual(url.URL, globalThis.URL);
    ok(file instanceof url.URL);
    strictEqual(file.protocol, 'file:');
    strictEqual(url.fileURLToPath(file), filename);
    strictEqual(url.pathToFileURL(url.fileURLToPath(import.meta.url)).href, import.meta.url);
});

Deno.test('url: pathToFileURL resolves driveless and drive-relative Windows paths', () => {
    if (Deno.build.os === 'windows') {
        const drive = path.win32.resolve('/').slice(0, 2);
        strictEqual(url.pathToFileURL('/tmp/x', { windows: true }).href, `file:///${drive}/tmp/x`);
    } else {
        strictEqual(url.pathToFileURL('/tmp/x', { windows: true }).href, 'file:///tmp/x');
    }
    const cwdHref = url.pathToFileURL(process.cwd(), { windows: true }).href;
    const driveRelative = url.pathToFileURL('C:a', { windows: true }).href;
    if (Deno.build.os === 'windows') {
        // The cwd already carries its own drive; only the tail is portable.
        ok(driveRelative.startsWith('file:///C:/'));
    } else {
        strictEqual(driveRelative, cwdHref.replace(/^file:\/\/\//, 'file:///C:/').replace(/\/$/, '') + '/a');
    }
    strictEqual(url.pathToFileURL('C:\\a\\..\\b', { windows: true }).href, 'file:///C:/b');
    strictEqual(url.pathToFileURL('C:\\dir\\', { windows: true }).href, 'file:///C:/dir/');
});

Deno.test('url: pathToFileURL encodes the Node file-URL set, including ~', () => {
    strictEqual(url.pathToFileURL('/tmp/a#b?c', { windows: false }).href, 'file:///tmp/a%23b%3Fc');
    strictEqual(url.pathToFileURL('C:\\a b\\c', { windows: true }).href, 'file:///C:/a%20b/c');
    strictEqual(url.pathToFileURL('C:\\a~b', { windows: true }).href, 'file:///C:/a%7Eb');
    strictEqual(url.pathToFileURL('C:\\a%b', { windows: true }).href, 'file:///C:/a%25b');
    strictEqual(url.pathToFileURL('C:\\a[b]|c', { windows: true }).href, 'file:///C:/a%5Bb%5D%7Cc');
    strictEqual(url.pathToFileURL('/a\\b', { windows: false }).href, 'file:///a%5Cb');
    const run = '中😀%~[]|^ ?#'.repeat(128);
    const encoded = '%E4%B8%AD%F0%9F%98%80%25%7E%5B%5D%7C%5E%20%3F%23'.repeat(128);
    strictEqual(url.pathToFileURL(`/tmp/${run}/tail`, { windows: false }).href, `file:///tmp/${encoded}/tail`);
    strictEqual(url.pathToFileURL(`C:/${run}/tail`, { windows: true }).href, `file:///C:/${encoded}/tail`);
    for (const [input, expected] of [
        [String.fromCharCode(0xd800, 0x78, 0xdc00), '%EF%BF%BDx%EF%BF%BD'],
        [String.fromCharCode(0xd800, 0xd800, 0xdc00), '%EF%BF%BD%F0%90%80%80'],
    ]) {
        strictEqual(url.pathToFileURL(`/tmp/${input}`, { windows: false }).href, `file:///tmp/${expected}`);
    }
});

Deno.test('url: pathToFileURL handles UNC paths and rejects malformed ones', () => {
    strictEqual(url.pathToFileURL('\\\\srv\\share\\f', { windows: true }).href, 'file://srv/share/f');
    strictEqual(url.pathToFileURL('\\\\?\\UNC\\srv\\share\\f', { windows: true }).href, 'file://srv/share/f');
    strictEqual(url.pathToFileURL('\\\\?\\C:\\a', { windows: true }).href, 'file:///C:/a');
    // Node punycodes the UNC servername via domainToASCII.
    strictEqual(url.pathToFileURL('\\\\пример.рф\\s\\f', { windows: true }).href, 'file://xn--e1afmkfd.xn--p1ai/s/f');
    throws(() => url.pathToFileURL('\\\\srv', { windows: true }), { code: 'ERR_INVALID_ARG_VALUE' });
    throws(() => url.pathToFileURL('\\\\\\x', { windows: true }), { code: 'ERR_INVALID_ARG_VALUE' });
});

Deno.test('url: fileURLToPath maps UNC hosts and rejects invalid Windows and POSIX paths', () => {
    strictEqual(url.fileURLToPath('file://srv/share/f', { windows: true }), '\\\\srv\\share\\f');
    strictEqual(url.fileURLToPath('file://xn--e1afmkfd.xn--p1ai/s/f', { windows: true }), '\\\\пример.рф\\s\\f');
    strictEqual(url.fileURLToPath('file:///C:/a%20b', { windows: true }), 'C:\\a b');
    throws(() => url.fileURLToPath('file:///tmp/foo.txt', { windows: true }), { code: 'ERR_INVALID_FILE_URL_PATH' });
    throws(() => url.fileURLToPath('file:///C:/a%5Cb', { windows: true }), { code: 'ERR_INVALID_FILE_URL_PATH' });
    throws(() => url.fileURLToPath('file://host/x', { windows: false }), { code: 'ERR_INVALID_FILE_URL_HOST' });
    throws(() => url.fileURLToPath('file:///tmp/a%2Fb'), TypeError);
});

Deno.test('url: URLSearchParams string and sequence constructors preserve duplicates and replace values', () => {
    const inputs: (string | [string, string][])[] = [
        'a=1&a=2&b=3',
        [['a', '1'], ['a', '2'], ['b', '3']],
    ];
    for (const input of inputs) {
        const params = new URLSearchParams(input);
        strictEqual(params.get('a'), '1');
        deepStrictEqual(params.getAll('a'), ['1', '2']);
        strictEqual(params.toString(), 'a=1&a=2&b=3');
        deepStrictEqual([...params.keys()], ['a', 'a', 'b']);
        deepStrictEqual([...params.entries()], [['a', '1'], ['a', '2'], ['b', '3']]);
        params.set('a', '4');
        deepStrictEqual(params.getAll('a'), ['4']);
        strictEqual(params.toString(), 'a=4&b=3');
    }
});

Deno.test('url: URL serializes spaces and setters remain writable after node:url patching', () => {
    const u = new URL('https://example.com/a b?x=a b');
    strictEqual(u.pathname, '/a%20b');
    strictEqual(u.search, '?x=a%20b');
    strictEqual(u.href, 'https://example.com/a%20b?x=a%20b');
    const params = u.searchParams;

    u.pathname = '/next path';
    strictEqual(u.pathname, '/next%20path');

    u.search = '';
    strictEqual(u.search, '');
    strictEqual(u.searchParams, params);
    strictEqual(params.size, 0);

    params.append('after', 'clear');
    strictEqual(u.search, '?after=clear');

    u.href = 'https://example.com/final path?z=9';
    strictEqual(u.pathname, '/final%20path');
    strictEqual(u.search, '?z=9');
    strictEqual(u.searchParams, params);
    strictEqual(params.get('z'), '9');
});

Deno.test('url upstream: parse treats protocol-relative input as a simple path', () => {
    const u = url.parse('//foo/bar');
    strictEqual(u.protocol, null);
    strictEqual(u.slashes, null);
    strictEqual(u.host, null);
    strictEqual(u.pathname, '//foo/bar');
    strictEqual(u.href, '//foo/bar');
    // slashesDenoteHost flips it to a host, but pathname stays null.
    const h = url.parse('//foo', false, true);
    strictEqual(h.host, 'foo');
    strictEqual(h.pathname, null);
    strictEqual(h.href, '//foo');
});

Deno.test('url upstream: parse gives a non-slashed protocol a host but no default pathname', () => {
    const u = url.parse('mailto:me@example.com');
    strictEqual(u.protocol, 'mailto:');
    strictEqual(u.slashes, null);
    strictEqual(u.auth, 'me');
    strictEqual(u.host, 'example.com');
    strictEqual(u.pathname, null);
    strictEqual(u.href, 'mailto:me@example.com');
});

Deno.test('url upstream: parse keeps an empty host for a slashed protocol', () => {
    const u = url.parse('file:///c:/x');
    strictEqual(u.host, '');
    strictEqual(u.hostname, '');
    strictEqual(u.pathname, '/c:/x');
});

Deno.test('url upstream: parse ends the host at non-host characters', () => {
    // ":st" is not a port, so it moves into the path.
    strictEqual(url.parse('http://ho:st/p').hostname, 'ho');
    strictEqual(url.parse('http://ho:st/p').pathname, '/:st/p');
    // Only the trailing all-digit group is a port.
    strictEqual(url.parse('http://a:1:2/p').host, 'a:2');
    strictEqual(url.parse('http://a:1:2/p').pathname, '/:1/p');
    strictEqual(url.parse('http://a;b/p').hostname, 'a');
    strictEqual(url.parse('http://a|b/p').pathname, '%7Cb/p');
    strictEqual(url.parse('http://a b/p').pathname, '%20b/p');
    // A hostname over 255 chars is dropped entirely.
    strictEqual(url.parse(`http://${'h'.repeat(300)}/p`).host, '');
});

Deno.test('url upstream: legacy parse normalizes Unicode hostnames and preserves ASCII', () => {
    for (const [input, hostname] of [
        ['中文.com', 'xn--fiq228c.com'],
        ['ｅｘａｍｐｌｅ.com', 'example.com'],
        ['e\u0301.example', 'xn--9ca.example'],
        ['a\u00adb.example', 'ab.example'],
        ['123.א', '123.xn--4db'],
        ['a_.א', 'a_.xn--4db'],
        ['１２３.א', '123.xn--4db'],
        ['ａ＿.א', 'a_.xn--4db'],
        ['1é.א', 'xn--1-bga.xn--4db'],
        ['xn--a', 'xn--a'],
        ['xn--bcher-kva.xn--a', 'xn--bcher-kva.xn--a'],
        ['a\u0008b.中文', 'a\u0008b.xn--fiq228c'],
        ['a\u007fb.中文', 'a\u007fb.xn--fiq228c'],
        ['127.1', '127.1'],
    ]) {
        const parsed = url.parse(`http://${input}/p`);
        strictEqual(parsed.hostname, hostname, input);
        strictEqual(parsed.href, `http://${hostname}/p`, input);
    }
    for (const input of [
        '\u0301a.example', 'a\u200cb.example', 'a\u200db.example',
        'a\uff0fb.example', 'a\uff20b.example', 'a\u00a0b.example',
        'xn--a.中文', 'xn--a.\u00ad', '\u00ad', 'aمثال.com',
    ]) throws(() => url.parse(`http://${input}/p`), { code: 'ERR_INVALID_URL' }, input);
});

Deno.test('url: format handles authority, protocol slashes and auth', () => {
    for (const [input, expected] of [
        [{ host: 'h', pathname: '/p' }, 'h/p'],
        [{ protocol: 'foo:', host: 'h' }, 'foo:h'],
        [{ protocol: 'http:', host: 'h' }, 'http://h'],
        [{ protocol: 'foo:', host: 'h', slashes: true }, 'foo://h'],
        [{ protocol: 'http:' }, 'http:'],
        [{ protocol: 'http:', slashes: false }, 'http:'],
        [{ protocol: 'http:', pathname: 'b' }, 'http:b'],
        [{ protocol: 'http:', pathname: '/b' }, 'http:/b'],
        [{ protocol: 'ws:', pathname: 'b' }, 'ws:b'],
        [{ protocol: 'http:', host: '', pathname: 'b' }, 'http:b'],
        [{ protocol: 'http:', hostname: '', pathname: 'b' }, 'http:b'],
        [{ protocol: 'http:', pathname: 'b', slashes: true }, 'http:///b'],
        [{ protocol: 'foo:', pathname: 'b', slashes: true }, 'foo:///b'],
        [{ pathname: 'b', slashes: true }, '///b'],
        [{ slashes: true }, '//'],
        [{ slashes: true, host: 'a' }, '//a'],
        [{ host: 'a', pathname: 'b' }, 'ab'],
        [{ protocol: 'foo:', host: 'a', pathname: 'b' }, 'foo:ab'],
        [{ protocol: 'foo', host: 'a', pathname: 'b' }, 'foo:ab'],
        [{ protocol: 'mailto:', host: 'a', pathname: 'b' }, 'mailto:ab'],
        [{ protocol: 'foo:', host: 'a', pathname: 'b', slashes: true }, 'foo://a/b'],
        [{ protocol: 'http:', auth: 'u:p', pathname: 'b' }, 'http:b'],
        [{ protocol: 'http:', auth: 'u:p' }, 'http:'],
        [{ protocol: 'foo:', auth: 'u:p', pathname: 'b' }, 'foo:b'],
        [{ auth: 'u:p', pathname: 'b' }, 'b'],
        [{ protocol: 'foo:', auth: 'u:p', pathname: 'b', slashes: true }, 'foo:///b'],
        [{ protocol: 'http:', host: 'a', auth: 'u:p', pathname: 'b' }, 'http://u:p@a/b'],
        [{ protocol: 'file' }, 'file://'],
        [{ protocol: 'file:' }, 'file://'],
        [{ protocol: 'file:', pathname: 'b' }, 'file://b'],
        [{ protocol: 'file:', pathname: '/b' }, 'file:///b'],
        [{ protocol: 'filex:' }, 'filex:'],
        [{ protocol: 'http:', host: 'a', pathname: '/b' }, 'http://a/b'],
        [{ protocol: 'http:', hostname: 'a', pathname: 'b' }, 'http://a/b'],
        [{ protocol: 'http:', hostname: 'a', port: 81 }, 'http://a:81'],
        [{ protocol: 'http:', hostname: '::1', port: 81 }, 'http://[::1]:81'],
        [{ protocol: 'http:', hostname: 'a', pathname: '/b', search: '?c=1', hash: '#d' }, 'http://a/b?c=1#d'],
        [{ protocol: 'http:', hostname: 'a', query: { c: 1, d: 2 } }, 'http://a?c=1&d=2'],
    ] as const) strictEqual(url.format(input), expected, JSON.stringify(input));
});

Deno.test('url upstream: format strings retain explicit default ports', () => {
    strictEqual(url.format('http://EXAMPLE.COM:80/a'), 'http://example.com:80/a');
    strictEqual(url.format('https://EXAMPLE.COM:443/a'), 'https://example.com:443/a');
    strictEqual(
        url.format('http://EXAMPLE.COM:80/a?q=1#frag', { search: false, fragment: false }),
        'http://example.com:80/a?q=1#frag',
    );
    strictEqual(url.format(new URL('HTTP://EXAMPLE.COM:80/a')), 'http://example.com/a');
});

Deno.test('url: domainToASCII handles international domains and separators', () => {
    for (const [input, expected] of [
        ['中文.com', 'xn--fiq228c.com'],
        ['münchen.de', 'xn--mnchen-3ya.de'],
        ['www.中文.com', 'www.xn--fiq228c.com'],
        ['中文。com', 'xn--fiq228c.com'],
        ['123.א', '123.xn--4db'],
        ['１２３.א', '123.xn--4db'],
        ['1é.א', 'xn--1-bga.xn--4db'],
        ['%65xample.com', 'example.com'],
        ['a%2eb.com', 'a.b.com'],
        ['xn--a', 'xn--a'],
        ['xn--a.com', 'xn--a.com'],
    ]) strictEqual(url.domainToASCII(input), expected, input);
    for (const input of ['a%2fb.com', 'a%zz.com', 'a\u00a0b.com', 'a\uff05b.com', 'a\uff0fb.com', 'a\uff1fb.com', 'a\uff20b.com']) {
        strictEqual(url.domainToASCII(input), '', input);
        strictEqual(url.domainToUnicode(input), '', input);
    }
    throws(() => url.domainToASCII(Symbol('x') as unknown as string), TypeError);
    throws(() => url.domainToUnicode(Symbol('x') as unknown as string), TypeError);
});

Deno.test('url: Node IDNA follows the pinned Ada Unicode 18 delta without changing Web URL', () => {
    for (const [codePoint, ascii, unicode] of [
        [0x0558, 'xn--49a.com', '\u0567.com'],
        [0x058b, 'xn--89a.com', '\u056b.com'],
        [0x058c, 'xn--jbb.com', '\u0575.com'],
        [0x209d, 'w.com', 'w.com'],
        [0x209e, 'y.com', 'y.com'],
        [0x209f, 'z.com', 'z.com'],
        [0x10ec9, 'xn--7q0d.com', `${String.fromCodePoint(0x10ec9)}.com`],
    ] as const) {
        const domain = `${String.fromCodePoint(codePoint)}.com`;
        strictEqual(url.domainToASCII(domain), ascii, domain);
        strictEqual(url.domainToUnicode(domain), unicode, domain);
    }

    const stillDisallowed = `${String.fromCodePoint(0x0378)}.com`;
    strictEqual(url.domainToASCII(stillDisallowed), '');
    strictEqual(url.domainToUnicode(stillDisallowed), '');
    throws(() => new URL(`http://${String.fromCodePoint(0x0558)}.com/`), TypeError);
});

Deno.test('url: domain conversion canonicalizes numeric IPv4 hosts', () => {
    for (const [input, expected] of [
        ['127.1', '127.0.0.1'],
        ['0x7f.1', '127.0.0.1'],
        ['0177.1', '127.0.0.1'],
        ['0xffffffff', '255.255.255.255'],
    ]) {
        strictEqual(url.domainToASCII(input), expected, input);
        strictEqual(url.domainToUnicode(input), expected, input);
    }
    for (const input of ['1.2.3.256', '08', 'foo.123', '1..2']) {
        strictEqual(url.domainToASCII(input), '', input);
        strictEqual(url.domainToUnicode(input), '', input);
    }
});

Deno.test('url: domain conversions normalize bracketed IPv6 literals', () => {
    for (const [input, expected] of [
        ['[::1]', '[::1]'],
        ['[2001:DB8:0:0:1:0:0:1]', '[2001:db8::1:0:0:1]'],
        ['[1:0:0:2:0:0:0:4]', '[1:0:0:2::4]'],
        ['[2001:0DB8:0000:0000:0000:0000:0000:0001]', '[2001:db8::1]'],
        ['[::ffff:192.0.2.128]', '[::ffff:c000:280]'],
        ['[::192.0.2.128]', '[::c000:280]'],
        ['[1:2:3:4:5:6:192.0.2.1]', '[1:2:3:4:5:6:c000:201]'],
        ['[::\t1]', '[::1]'],
        ['[2001:db8::1]', '[2001:db8::1]'],
    ]) {
        strictEqual(url.domainToASCII(input), expected, input);
        strictEqual(url.domainToUnicode(input), expected, input);
    }
    strictEqual(url.domainToASCII('example.com'), 'example.com');
    strictEqual(url.domainToASCII('[::1]/path'), '[::1]');
    strictEqual(url.domainToASCII('[::1]?q'), '[::1]');
    strictEqual(url.domainToASCII('[::1]#fragment'), '[::1]');
    strictEqual(url.domainToASCII('[::1]\\tail'), '[::1]');
    strictEqual(url.domainToASCII('\t[::1]\r\n'), '[::1]');
});

Deno.test('url: domain conversions reject malformed bracketed IPv6 literals', () => {
    for (const address of [
        '[abcd]',
        '[1:2:3:4:5:6:7]',
        '[1:2:3:4:5:6:7:8:9]',
        '[1::2::3]',
        '[:::1]',
        '[::g]',
        '[192.0.2.1::]',
        '[fe80::1%25eth0]',
        '[::ffff:192.000.2.1]',
        '[::ffff:256.0.2.1]',
        '[[::1]]',
    ]) {
        strictEqual(url.domainToASCII(address), '', address);
        strictEqual(url.domainToUnicode(address), '', address);
    }
    for (const address of ['[::1]:80', '[::1].example', '[::1]extra']) {
        strictEqual(url.domainToASCII(address), '', address);
    }

    strictEqual(url.domainToASCII('xn--iñvalid.com'), '');
});

Deno.test('url: domainToUnicode decodes punycode and preserves ASCII', () => {
    for (const [input, expected] of [
        ['xn--fiq228c.com', '中文.com'],
        ['example.com', 'example.com'],
        ['123.xn--4db', '123.א'],
        ['１２３.א', '123.א'],
        ['xn--1-bga.xn--4db', '1é.א'],
    ]) strictEqual(url.domainToUnicode(input), expected, input);
});

// UTS-46 runs with VerifyDnsLength=false and UseSTD3ASCIIRules=false, so a long
// ASCII label and `!$&'()*+,;=~` are legal. Node preserves malformed ASCII
// A-labels rather than failing the conversion.
Deno.test('url upstream: domainToASCII follows the UTS-46 ASCII rules', () => {
    strictEqual(url.domainToASCII('xn--'), 'xn--');
    strictEqual(url.domainToASCII('xn--aa'), 'xn--aa');
    strictEqual(url.domainToASCII('a!b'), 'a!b');
    strictEqual(url.domainToASCII('a~b'), 'a~b');
    strictEqual(url.domainToASCII("a'b"), "a'b");
    strictEqual(url.domainToASCII('a;b'), 'a;b');
    strictEqual(url.domainToASCII('a{b}'), 'a{b}');
    // A 70-char ASCII label is accepted (no DNS length check).
    strictEqual(url.domainToASCII(`${'x'.repeat(70)}.com`), `${'x'.repeat(70)}.com`);
    // Tab/LF/CR are stripped; `#/?\` truncate the domain rather than failing.
    strictEqual(url.domainToASCII('a/b'), 'a');
    strictEqual(url.domainToASCII('a?b'), 'a');
    strictEqual(url.domainToASCII('a\tb'), 'ab');
    // Other disallowed ASCII still fails.
    strictEqual(url.domainToASCII('a:b'), '');
    strictEqual(url.domainToASCII('a b'), '');
    strictEqual(url.domainToASCII('a|b'), '');
});

Deno.test('url upstream: domainToUnicode preserves ASCII and malformed A-labels', () => {
    strictEqual(url.domainToUnicode('EXAMPLE.COM'), 'example.com');
    strictEqual(url.domainToUnicode('XN--FIQ228C.COM'), '中文.com');
    strictEqual(url.domainToUnicode('xn--a'), 'xn--a');
    strictEqual(url.domainToUnicode('xn--a.com'), 'xn--a.com');
    strictEqual(url.domainToUnicode('xn--bcher-kva.xn--a'), 'bücher.xn--a');
});

Deno.test('url: format URL object can drop auth, search, and fragment', () => {
    const u = new URL('https://user:pass@example.com/path?q=1#frag');
    strictEqual(url.format(u, { auth: false, search: false, fragment: false }), 'https://example.com/path');
});

Deno.test('url: format object query preserves nullish and non-finite values as empty', () => {
    strictEqual(
        url.format({
            protocol: 'https:',
            host: 'example.com',
            pathname: '/search',
            query: { q: 'cno', empty: null, missing: undefined, n: NaN, values: ['a', null, Infinity] },
        }),
        'https://example.com/search?q=cno&empty=&missing=&n=&values=a&values=&values=',
    );
});

Deno.test('url: format object search takes precedence over query object', () => {
    strictEqual(
        url.format({ protocol: 'https:', host: 'example.com', pathname: '/search', search: '?q=1', query: { q: 2 } }),
        'https://example.com/search?q=1',
    );
});

Deno.test('url: format object brackets IPv6 hostname', () => {
    strictEqual(
        url.format({ protocol: 'http:', hostname: '::1', pathname: 'a' }),
        'http://[::1]/a',
    );

    const originalCharCodeAt = String.prototype.charCodeAt;
    let ordinaryHost: string;
    try {
        String.prototype.charCodeAt = () => {
            throw new Error('Ordinary hostnames do not require bracket inspection');
        };
        ordinaryHost = url.format({ protocol: 'http:', hostname: 'example.com', pathname: 'a' });
    } finally {
        String.prototype.charCodeAt = originalCharCodeAt;
    }
    strictEqual(ordinaryHost, 'http://example.com/a');
});

Deno.test('url: format object escapes URL delimiters in pathname', () => {
    strictEqual(
        url.format({ protocol: 'http:', host: 'example.com', pathname: '/a?b#c' }),
        'http://example.com/a%3Fb%23c',
    );
});

Deno.test('url: urlToHttpOptions exposes request options from URL', () => {
    const u = new URL('https://user:pass@example.com:8080/a b?x=1#frag');
    deepStrictEqual(url.urlToHttpOptions(u), {
        __proto__: null,
        protocol: 'https:',
        hostname: 'example.com',
        hash: '#frag',
        search: '?x=1',
        pathname: '/a%20b',
        path: '/a%20b?x=1',
        href: 'https://user:pass@example.com:8080/a%20b?x=1#frag',
        port: 8080,
        auth: 'user:pass',
    });
});

Deno.test('url: urlToHttpOptions strips IPv6 brackets from hostname', () => {
    const options = url.urlToHttpOptions(new URL('http://[::1]:8/x'));
    strictEqual(options.hostname, '::1');
    strictEqual(url.urlToHttpOptions(new URL('http://[2001:db8::1]/x')).hostname, '2001:db8::1');
    strictEqual(options.href, 'http://[::1]:8/x');
    strictEqual(url.urlToHttpOptions(new URL('http://example.com/')).hostname, 'example.com');
    strictEqual(options.port, 8);
});

Deno.test('url: urlToHttpOptions preserves a subclass own property', () => {
    class Tagged extends URL {
        tag = 'kept';
    }
    const options = url.urlToHttpOptions(new Tagged('http://example.com/a'));
    strictEqual(Reflect.get(options, 'tag'), 'kept');
    strictEqual(options.hostname, 'example.com');
});

Deno.test('url: URLSearchParams object constructor stringifies values', () => {
    for (const [value, expected] of [['1', '1'], [['1', '2'], '1,2']] as const) {
        const sp = new URLSearchParams({ a: value as unknown as string });
        strictEqual(sp.get('a'), expected);
    }
});
