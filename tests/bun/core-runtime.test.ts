import { rejects, strictEqual, throws } from 'node:assert';
import { fetch as bunFetch, isMainThread, serve } from 'bun';

Deno.test({ name: 'bun: main-thread flag is true and fetch validates request options', timeout: 5000 }, async () => {
    strictEqual(isMainThread, true);
    throws(() => Reflect.construct(bunFetch as never, []), TypeError);
    await rejects(
        bunFetch('http://127.0.0.1/', { timeout: 1 } as BunFetchRequestInit),
        /unsupported Bun-specific option "timeout"/,
    );

    const server = serve({ port: 0, fetch: request => new Response(new URL(request.url).pathname) });
    try {
        for (const init of [undefined, false, 1, 'ignored', 1n, Symbol('ignored')]) {
            const response = await bunFetch(new URL('/bun-fetch', server.url), init as never);
            strictEqual(await response.text(), '/bun-fetch');
        }

        const getterError = new Error('proxy getter failed');
        const init = Object.defineProperty({}, 'proxy', {
            get() {
                throw getterError;
            },
        });
        await rejects(bunFetch(server.url, init), error => error === getterError);
    } finally {
        await server.stop();
    }
});
