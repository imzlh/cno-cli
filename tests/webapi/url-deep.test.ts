import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';

// Verified against Node v24 — see the `file:` / opaque-path cases at the end.

// ============================================================================
// URL — WHATWG URL Standard edge cases
// ============================================================================

// --- 1. basic parsing: special scheme (http) -------------------------------

Deno.test('URL: parses http URL completely', () => {
    const u = new URL('http://user:pass@Example.com:8080/a/b/c?x=1&y=2#frag');
    strictEqual(u.protocol, 'http:');
    strictEqual(u.username, 'user');
    strictEqual(u.password, 'pass');
    strictEqual(u.host, 'example.com:8080');
    strictEqual(u.hostname, 'example.com');
    strictEqual(u.port, '8080');
    strictEqual(u.pathname, '/a/b/c');
    strictEqual(u.search, '?x=1&y=2');
    strictEqual(u.hash, '#frag');
    strictEqual(u.origin, 'http://example.com:8080');
});

Deno.test('URL: special hosts apply IDNA, percent decoding, and IPv4 parsing', () => {
    for (const [input, expected] of [
        ['http://BÜCHER.de/', 'http://xn--bcher-kva.de/'],
        ['http://ｅｘａｍｐｌｅ.com/', 'http://example.com/'],
        ['http://%65xample.com/', 'http://example.com/'],
        ['http://a%2eb.com/', 'http://a.b.com/'],
        ['http://127.1/', 'http://127.0.0.1/'],
        ['http://0x/', 'http://0.0.0.0/'],
        ['http://[2001:DB8:0:0:1:0:0:1]/', 'http://[2001:db8::1:0:0:1]/'],
        ['http://[::ffff:192.0.2.128]/', 'http://[::ffff:c000:280]/'],
        ['http://xn--a/', 'http://xn--a/'],
        ['http://xn--a.com/', 'http://xn--a.com/'],
        ['http://./', 'http://./'],
        ['http://1../', 'http://1../'],
    ]) strictEqual(new URL(input).href, expected, input);

    for (const input of [
        'http://a%2fb.com/',
        'http://a b.com/',
        'http://a‍b.com/',
        'http://a\u00a0b.com/',
        'http://a\uff05b.com/',
        'http://a\uff0fb.com/',
        'http://a\uff1fb.com/',
        'http://a\uff20b.com/',
    ]) {
        ok(!URL.canParse(input), input);
    }
    ok(!URL.canParse('http://0x100000000/'));
});

Deno.test('URL: special authority recovers hosts after extra slashes', () => {
    strictEqual(new URL('http:///example.com/path').href, 'http://example.com/path');
    strictEqual(new URL('http:////example.com/path').href, 'http://example.com/path');
    for (const input of ['http://', 'http://:80/', 'http:///']) {
        ok(!URL.canParse(input), input);
    }
});

Deno.test('URL: invalid host setters leave host and port unchanged', () => {
    const url = new URL('http://example.com:8080/');
    url.hostname = 'bad host';
    strictEqual(url.host, 'example.com:8080');
    url.host = 'bad host:9090';
    strictEqual(url.host, 'example.com:8080');
    url.host = '[bad]';
    strictEqual(url.host, 'example.com:8080');
    url.host = '[::1]junk';
    strictEqual(url.host, 'example.com:8080');
    url.host = '[';
    strictEqual(url.host, 'example.com:8080');

    url.host = 'new.com:';
    strictEqual(url.host, 'new.com:8080');
    url.host = '';
    strictEqual(url.host, 'new.com:8080');

    url.hostname = '[::1]';
    strictEqual(url.host, '[::1]:8080');
    url.hostname = '[bad]';
    strictEqual(url.host, '[::1]:8080');
    url.hostname = '';
    strictEqual(url.host, '[::1]:8080');

    url.host = 'new.test/path';
    strictEqual(url.href, 'http://new.test:8080/');
    url.host = 'next.test?query';
    strictEqual(url.href, 'http://next.test:8080/');
    url.host = 'last.test:123x';
    strictEqual(url.href, 'http://last.test:123/');
    url.hostname = 'host.test#fragment';
    strictEqual(url.href, 'http://host.test:123/');
    url.hostname = '[2001:DB8:0:0:1:0:0:1]';
    strictEqual(url.href, 'http://[2001:db8::1:0:0:1]:123/');
    url.host = 'kept-port.test:bad';
    strictEqual(url.href, 'http://kept-port.test:123/');
    url.host = 'first-colon.test:12:34';
    strictEqual(url.href, 'http://first-colon.test:12/');
});

