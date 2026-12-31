import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';

let cacheId = 0;

async function withCache(run: (cache: Cache) => Promise<void>, prefix = 'cache'): Promise<void> {
    const name = `test-cache-${prefix}-${Deno.pid}-${Date.now()}-${cacheId++}`;
    const cache = await caches.open(name);
    try {
        await run(cache);
    } finally {
        await caches.delete(name);
    }
}

Deno.test('CacheStorage lifecycle and invalid cache keys', async () => {
    const name = `test-cache-storage-${Deno.pid}-${Date.now()}-${cacheId++}`;
    await caches.open(name);
    try {
        ok(await caches.has(name));
        ok(await caches.delete(name));
        strictEqual(await caches.has(name), false);
    } finally {
        await caches.delete(name);
    }

    throws(() => Reflect.construct(Cache, []), TypeError);
    throws(() => new Request('/a'), TypeError);
    await withCache(async (cache) => {
        await rejects(cache.put('/a', new Response('body')), TypeError);
        await rejects(cache.match('/a') as Promise<unknown>, TypeError);
        await rejects(cache.delete('/a') as Promise<unknown>, TypeError);
    }, 'invalid');
});

Deno.test('Cache keys round-trip across input types and overwrite in place', async () => {
    await withCache(async (cache) => {
        const stringUrl = 'https://example.com/string';
        strictEqual(await cache.match(stringUrl), undefined);
        await cache.put(stringUrl, new Response('string'));
        strictEqual(await (await cache.match(stringUrl))?.text(), 'string');
        strictEqual(await (await caches.match(stringUrl))?.text(), 'string');

        await cache.put(stringUrl, new Response('replacement'));
        strictEqual(await (await cache.match(stringUrl))?.text(), 'replacement');
        ok(await cache.delete(stringUrl));
        strictEqual(await cache.delete(stringUrl), false);

        const keys: Array<[URL | Request, string]> = [
            [new URL('https://example.com/url'), 'url'],
            [new Request('https://example.com/request'), 'request'],
        ];
        for (const [key, body] of keys) {
            await cache.put(key, new Response(body));
            strictEqual(await (await cache.match(key instanceof URL ? key.href : key.url))?.text(), body);
            ok(await cache.delete(key));
        }
    }, 'keys');
});

Deno.test('Cache Vary matching and keys preserve request ownership', async () => {
    await withCache(async (cache) => {
        await rejects(
            cache.put('https://example.com/star', new Response('bad', { headers: { Vary: '*' } })),
            TypeError,
        );

        const url = 'https://example.com/vary';
        await cache.put(
            new Request(url, { headers: { Accept: 'application/json' } }),
            Response.json({ message: 'ok' }, { headers: { Vary: 'Accept' } }),
        );
        strictEqual(await cache.match(url), undefined);
        strictEqual(
            await cache.match(new Request(url, { headers: { Accept: 'text/html' } })),
            undefined,
        );
        deepStrictEqual(
            await (await cache.match(new Request(url, { headers: { Accept: 'application/json' } })))?.json(),
            { message: 'ok' },
        );

        const [allKey] = await cache.keys();
        const [filteredKey] = await cache.keys(new Request(url, { headers: { Accept: 'application/json' } }));
        ok(allKey && filteredKey);
        allKey.headers.set('accept', 'text/html');
        filteredKey.headers.set('accept', 'text/html');
        deepStrictEqual(
            await (await cache.match(new Request(url, { headers: { Accept: 'application/json' } })))?.json(),
            { message: 'ok' },
        );
        strictEqual(await cache.match(new Request(url, { headers: { Accept: 'text/html' } })), undefined);

        const html = new Request(url, { headers: { Accept: 'text/html' } });
        deepStrictEqual(await (await cache.match(html, { ignoreVary: true }))?.json(), { message: 'ok' });
    }, 'vary');
});

Deno.test('Cache put handles consumption, failed bodies, and request methods', async () => {
    await withCache(async (cache) => {
        const response = new Response('consumed');
        const pendingPut = cache.put('https://example.com/consumed', response);
        await rejects(response.arrayBuffer(), TypeError);
        await pendingPut;
        strictEqual(await (await cache.match('https://example.com/consumed'))?.text(), 'consumed');

        const stream = new ReadableStream({
            start(controller) {
                controller.error(new Error('corrupt'));
            },
        });
        const failed = new Request('https://example.com/failed');
        await rejects(cache.put(failed, new Response(stream)), /corrupt/);
        strictEqual(await cache.match(failed), undefined);

        const postResponse = new Response('post-body');
        const post = new Request('https://example.com/post', { method: 'POST', body: 'request-body' });
        await rejects(cache.put(post, postResponse), TypeError);
        strictEqual(postResponse.bodyUsed, false);
        strictEqual(await cache.match('https://example.com/post'), undefined);
    }, 'put');
});

