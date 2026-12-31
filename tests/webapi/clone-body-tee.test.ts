import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { encodeUtf8 } from '../_helpers/bytes.ts';

function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            controller.enqueue(encodeUtf8(text));
            controller.close();
        },
    });
}

Deno.test('Body: buffered clones preserve metadata and consume independently in either order', async () => {
    const headers = { 'x-h': 'v', 'content-type': 'text/plain' };
    const response = new Response('payload', { status: 201, statusText: 'Made', headers });
    const request = new Request('http://x/p', { method: 'POST', body: 'payload', headers });
    for (const original of [request, response]) {
        const first = original.clone();
        const last = original.clone();
        if (first instanceof Response) deepStrictEqual([first.status, first.statusText], [201, 'Made']);
        else deepStrictEqual([first.method, first.url], ['POST', 'http://x/p']);
        deepStrictEqual([...first.headers], [...original.headers]);
        first.headers.set('x-h', 'changed');
        strictEqual(original.headers.get('x-h'), 'v');
        strictEqual(await first.text(), 'payload');
        strictEqual(original.bodyUsed, false);
        strictEqual(await original.text(), 'payload');
        throws(() => original.clone(), TypeError);
        strictEqual(await last.text(), 'payload');
    }
});

Deno.test('Body: consumed owners do not retain combined byte results', async () => {
    const engine = import.meta.use('engine');
    const timers = import.meta.use('timers');
    const tick = () => new Promise<void>(resolve => timers.setTimeout(resolve, 5));
    async function consume(asRequest: boolean): Promise<{ response: Response | Request; ref: WeakRef<Uint8Array> }> {
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(64 * 1024));
                controller.enqueue(new Uint8Array(64 * 1024));
                controller.close();
            },
        });
        const init = { method: 'POST', body, duplex: 'half' };
        const response = asRequest ? new Request('http://x/', init) : new Response(body);
        const bytes = await response.bytes();
        strictEqual(bytes.byteLength, 128 * 1024);
        return { response, ref: new WeakRef(bytes) };
    }
    const retained = await Promise.all([consume(false), consume(true)]);
    for (let index = 0; index < 6; index++) {
        await tick();
        engine.gc.run();
    }
    await tick();
    for (const { response, ref } of retained) {
        strictEqual(ref.deref(), undefined);
        strictEqual(response.bodyUsed, true);
        strictEqual(response.body!.locked, true);
    }
});

Deno.test('Body: cloning a stream snapshots each subview before the first consumer can change it', async () => {
    for (const cloneFirst of [false, true]) {
        for (const asRequest of [false, true]) {
            const view = Uint8Array.of(0, 1, 2, 3).subarray(1, 3);
            const body = new ReadableStream<Uint8Array>({
                start(controller) { controller.enqueue(view); controller.close(); },
            });
            const init = { method: 'POST', body, duplex: 'half' };
            const original = asRequest ? new Request('http://x/', init) : new Response(body);
            const copy = original.clone();
            const [leading, lagging] = cloneFirst ? [copy, original] : [original, copy];
            const reader = leading.body!.getReader();
            const chunk = (await reader.read()).value!;
            reader.releaseLock();
            throws(() => leading.clone(), TypeError);
            new Uint8Array(chunk.buffer).fill(9);
            strictEqual(lagging.bodyUsed, false);
            const other = (await lagging.body!.getReader().read()).value!;
            strictEqual(other.byteOffset, 1);
            deepStrictEqual(other, Uint8Array.of(1, 2));
            deepStrictEqual(new Uint8Array(other.buffer), Uint8Array.of(0, 1, 2, 3));
        }
    }
});

Deno.test('Body: stream consumption is shared while clone branches remain independent', async () => {
    const constructors = [
        (body: ReadableStream<Uint8Array> | null) => new Response(body),
        (body: ReadableStream<Uint8Array> | null) => new Request('http://x/', {
            method: 'POST', body, duplex: 'half',
        } as RequestInit),
    ];
    for (const construct of constructors) {
        const empty = construct(null);
        for (const method of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'] as const) {
            for (const receiver of [{}, undefined, null]) {
                await rejects(Reflect.apply(empty[method], receiver, []), TypeError);
            }
        }
        for (const action of ['locked', 'read', 'cancel', 'closed', 'errored'] as const) {
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    if (action === 'errored') controller.error(new Error('source failed'));
                    else controller.close();
                },
            });
            let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
            if (action === 'locked' || action === 'read') reader = stream.getReader();
            if (action === 'read') {
                await reader!.read();
                reader!.releaseLock();
            }
            if (action === 'cancel') await stream.cancel();
            if (action === 'locked' || action === 'read' || action === 'cancel') {
                throws(() => construct(stream), TypeError, action);
            } else {
                const body = construct(stream);
                strictEqual(body.bodyUsed, false, action);
                if (action === 'errored') await rejects(() => body.text(), /source failed/);
                else strictEqual(await body.text(), '');
                strictEqual(body.bodyUsed, true, action);
            }
            if (action === 'locked') reader!.releaseLock();
        }

        for (const source of [null, streamOf('PAYLOAD')]) {
            const body = construct(source);
            if (!source) {
                const clone = body.clone();
                strictEqual(clone.body, null);
                strictEqual(body.body, null);
                strictEqual(await clone.text(), '');
                strictEqual(await body.text(), '');
                strictEqual(await body.text(), '');
                strictEqual(body.bodyUsed, false);
                strictEqual(body.clone().body, null);
                continue;
            }
            const reader = body.body!.getReader();
            await rejects(() => body.text(), TypeError);
            await rejects(() => body.body!.cancel(), TypeError);
            throws(() => body.clone(), TypeError);
            strictEqual(body.bodyUsed, false);
            reader.releaseLock();
            const clone = body.clone();
            strictEqual(await clone.text(), 'PAYLOAD');
            strictEqual(body.bodyUsed, false);
            strictEqual(await body.text(), 'PAYLOAD');
        }
    }

    const stream = streamOf('SHARED');
    const response = new Response(stream);
    const request = new Request('http://x/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    const reader = ReadableStream.prototype.getReader.call(stream);
    const read = Object.getPrototypeOf(reader).read;
    await read.call(reader);
    reader.releaseLock();
    strictEqual(response.bodyUsed, true);
    strictEqual(request.bodyUsed, true);
    await rejects(() => response.text(), TypeError);
    await rejects(() => request.text(), TypeError);

    for (const bufferedBody of ['BUFFERED', new FormData()]) {
        const buffered = new Request('http://x/', { method: 'POST', body: bufferedBody });
        const shared = new Response(buffered.body);
        const reader = buffered.body!.getReader();
        await rejects(() => buffered.text(), TypeError);
        throws(() => buffered.clone(), TypeError);
        strictEqual(buffered.bodyUsed, false);
        reader.releaseLock();
        if (typeof bufferedBody === 'string') strictEqual(await buffered.text(), bufferedBody);
        else await buffered.formData();
        strictEqual(buffered.bodyUsed, true);
        strictEqual(shared.bodyUsed, true);
        throws(() => new Response(buffered.body), TypeError);
        await rejects(() => shared.text(), TypeError);
    }
});
