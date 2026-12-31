import { deepStrictEqual, strictEqual, throws } from 'node:assert';

Deno.test('webapi upstream: URLSearchParams form-url-encodes records and pairs', () => {
    strictEqual(
        new URLSearchParams({ str: 'this string has spaces in it' }).toString(),
        'str=this+string+has+spaces+in+it',
    );
    strictEqual(new URLSearchParams([['str', 'hello, world!']]).toString(), 'str=hello%2C+world%21');
    strictEqual(new URLSearchParams([['str', "'hello world'"]]).toString(), 'str=%27hello+world%27');
    strictEqual(new URLSearchParams([['str', '(hello world)']]).toString(), 'str=%28hello+world%29');
    strictEqual(new URLSearchParams([['str', 'hello~world']]).toString(), 'str=hello%7Eworld');
    const record = new URLSearchParams({ linefeed: '\n', tab: '\t' });
    strictEqual(record.get('linefeed'), '\n');
    strictEqual(record.get('tab'), '\t');
    strictEqual(record.toString(), 'linefeed=%0A&tab=%09');
});

Deno.test('webapi upstream: URLSearchParams decodes plus and malformed percent sequences', () => {
    let params = new URLSearchParams('q=a+b+c');
    strictEqual(params.toString(), 'q=a+b+c');
    strictEqual(params.get('q'), 'a b c');

    params = new URLSearchParams('id=0&value=%');
    strictEqual(params.get('id'), '0');
    strictEqual(params.get('value'), '%');

    for (const { query, expected } of [
        { query: 'b=%2sf%2a', expected: '%2sf*' },
        { query: 'b=%2%2af%2a', expected: '%2*f*' },
        { query: 'b=%%2a', expected: '%*' },
    ]) {
        strictEqual(new URLSearchParams(query).get('b'), expected);
    }
});

Deno.test('webapi upstream: URLSearchParams handles missing names values and empty pairs', () => {
    for (const { query, name, values, serialized } of [
        { query: '=4', name: '', values: ['4'], serialized: '=4' },
        { query: '4=', name: '4', values: [''], serialized: '4=' },
        { query: '4', name: '4', values: [''], serialized: '4=' },
        { query: '=value&=&=novalue', name: '', values: ['value', '', 'novalue'], serialized: '=value&=&=novalue' },
    ]) {
        const params = new URLSearchParams(query);
        strictEqual(params.get(name), values[0]);
        deepStrictEqual(params.getAll(name), values);
        strictEqual(params.toString(), serialized);
    }
    strictEqual(new URLSearchParams('c=4&&a=54&').toString(), 'c=4&a=54');
});

Deno.test('webapi upstream: URLSearchParams constructor validates iterable pair lengths', () => {
    throws(() => new URLSearchParams([['1'] as unknown as [string, string]]), TypeError);
    throws(() => new URLSearchParams([['1', '2', '3'] as unknown as [string, string]]), TypeError);

    const custom = {
        *[Symbol.iterator]() {
            yield [1, 2];
        },
    };
    const params = new URLSearchParams(custom as unknown as Iterable<[string, string]>);
    strictEqual(params.get('1'), '2');
});

Deno.test('webapi upstream: URLSearchParams methods validate required arguments', () => {
    const oneArgMethods = ['delete', 'getAll', 'get', 'has', 'forEach'] as const;
    const twoArgMethods = ['append', 'set'] as const;

    for (const method of oneArgMethods) {
        const params = new URLSearchParams();
        throws(() => Reflect.apply(params[method], params, []), TypeError);
    }

    for (const method of twoArgMethods) {
        const params = new URLSearchParams();
        throws(() => Reflect.apply(params[method], params, ['foo']), TypeError);
    }
});

Deno.test('webapi upstream: URLSearchParams operations use internal slots not overridden methods', () => {
    let appendCalls = 0;
    class CustomSearchParams extends URLSearchParams {
        override append(name: string, value: string) {
            appendCalls++;
            super.append(name, value);
        }
    }

    new CustomSearchParams('foo=bar');
    new CustomSearchParams([['foo', 'bar']]);
    const original = new CustomSearchParams({ foo: 'bar' });
    const copy = new CustomSearchParams(original);
    copy.set('foo', 'changed');
    strictEqual(original.get('foo'), 'bar');
    strictEqual(copy.get('foo'), 'changed');
    new CustomSearchParams().set('foo', 'bar');
    strictEqual(appendCalls, 0);

    class EmptyEntriesSearchParams extends URLSearchParams {
        override *entries(): URLSearchParamsIterator<[string, string]> {
            yield* [];
        }
    }

    const seen: string[] = [];
    new EmptyEntriesSearchParams({ foo: 'bar', baz: 'qux' }).forEach((value, key) => seen.push(`${key}=${value}`));
    deepStrictEqual(seen, ['foo=bar', 'baz=qux']);
});