Deno.test('Cache put stores a response backed by a file resource', async () => {
    const name = `test-cache-resource-${Deno.pid}-${Date.now()}-${cacheId++}`;
    const path = await Deno.makeTempFile({ prefix: 'cno-cache-resource-', suffix: '.txt' });
    const payload = 'Contents'.repeat(1024);
    let file: Deno.FsFile | undefined;
    try {
        await Deno.writeTextFile(path, payload);
        file = await Deno.open(path);
        const cache = await caches.open(name);
        const request = new Request('https://example.com/file-resource');
        await cache.put(request, new Response(file.readable));
        strictEqual(await (await cache.match(request))?.text(), payload);
    } finally {
        file?.[Symbol.dispose]();
        await caches.delete(name);
        await Deno.remove(path).catch(() => {});
    }
});

Deno.test('Cache add and addAll validate methods and commit atomically', async () => {
    const originalFetch = globalThis.fetch;
    await withCache(async (cache) => {
        const seen: string[] = [];
        let fetchCalls = 0;
        globalThis.fetch = async (input: RequestInfo | URL) => {
            fetchCalls++;
            const request = input instanceof Request ? input : new Request(input);
            seen.push(`${request.method} ${request.url} ${request.headers.get('x-token')}`);
            const path = new URL(request.url).pathname;
            if (path === '/bad') return new Response('bad', { status: 500 });
            return new Response(`ok:${path}`);
        };

        try {
            const callerRequest = new Request('https://example.com/add', { headers: { 'x-token': 'yes' } });
            await cache.add(callerRequest);
            strictEqual(callerRequest.bodyUsed, false);
            strictEqual(await (await cache.match(callerRequest))?.text(), 'ok:/add');
            deepStrictEqual(seen, ['GET https://example.com/add yes']);

            await rejects(
                cache.add(new Request('https://example.com/post', { method: 'POST', body: 'body' })),
                TypeError,
            );
            strictEqual(fetchCalls, 1);
            await rejects(cache.add('https://example.com/bad'), TypeError);
            strictEqual(await cache.match('https://example.com/bad'), undefined);

            await rejects(cache.addAll(['https://example.com/one', 'https://example.com/bad']), TypeError);
            strictEqual(await cache.match('https://example.com/one'), undefined);

            await cache.addAll(['https://example.com/one', new Request('https://example.com/two')]);
            strictEqual(await (await cache.match('https://example.com/one'))?.text(), 'ok:/one');
            strictEqual(await (await cache.match('https://example.com/two'))?.text(), 'ok:/two');
        } finally {
            globalThis.fetch = originalFetch;
        }
    }, 'add');
});

Deno.test('Cache matching options keep order and ignore URL fragments', async () => {
    await withCache(async (cache) => {
        await cache.put('https://example.com/list?one#first', new Response('one'));
        await cache.put('https://example.com/list?two', new Response('two'));
        await cache.put('https://example.com/list/nested', new Response('nested'));
        await cache.put('https://example.com/list?empty', new Response(null, { status: 204 }));
        await cache.put('https://example.com/list?one#second', new Response('updated'));

        deepStrictEqual(
            await Promise.all((await cache.matchAll()).map((response) => response.text())),
            ['updated', 'two', 'nested', ''],
        );
        strictEqual((await cache.matchAll('https://example.com/list?missing')).length, 0);
        strictEqual((await cache.matchAll('https://example.com/list?missing', { ignoreSearch: true })).length, 3);
        strictEqual((await cache.keys('https://example.com/list?missing', { ignoreSearch: true })).length, 3);
        strictEqual(await (await cache.match('https://example.com/list?missing', { ignoreSearch: true }))?.text(), 'updated');
        strictEqual(await (await cache.match('https://example.com/list?one#third'))?.text(), 'updated');
        strictEqual((await cache.match('https://example.com/list?empty'))?.body, null);
        deepStrictEqual(
            (await cache.keys()).map((key) => key.url),
            ['https://example.com/list?one', 'https://example.com/list?two', 'https://example.com/list/nested', 'https://example.com/list?empty'],
        );

        const post = new Request('https://example.com/list?one', { method: 'POST', body: 'body' });
        strictEqual(await cache.match(post), undefined);
        ok(await cache.match(post, { ignoreMethod: true }));
        ok(await cache.delete('https://example.com/list?missing', { ignoreSearch: true }));
        deepStrictEqual(
            (await cache.keys()).map((key) => key.url),
            ['https://example.com/list/nested'],
        );
    }, 'options');
});

Deno.test('CacheStorage match selects cache names and query options', async () => {
    const firstName = `test-cache-storage-a-${Deno.pid}-${Date.now()}-${cacheId++}`;
    const secondName = `test-cache-storage-b-${Deno.pid}-${Date.now()}-${cacheId++}`;
    const first = await caches.open(firstName);
    const second = await caches.open(secondName);
    try {
        await first.put('https://example.com/shared?first', new Response('first'));
        await second.put('https://example.com/shared?second', new Response('second'));
        strictEqual(await (await caches.match('https://example.com/shared?second'))?.text(), 'second');
        strictEqual(
            await (await caches.match('https://example.com/shared?miss', { cacheName: secondName, ignoreSearch: true }))?.text(),
            'second',
        );
        strictEqual(
            await caches.match('https://example.com/shared?miss', { cacheName: 'missing', ignoreSearch: true }),
            undefined,
        );
    } finally {
        await caches.delete(firstName);
        await caches.delete(secondName);
    }
});
