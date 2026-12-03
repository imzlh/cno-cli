import { strictEqual } from 'node:assert';

Deno.test({ name: 'Deno lazy exports: listen and connect exchange bytes', timeout: 5000 }, async () => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    let client: Deno.Conn | undefined;
    let server: Deno.Conn | undefined;
    try {
        const accepted = listener.accept();
        client = await Deno.connect({ hostname: '127.0.0.1', port: (listener.addr as Deno.NetAddr).port });
        server = await accepted;
        await client.write(new Uint8Array([42]));
        const bytes = new Uint8Array(1);
        strictEqual(await server.read(bytes), 1);
        strictEqual(bytes[0], 42);
    } finally {
        client?.close();
        server?.close();
        listener.close();
    }
});

Deno.test({ name: 'Deno lazy exports: serve responds and shuts down', timeout: 5000 }, async () => {
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, () => new Response('lazy serve ready'));
    try {
        const response = await fetch(`http://127.0.0.1:${(server.addr as Deno.NetAddr).port}/`);
        strictEqual(await response.text(), 'lazy serve ready');
    } finally {
        await server.shutdown();
        await server.finished;
    }
});