Deno.test('webapi upstream: URLSearchParams iterators are live and sort is stable', () => {
    const params = new URLSearchParams('z=1&a=first&z=2');
    const entries = params.entries();
    deepStrictEqual(entries.next().value, ['z', '1']);
    params.append('a', 'second');
    params.append('m', 'middle');
    params.sort();

    strictEqual(params.toString(), 'a=first&a=second&m=middle&z=1&z=2');
    deepStrictEqual([...params], [
        ['a', 'first'],
        ['a', 'second'],
        ['m', 'middle'],
        ['z', '1'],
        ['z', '2'],
    ]);
    deepStrictEqual(entries.next().value, ['a', 'second']);
});

Deno.test('webapi upstream: URLSearchParams keys values and entry pairs follow live iterator semantics', () => {
    for (const method of ['keys', 'values']) {
        const params = new URLSearchParams('a=1');
        const iterator = method === 'keys' ? params.keys() : params.values();
        params.append('b', '2');
        strictEqual(iterator.next().value, method === 'keys' ? 'a' : '1');
        strictEqual(iterator.next().value, method === 'keys' ? 'b' : '2');
        strictEqual(iterator.next().done, true);
    }

    const entriesParams = new URLSearchParams('a=1&b=2');
    const entries = entriesParams.entries();
    const first = entries.next().value!;
    first[0] = 'x';
    first[1] = '9';
    strictEqual(entriesParams.toString(), 'a=1&b=2');
    entriesParams.delete('b');
    strictEqual(entries.next().done, true);
});

Deno.test('webapi upstream: URL searchParams object stays bound after search and href setters', () => {
    const url = new URL('http://example.test/path?a=1&q=a+b+c');
    const params = url.searchParams;
    strictEqual(params.get('a'), '1');
    strictEqual(params.get('q'), 'a b c');

    url.search = '?b=2&b=3';
    strictEqual(url.searchParams, params);
    strictEqual(params.get('a'), null);
    deepStrictEqual(params.getAll('b'), ['2', '3']);
    params.append('b', '4');
    strictEqual(params.get('b'), '2');
    deepStrictEqual(params.getAll('b'), ['2', '3', '4']);
    strictEqual(url.search, '?b=2&b=3&b=4');

    url.href = 'http://example.test/next?d=5';
    strictEqual(url.searchParams, params);
    deepStrictEqual([...params], [['d', '5']]);
    params.set('e', 'hello world & friends=you');
    strictEqual(params.get('e'), 'hello world & friends=you');
    strictEqual(url.href, 'http://example.test/next?d=5&e=hello+world+%26+friends%3Dyou');

    url.search = '';
    strictEqual(url.searchParams, params);
    strictEqual(params.size, 0);
    params.append('after', 'clear');
    strictEqual(url.search, '?after=clear');

    url.search = '?a=%20&b=~&a=3';
    strictEqual(params.get('a'), ' ');
    strictEqual(url.search, '?a=%20&b=~&a=3');
    const entries = params.entries();
    deepStrictEqual(entries.next().value, ['a', ' ']);
    params.set('a', 'a b');
    params.append('end', '+');
    deepStrictEqual([...entries], [['b', '~'], ['end', '+']]);
    strictEqual(new URL('#anchor', url).search, '?a=a+b&b=%7E&end=%2B');
    params.delete('b');
    url.href = 'https://example.test/reset?raw=%20';
    strictEqual(params.get('raw'), ' ');
    strictEqual(url.search, '?raw=%20');
    url.search = '?first=x&x=y&x=x&last=x';
    strictEqual(params.size, 4);
    strictEqual(params.has('x'), true);
    strictEqual(params.has('x', 'x'), true);
    strictEqual(params.has('x', 'last'), false);
    strictEqual(params.has('missing'), false);
    params.delete('x', 'x');
    strictEqual(params.size, 3);
    deepStrictEqual(params.getAll('x'), ['y']);
    params.set('x', 'z');
    strictEqual(url.search, '?first=x&x=z&last=x');
    params.append('x', 'again');
    params.delete('x');
    strictEqual(params.size, 2);
    strictEqual(url.search, '?first=x&last=x');
});