for (const [name, input, port, host, origin] of [
    ['default http port (80) is omitted', 'http://x.com:80/path', '', 'x.com', 'http://x.com'],
    ['non-default port is retained', 'https://x.com:8443/', '8443', 'x.com:8443', 'https://x.com:8443'],
] as const) {
    Deno.test(`URL: ${name}`, () => {
        const url = new URL(input);
        strictEqual(url.port, port);
        strictEqual(url.host, host);
        strictEqual(url.origin, origin);
    });
}

// --- 4. file URL origin is "null" per WHATWG -------------------------------

Deno.test('URL: file URL origin is null', () => {
    const u = new URL('file:///tmp/x.txt');
    strictEqual(u.protocol, 'file:');
    strictEqual(u.pathname, '/tmp/x.txt');
    strictEqual(u.origin, 'null');
});

// --- 6. URLSearchParams: + decodes to space --------------------------------

Deno.test('URL: + in query decodes to space', () => {
    const u = new URL('http://x/?q=a+b');
    strictEqual(u.searchParams.get('q'), 'a b');
});

// --- 6. URLSearchParams: percent-encoding round-trip -----------------------

Deno.test('URL: percent-encoding round-trips reserved chars', () => {
    const u = new URL('http://x/');
    u.searchParams.set('k', 'hello world & friends=you');
    ok(u.search.includes(encodeURIComponent('hello world & friends=you').replace(/%20/g, '+')));
    strictEqual(u.searchParams.get('k'), 'hello world & friends=you');
});

// --- 8. set pathname -------------------------------------------------------

Deno.test('URL: setting pathname updates pathname', () => {
    const u = new URL('http://x/old/path');
    u.pathname = '/new/path';
    strictEqual(u.pathname, '/new/path');
    strictEqual(u.href, 'http://x/new/path');
});

// --- 9. set hash with/without leading # -----------------------------------

Deno.test('URL: setting hash normalizes leading #', () => {
    const u = new URL('http://x/');
    u.hash = 'frag';
    strictEqual(u.hash, '#frag');
    u.hash = '#other';
    strictEqual(u.hash, '#other');
});

// --- 10. URLSearchParams: duplicate keys via append -----------------------

Deno.test('URL: append creates duplicate keys, getAll returns all', () => {
    const u = new URL('http://x/');
    u.searchParams.append('k', '1');
    u.searchParams.append('k', '2');
    strictEqual(u.searchParams.get('k'), '1');
    deepStrictEqual(u.searchParams.getAll('k'), ['1', '2']);
});

// --- 12. URLSearchParams: has with value ----------------------------------

Deno.test('URL: searchParams.has with value check', () => {
    const sp = new URLSearchParams('a=1&b=2');
    ok(sp.has('a'));
    ok(sp.has('a', '1'));
    ok(!sp.has('a', '2'));
    ok(!sp.has('z'));
});

// --- 13. URLSearchParams: delete specific value ---------------------------

Deno.test('URL: searchParams.delete removes specific value', () => {
    const sp = new URLSearchParams('a=1&a=2&a=3');
    sp.delete('a', '2');
    deepStrictEqual(sp.getAll('a'), ['1', '3']);
});

// --- 14. URLSearchParams: size reflects count ------------------------------

Deno.test('URL: searchParams.size reflects entry count', () => {
    const sp = new URLSearchParams('a=1&b=2&a=3');
    strictEqual(sp.size, 3);
    sp.delete('a');
    strictEqual(sp.size, 1);
});

// --- 15. URLSearchParams: forEach -----------------------------------------

Deno.test('URL: searchParams forEach visits entries', () => {
    const sp = new URLSearchParams('a=1&b=2');
    const entries: string[] = [];
    sp.forEach((v, k) => entries.push(`${k}=${v}`));
    entries.sort();
    deepStrictEqual(entries, ['a=1', 'b=2']);
});

// --- 17. URLSearchParams: constructor from another URLSearchParams ---------

Deno.test('URL: URLSearchParams from another instance clones', () => {
    const sp1 = new URLSearchParams('a=1');
    const sp2 = new URLSearchParams(sp1);
    sp2.set('a', '99');
    strictEqual(sp1.get('a'), '1', 'clone must be independent');
    strictEqual(sp2.get('a'), '99');
});

// --- 19. URL canParse static -----------------------------------------------

