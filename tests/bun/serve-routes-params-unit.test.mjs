// @cno-host: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { host, serve } from './serve-fixture.mjs';

/** A minimal stand-in for a real BunFile via the serve-target protocol. */
function fakeBunFile(body, { exists = true, contentType = 'text/plain' } = {}) {
    return {
        [Symbol.for('cno.bun-file.serve-target')]() {
            return { path: '/fake', exists, contentType, stream: () => body.body };
        },
    };
}

test('serve params: request.params is a read-only non-enumerable own property', async t => {
    const mock = host(t, 43113);
    const observed = [];
    const server = serve({
        routes: {
            '/exact': request => {
                observed.push(Object.getOwnPropertyDescriptor(request, 'params'));
                return new Response('ok');
            },
            '/users/:id': request => {
                observed.push(Object.getOwnPropertyDescriptor(request, 'params'));
                return new Response('ok');
            },
            '/*': request => {
                observed.push(Object.getOwnPropertyDescriptor(request, 'params'));
                return new Response('ok');
            },
        },
    });
    for (const path of ['/exact', '/users/5', '/anything/else']) {
        assert.equal(await (await mock.request(path)).text(), 'ok', path);
    }
    assert.equal(observed.length, 3);
    const expectedValues = [{}, { id: '5' }, {}];
    for (const [index, descriptor] of observed.entries()) {
        assert.equal(descriptor.enumerable, false, index);
        assert.equal(descriptor.writable, false, index);
        assert.equal(descriptor.configurable, true, index);
        // Wildcard and exact routes expose empty params; only ":name" segments
        // capture values, matching Bun's BunRequest types.
        assert.deepEqual(descriptor.value, expectedValues[index]);
    }
    await server.stop();
});

test('serve params: exact routes beat parameter routes beat wildcards', async t => {
    const mock = host(t, 43113);
    const server = serve({
        routes: {
            '/api/users': () => new Response('exact'),
            '/api/users/:id': () => new Response('param'),
            '/api/*': () => new Response('api-wildcard'),
            '/*': () => new Response('catchall'),
            '/deep/a/:b/c': () => new Response('deep-param'),
            '/deep/:x/y/c': () => new Response('one-static'),
            '/deep/*': () => new Response('deep-wildcard'),
        },
        fetch: () => new Response('fallback', { status: 410 }),
    });
    assert.equal(await (await mock.request('/api/users')).text(), 'exact');
    assert.equal(await (await mock.request('/api/users/9')).text(), 'param');
    assert.equal(await (await mock.request('/api/other')).text(), 'api-wildcard');
    // '/api/users/9/extra' still starts with '/api/', so the API wildcard wins
    // over the global catch-all.
    assert.equal(await (await mock.request('/api/users/9/extra')).text(), 'api-wildcard');
    assert.equal(await (await mock.request('/anything')).text(), 'catchall');
    assert.equal(await (await mock.request('/')).text(), 'catchall');
    assert.equal(await (await mock.request('/deep/a/x/c')).text(), 'deep-param');
    assert.equal(await (await mock.request('/deep/x/y/c')).text(), 'one-static');
    assert.equal(await (await mock.request('/deep/a/b/c/d')).text(), 'deep-wildcard');
    await server.stop();
});

test('serve params: static segment position wins independently of registration order', async t => {
    const mock = host(t, 43113);
    const cases = [
        {
            path: '/deep/a/y/c',
            first: ['/deep/a/:b/c', 'early-static'],
            second: ['/deep/:x/y/c', 'late-static'],
            expected: 'early-static',
        },
        {
            path: '/a/b/c/d',
            first: ['/a/:x/c/:y', 'first'],
            second: ['/a/b/:x/:y', 'second'],
            expected: 'second',
        },
        {
            path: '/foo/bar/baz',
            first: ['/:a/:b/baz', 'first'],
            second: ['/:a/bar/:c', 'second'],
            expected: 'second',
        },
        {
            path: '/foo/bar',
            first: ['/foo/*', 'static-wildcard'],
            second: ['/:bucket/:id', 'parameter'],
            expected: 'static-wildcard',
        },
    ];

    for (const item of cases) {
        for (const routes of [
            { [item.first[0]]: () => new Response(item.first[1]), [item.second[0]]: () => new Response(item.second[1]) },
            { [item.second[0]]: () => new Response(item.second[1]), [item.first[0]]: () => new Response(item.first[1]) },
        ]) {
            const server = serve({ routes });
            assert.equal(await (await mock.request(item.path)).text(), item.expected);
            await server.stop();
        }
    }
});

test('serve params: disabled routes fall through to fetch and shadow later patterns', async t => {
    const mock = host(t, 43113);
    const server = serve({
        routes: {
            '/users/:id': false,
            '/users/*': () => new Response('wildcard-ran'),
            '/disabled': false,
        },
        fetch: () => new Response('fallback', { status: 409 }),
    });
    // A false route disables the whole path: the wildcard never runs.
    assert.equal((await mock.request('/users/5')).status, 409);
    assert.equal(await (await mock.request('/users/5/extra')).text(), 'wildcard-ran');
    assert.equal((await mock.request('/disabled')).status, 409);
    await server.stop();
});

