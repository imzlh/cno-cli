import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { Readable } from 'node:stream';
import { arrayBuffer, blob, buffer, json, text } from 'node:stream/consumers';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';

Deno.test('stream.consumers: text decodes split bytes without re-encoding strings', async () => {
    const value = await text(Readable.from(['hello ', Buffer.from('world')]));
    strictEqual(value, 'hello world');
    const encoded = encodeUtf8('\uFEFF汉字 € 😀\uFEFF');
    for (let first = 0; first <= encoded.length; first++) {
        for (let second = first; second <= encoded.length; second++) {
            const chunks = [encoded.subarray(0, first), encoded.subarray(first, second), encoded.subarray(second)];
            strictEqual(await text(Readable.from(chunks)), '汉字 € 😀\uFEFF');
        }
    }
    for (const [chunks, expected] of [
        [[], ''],
        [['\ud800'], '\ud800'],
        [[Uint8Array.of(0xe2), 'X', Uint8Array.of(0x82, 0xac)], 'X€'],
        [[Uint8Array.of(0xe2), undefined, Uint8Array.of(0x82)], '�'],
        [[Uint8Array.of(0xed, 0xa0, 0x80)], '���'],
        [[Uint8Array.of(0xe2, 0x82), Uint8Array.of(0x41)], '�A'],
    ] as const) {
        strictEqual(await text((async function* () { yield* chunks; })()), expected);
    }

    const backing = encodeUtf8('xpayloady');
    const inputs: unknown[] = [
        backing.subarray(1, 8),
        new DataView(backing.buffer, backing.byteOffset + 1, 7),
        encodeUtf8('payload').buffer,
    ];
    if (typeof SharedArrayBuffer === 'function') {
        const shared = new SharedArrayBuffer(7);
        new Uint8Array(shared).set(encodeUtf8('payload'));
        inputs.push(shared, new Uint8Array(shared), new DataView(shared));
    }
    for (const input of inputs) {
        strictEqual(await text((async function* () { yield input; })()), 'payload');
    }
    const detached = new ArrayBuffer(4);
    const detachedView = new Uint8Array(detached);
    const detachedDataView = new DataView(detached);
    detached.transfer();
    for (const input of [detached, detachedView, detachedDataView]) {
        strictEqual(await text((async function* () {
            yield Uint8Array.of(0xe2);
            yield input;
            yield Uint8Array.of(0x82, 0xac);
        })()), '€');
    }
});

Deno.test('stream.consumers: buffer consumes async iterable mixed chunks', async () => {
    async function* chunks() {
        yield 'a';
        yield new Uint8Array([0x62]);
        yield new DataView(new Uint8Array([0x63]).buffer);
    }

    const value = await buffer(chunks());
    ok(Buffer.isBuffer(value));
    strictEqual(value.toString(), 'abc');
});

Deno.test('stream.consumers: arrayBuffer returns a trimmed standalone buffer', async () => {
    const source = Buffer.from('xxpayloadyy');
    const view = source.subarray(2, 9);
    const value = await arrayBuffer(Readable.from([view]));
    const bytes = new Uint8Array(value);

    strictEqual(value.byteLength, 7);
    strictEqual(decodeUtf8(bytes), 'payload');
});

Deno.test('stream.consumers: json parses chunked JSON text', async () => {
    const value = await json(Readable.from(['{"ok":', 'true,', '"items":[1,2]}']));
    deepStrictEqual(value, { ok: true, items: [1, 2] });
    const encoded = encodeUtf8('\uFEFF{"name":"汉字"}');
    deepStrictEqual(await json(Readable.from(Array.from(encoded, byte => Uint8Array.of(byte)))), { name: '汉字' });
});

Deno.test('stream.consumers: blob consumes Web ReadableStream chunks', async () => {
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(encodeUtf8('web '));
            controller.enqueue(new Blob(['blob']));
            controller.close();
        },
    });

    const value = await blob(stream);
    strictEqual(value.size, 8);
    strictEqual(await value.text(), 'web blob');
});

Deno.test('stream.consumers: invalid stream argument rejects with TypeError', async () => {
    await rejects(text({} as unknown as Readable), TypeError);
    for (const input of [null, false, 0, {}, new Blob(['invalid']), Symbol('invalid')]) {
        let finalized = 0;
        let visitedAfterFailure = false;
        const source = (async function* () {
            try {
                yield Uint8Array.of(0xe2);
                yield input;
                visitedAfterFailure = true;
            } finally {
                finalized++;
            }
        })();
        await rejects(text(source), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        strictEqual(finalized, 1);
        strictEqual(visitedAfterFailure, false);
    }
});

Deno.test('stream.consumers: Node Readable errors reject pending consumers', async () => {
    const reason = new Error('read-failed');
    const readable = new Readable({
        read() {
            this.push('before');
            this.destroy(reason);
        },
    });

    await rejects(text(readable), (error: unknown) => error === reason);
    let finalized = 0;
    const source = (async function* () {
        try {
            yield Uint8Array.of(0xe2);
            throw reason;
        } finally {
            finalized++;
        }
    })();
    await rejects(text(source), (error: unknown) => error === reason);
    strictEqual(finalized, 1);
});