Deno.test('URL.canParse validates URL strings', () => {
    ok(URL.canParse('http://x.com/'));
    ok(URL.canParse('https://x.com:443/p?q=1'));
    ok(!URL.canParse('not a url'));
    ok(!URL.canParse('http://[')); // invalid host
});

// --- 20. URL.parse static returns null on invalid -------------------------

Deno.test('URL.parse returns null on invalid, URL on valid', () => {
    ok(URL.parse('http://x.com/') instanceof URL);
    strictEqual(URL.parse('not a url'), null);
});

// --- 23. URL: setting host updates hostname + port -----------------------

Deno.test('URL: setting host updates hostname', () => {
    const u = new URL('http://x.com/');
    u.host = 'y.com:9090';
    strictEqual(u.hostname, 'y.com');
    strictEqual(u.port, '9090');
    strictEqual(u.host, 'y.com:9090');
});

Deno.test('URL: non-special host setter splits at the first port delimiter', () => {
    const url = new URL('foo://old.test:8080/a');

    url.host = 'new.test:123';
    strictEqual(url.href, 'foo://new.test:123/a');

    url.host = 'bad-port.test:bad';
    strictEqual(url.href, 'foo://bad-port.test:123/a');
    url.host = 'overflow.test:65536';
    strictEqual(url.href, 'foo://overflow.test:123/a');

    url.host = 'multiple-colons.test:12:34';
    strictEqual(url.href, 'foo://multiple-colons.test:12/a');
});

// --- 24. URL: setting hostname alone does not drop port -------------------

Deno.test('URL: setting hostname alone retains port', () => {
    const u = new URL('http://x.com:8080/');
    u.hostname = 'y.com';
    strictEqual(u.hostname, 'y.com');
    strictEqual(u.port, '8080');
});

// --- 25. URL: setting port alone ------------------------------------------

Deno.test('URL: setting port alone', () => {
    const u = new URL('http://x.com/');
    u.port = '9999';
    strictEqual(u.port, '9999');
    strictEqual(u.host, 'x.com:9999');
});

Deno.test('URL upstream: invalid and default ports follow WHATWG semantics', () => {
    for (const input of [
        `https://baz.qat:${2 ** 16}`,
        'https://baz.qat:-32',
        'https://baz.qat:deno',
        'https://baz.qat:9land',
        'https://baz.qat:10.5',
    ]) {
        throws(() => new URL(input), TypeError);
    }

    strictEqual(new URL('https://baz.qat:65535').port, '65535');
    strictEqual(new URL('https://baz.qat:0').port, '0');

    const invalidAssignment = new URL('https://deno.land:3000');
    invalidAssignment.port = `${2 ** 16}`;
    strictEqual(invalidAssignment.port, '3000');

    const ftp = new URL('ftp://baz.qat:21');
    strictEqual(ftp.port, '');
    ftp.port = '3500';
    strictEqual(ftp.port, '3500');
    ftp.port = '21';
    strictEqual(ftp.port, '');

    const https = new URL('https://baz.qat:443');
    strictEqual(https.port, '');
    https.port = '3500';
    strictEqual(https.port, '3500');
    https.port = '443';
    strictEqual(https.port, '');
    https.protocol = 'http';
    strictEqual(https.port, '');
});

Deno.test('URL upstream: URL object input is copied and port changes affect only receiver', () => {
    const original = new URL('http://google.com/');
    const copy = new URL(original as unknown as string);
    copy.port = '123';
    strictEqual(original.port, '');
    strictEqual(copy.port, '123');

    const nested = new URL(new URL('https://foo:bar@baz.qat:8000/qux/quux?foo=bar&baz=12#qat'));
    strictEqual(nested.href, 'https://foo:bar@baz.qat:8000/qux/quux?foo=bar&baz=12#qat');
});

// --- 27. URL: toJSON returns href ----------------------------------------

Deno.test('URL: toJSON returns href', () => {
    const u = new URL('http://x.com/p?q=1');
    strictEqual(u.toJSON(), u.href);
});

// --- 28. URL: href setter re-parses --------------------------------------

Deno.test('URL: href setter re-parses entire URL', () => {
    const u = new URL('http://x.com/a');
    u.href = 'https://y.com:8443/b?c=3#d';
    strictEqual(u.protocol, 'https:');
    strictEqual(u.host, 'y.com:8443');
    strictEqual(u.pathname, '/b');
    strictEqual(u.search, '?c=3');
    strictEqual(u.hash, '#d');
});

Deno.test('URL: href setter stringifies non-string inputs', () => {
    const url = new URL('http://x.com/a');
    (url as unknown as { href: unknown }).href = { toString: () => 'https://y.com/123' };
    strictEqual(url.href, 'https://y.com/123');
});