test('serve params: dynamic method maps dispatch methods and implicit HEAD', async t => {
    const mock = host(t, 43113);
    const server = serve({
        routes: {
            '/users/:id': {
                GET: request => new Response(`get:${request.params.id}`),
                POST: async request => new Response(`post:${request.params.id}:${await request.text()}`),
            },
            '/both/:id': {
                GET: () => new Response('get'),
                HEAD: () => new Response(null, { status: 202 }),
            },
        },
        fetch: () => new Response('fallback', { status: 418 }),
    });
    assert.equal(await (await mock.request('/users/1')).text(), 'get:1');
    assert.equal(await (await mock.request('/users/1', 'POST')).text(), 'post:1:');
    assert.equal((await mock.request('/users/1', 'DELETE')).status, 418);
    // Implicit HEAD runs the GET handler; the mock bypasses the HTTP layer
    // that would discard the body, so only the status is asserted here.
    const head = await mock.request('/users/1', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal((await mock.request('/both/1', 'HEAD')).status, 202);
    await server.stop();
});

test('serve params: matching specificity groups resolve methods before falling through', async t => {
    const mock = host(t, 43113);
    const server = serve({
        routes: {
            '/users/:first': {
                GET: request => new Response(`first:${request.params.first}`),
                PUT: request => new Response(`first-put:${request.params.first}`),
            },
            '/users/:second': {
                GET: request => new Response(`second-get:${request.params.second}`),
                POST: request => new Response(`second:${request.params.second}`),
            },
            '/users/:third': {
                GET: request => new Response(`third-get:${request.params.third}`),
                DELETE: request => new Response(`third-delete:${request.params.third}`),
            },
            '/files/static/:name': {
                GET: () => new Response('specific-get'),
            },
            '/files/:bucket/:name': {
                POST: request => new Response(`lower-post:${request.params.bucket}:${request.params.name}`),
            },
            '/boundary/closed/:id': false,
            '/boundary/open/:id': {
                GET: request => new Response(`open:${request.params.id}`),
            },
            '/reverse/open/:id': {
                GET: request => new Response(`reverse:${request.params.id}`),
            },
            '/reverse/closed/:id': false,
            '/head/:first': {
                HEAD: () => new Response('explicit-head-first'),
            },
            '/head/:second': {
                GET: request => new Response(`implicit-head-latest:${request.params.second}`),
            },
            '/head-explicit/:first': {
                GET: () => new Response('get-only'),
            },
            '/head-explicit/:second': {
                HEAD: () => new Response('explicit-head'),
            },
            '/exact/:id': {
                POST: request => new Response(`dynamic-post:${request.params.id}`),
            },
            '/exact/9': {
                GET: () => new Response('exact-get'),
            },
            '/exact/:blocked': {
                DELETE: () => new Response('dynamic-delete'),
            },
            '/exact/10': false,
            '/disabled/:first': {
                GET: () => new Response('disabled-group-get'),
                HEAD: () => new Response('disabled-group-head'),
            },
            '/disabled/:second': false,
            '/disabled/*': () => new Response('disabled-wildcard'),
            '/mixed/:first': request => new Response(`generic:${request.params.first}`),
            '/mixed/:second': {
                GET: request => new Response(`mapped:${request.params.second}`),
            },
        },
        fetch: () => new Response('fallback', { status: 418 }),
    });

    assert.equal(await (await mock.request('/users/7')).text(), 'third-get:7');
    assert.equal(await (await mock.request('/users/8', 'POST')).text(), 'second:8');
    assert.equal(await (await mock.request('/users/8', 'PUT')).text(), 'first-put:8');
    assert.equal(await (await mock.request('/users/8', 'DELETE')).text(), 'third-delete:8');
    assert.equal(await (await mock.request('/mixed/5')).text(), 'mapped:5');
    assert.equal(await (await mock.request('/mixed/6', 'POST')).text(), 'generic:6');
    for (const method of ['GET', 'HEAD']) {
        assert.equal(await (await mock.request('/boundary/open/7', method)).text(), 'open:7');
        assert.equal(await (await mock.request('/reverse/open/8', method)).text(), 'reverse:8');
    }
    assert.equal(await (await mock.request('/files/static/logo', 'POST')).text(), 'lower-post:static:logo');
    assert.equal(await (await mock.request('/head/3', 'HEAD')).text(), 'implicit-head-latest:3');
    assert.equal(await (await mock.request('/head-explicit/3', 'HEAD')).text(), 'explicit-head');
    assert.equal(await (await mock.request('/exact/9', 'POST')).text(), 'dynamic-post:9');
    assert.equal((await mock.request('/exact/10', 'DELETE')).status, 418);
    assert.equal(await (await mock.request('/disabled/4')).text(), 'disabled-group-get');
    assert.equal((await mock.request('/disabled/4', 'POST')).status, 418);
    assert.equal((await mock.request('/disabled/4', 'HEAD')).status, 418);
    await server.stop();
});

test('serve params: pattern grammar accepts root params and mixed prefix wildcards', async t => {
    const mock = host(t, 43113);
    const server = serve({
        routes: {
            '/:lang': request => new Response(request.params.lang),
            '/users/:id/*': request => new Response(`rest:${request.params.id}:${new URL(request.url).pathname}`),
        },
    });
    assert.equal(await (await mock.request('/en')).text(), 'en');
    assert.equal((await mock.request('/')).status, 404);
    assert.equal(await (await mock.request('/users/7/a/b')).text(), 'rest:7:/users/7/a/b');
    assert.equal(await (await mock.request('/users/7/')).text(), 'rest:7:/users/7/');
    assert.equal((await mock.request('/users/7')).status, 404);
    await server.stop();
});

test('serve params: dynamic pattern count stays bounded', async t => {
    const mock = host(t, 43113);
    const many = Object.fromEntries(
        Array.from({ length: 1024 }, (_, index) => [`/p${index}/*`, () => new Response('ok')]),
    );
    const bounded = serve({ routes: many });
    assert.equal(await (await mock.request('/p1023/x')).text(), 'ok');
    await bounded.stop();
    const over = Object.fromEntries(
        Array.from({ length: 1025 }, (_, index) => [`/q${index}/*`, () => new Response('ok')]),
    );
    assert.throws(() => serve({ routes: over }), error => {
        assert.ok(error instanceof RangeError);
        assert.match(error.message, /1024 parameter and wildcard routes/);
        return true;
    });
    // The oversized table is rejected before the listener binds.
    assert.equal(mock.bindings.length, 1);
});

test('serve params: BunFile routes snapshot bodies eagerly with HEAD and 404 handling', async t => {
    const mock = host(t, 43113);
    const source = new Response('file-payload', { headers: { 'x-unused': 'yes' } });
    const server = serve({
        routes: {
            '/logo.png': fakeBunFile(source, { contentType: 'image/png' }),
            '/empty.bin': fakeBunFile(new Response(''), { contentType: 'application/octet-stream' }),
            '/missing.txt': fakeBunFile(new Response('unused'), { exists: false }),
            '/no-type': fakeBunFile(new Response('bytes'), { contentType: '' }),
        },
    });
    // Eager snapshot: the source body is consumed at registration.
    assert.equal(source.bodyUsed, true);
    const first = await mock.request('/logo.png');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-type'), 'image/png');
    assert.equal(await first.text(), 'file-payload');
    // Repeated requests reuse the snapshot; mutating one body does not leak.
    const second = await mock.request('/logo.png');
    const reader = second.body.getReader();
    const chunk = await reader.read();
    assert.ok(chunk.value.byteLength > 0);
    chunk.value[0] = 0x21;
    await reader.cancel();
    const third = await mock.request('/logo.png');
    assert.equal(await third.text(), 'file-payload');
    const head = await mock.request('/logo.png', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), 'image/png');
    assert.equal(await head.text(), '');
    const empty = await mock.request('/empty.bin');
    assert.equal(empty.status, 200);
    assert.equal(await empty.text(), '');
    assert.equal((await mock.request('/missing.txt')).status, 404);
    const untyped = await mock.request('/no-type');
    assert.equal(untyped.headers.get('content-type'), null);
    assert.equal(await untyped.text(), 'bytes');
    await server.stop();
});

test('serve params: replacement and stop release BunFile snapshot state', { timeout: 5000 }, async t => {
    const mock = host(t, 43113);
    for (const action of ['reload', 'stop']) {
        let controller;
        // The cancel hook makes the trailing assertion real: the pending
        // response must drain to completion, not get force-cancelled.
        const stream = new ReadableStream({
            start(c) { controller = c; },
            cancel() { cancelled = true; },
        });
        const source = new Response('unused');
        let cancelled = false;
        const file = {
            [Symbol.for('cno.bun-file.serve-target')]() {
                return {
                    path: '/pending',
                    exists: true,
                    contentType: 'text/plain',
                    stream: () => stream,
                };
            },
        };
        const server = serve({ routes: { '/pending': file, '/origin': source } });
        const pending = mock.request('/pending');
        if (action === 'reload') server.reload({ routes: {} });
        else await server.stop();
        await new Promise(resolve => setImmediate(resolve));
        // The snapshot reader is cancelled once the table is replaced or stopped.
        await controller.close();
        const response = await pending;
        assert.equal(await response.text(), '', action);
        assert.equal(await source.text(), 'unused', action);
        assert.equal(cancelled, false);
    }
    assert.equal(mock.bindings.length, 2);
});

test('serve params: descriptor objects without the protocol stay invalid', async t => {
    const mock = host(t, 43113);
    const bogus = [
        { path: '/x', exists: true, contentType: 'text/plain', stream: () => new Response('x').body },
        { [Symbol.for('cno.bun-file.serve-target')]: 42 },
        { [Symbol.for('cno.bun-file.serve-target')]() { return null; } },
        'string-value',
    ];
    for (const value of bogus) {
        assert.throws(() => serve({ routes: { '/bad': value } }), TypeError, String(value));
    }
    assert.equal(mock.bindings.length, 0);
});