Deno.test('URL upstream: Deno.inspect preserves explicit empty query without exposing searchParams', () => {
    const url = new URL('http://example.com/?');
    strictEqual(url.href, 'http://example.com/?');
    strictEqual(url.search, '');
    strictEqual(
        Deno.inspect(url, { colors: false }),
        `URL {
  href: "http://example.com/?",
  origin: "http://example.com",
  protocol: "http:",
  username: "",
  password: "",
  host: "example.com",
  hostname: "example.com",
  port: "",
  pathname: "/",
  hash: "",
  search: ""
}`,
    );

    url.searchParams.append('remove', 'me');
    strictEqual(url.href, 'http://example.com/?remove=me');
    url.searchParams.delete('remove');
    strictEqual(url.href, 'http://example.com/');
});

// --- helper ---------------------------------------------------------------

Deno.test('URL: file host state handles Windows drive letters and localhost', () => {
    // A drive letter in host position is a path, not a host.
    strictEqual(new URL('file://C:/x').href, 'file:///C:/x');
    strictEqual(new URL('file://C:/x').host, '');
    strictEqual(new URL('file://C:/x').pathname, '/C:/x');
    strictEqual(new URL('file://C|/x').href, 'file:///C:/x');

    // `localhost` becomes the empty host for file: only.
    strictEqual(new URL('file://localhost/C:/x').href, 'file:///C:/x');
    strictEqual(new URL('file://LOCALHOST/C:/x').href, 'file:///C:/x');
    strictEqual(new URL('http://localhost/x').host, 'localhost');

    // A real UNC host is preserved.
    strictEqual(new URL('file://server/share/f').host, 'server');

    // `C|` normalizes to `C:`, and backslashes are path separators.
    strictEqual(new URL('file:///C|/x').pathname, '/C:/x');
    strictEqual(new URL('file:///C:' + '\\' + 'x' + '\\' + 'y').pathname, '/C:/x/y');
});

Deno.test('URL: backslash is a path separator only for special schemes', () => {
    strictEqual(new URL('http://a.com/a' + '\\' + 'b').pathname, '/a/b');
    strictEqual(new URL('file:///a' + '\\' + 'b').pathname, '/a/b');
    // Non-special schemes keep it as literal path data, including through the setter.
    const nonSpecial = new URL('abc://h/a' + '\\' + 'b');
    strictEqual(nonSpecial.pathname, '/a' + '\\' + 'b');
    strictEqual(nonSpecial.href, 'abc://h/a' + '\\' + 'b');
    nonSpecial.pathname = '/c' + '\\' + 'd';
    strictEqual(nonSpecial.href, 'abc://h/c' + '\\' + 'd');
    // Query and fragment are never rewritten.
    strictEqual(new URL('http://a.com/?q=a' + '\\' + 'b').search, '?q=a' + '\\' + 'b');
    strictEqual(new URL('http://a.com/#a' + '\\' + 'b').hash, '#a' + '\\' + 'b');
});

Deno.test('URL: opaque paths serialize verbatim without a leading slash', () => {
    strictEqual(new URL('data:text/plain,hi').href, 'data:text/plain,hi');
    strictEqual(new URL('data:text/plain,hi').pathname, 'text/plain,hi');
    strictEqual(new URL('data:text/plain;base64,aGk=').href, 'data:text/plain;base64,aGk=');
    strictEqual(new URL('mailto:a@b.com').pathname, 'a@b.com');
    strictEqual(new URL('javascript:alert(1)').href, 'javascript:alert(1)');
    strictEqual(new URL('abc:opaque/thing').pathname, 'opaque/thing');
    // A blob: URL keeps its inner origin intact.
    strictEqual(new URL('blob:http://a.com/uuid-1').href, 'blob:http://a.com/uuid-1');
    strictEqual(new URL('blob:http://a.com/uuid-1').pathname, 'http://a.com/uuid-1');

    // Query and fragment still split off an opaque path.
    const u = new URL('data:text/plain,a?b#c');
    strictEqual(u.pathname, 'text/plain,a');
    strictEqual(u.search, '?b');
    strictEqual(u.hash, '#c');

    // The pathname setter is a no-op on an opaque path.
    const d = new URL('data:text/plain,hi');
    d.pathname = '/other';
    strictEqual(d.href, 'data:text/plain,hi');

    // A slashed non-special scheme still has a normal path.
    strictEqual(new URL('abc://h/p').pathname, '/p');
});
