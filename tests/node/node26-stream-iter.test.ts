import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { getEventListeners, once } from 'node:events';
import { getDefaultHighWaterMark, Readable, Writable } from 'node:stream';
import {
    arrayBufferSync,
    bytes,
    bytesSync,
    dump,
    dumpSync,
    from,
    fromSync,
    merge,
    pull,
    pullSync,
    fromReadable,
    fromWritable,
    pipeTo,
    pipeToSync,
    tap,
    text,
    textSync,
    toReadable,
    toAsyncStreamable,
    toStreamable,
    toWritable,
} from 'node:stream/iter';
import {
    compressBrotli,
    compressBrotliSync,
    compressDeflateSync,
    compressGzip,
    compressGzipSync,
    compressZstd,
    compressZstdSync,
    decompressBrotli,
    decompressBrotliSync,
    decompressDeflateSync,
    decompressGzip,
    decompressGzipSync,
    decompressZstd,
    decompressZstdSync,
} from 'node:zlib/iter';
import { withTimeout } from '../_helpers/timeout';

Deno.test('node26 stream/iter: byte sources flatten into batches and consumers', async () => {
    async function* source() {
        yield 'hello ';
        yield [new Uint8Array([0x77, 0x6f]), 'rld'];
    }

    const batches: number[][][] = [];
    for await (const batch of from(source())) batches.push(batch.map(chunk => [...chunk]));

    deepStrictEqual(batches, [[[104, 101, 108, 108, 111, 32]], [[119, 111], [114, 108, 100]]]);
    strictEqual(await text(source()), 'hello world');
    const asyncBytes = await bytes(['a', new Uint8Array([0x62]), 'c']);
    deepStrictEqual([...asyncBytes], [0x61, 0x62, 0x63]);
    ok(!Buffer.isBuffer(asyncBytes));
    strictEqual(textSync(['sync ', ['bytes']]), 'sync bytes');
    const syncBytes = bytesSync(new Uint16Array([0x6261]));
    deepStrictEqual([...syncBytes], [0x61, 0x62]);
    ok(!Buffer.isBuffer(syncBytes));
    deepStrictEqual([...new Uint8Array(arrayBufferSync('buffer'))], [...Buffer.from('buffer')]);
});

Deno.test('node26 stream/iter: pull transforms batches and receives a final null', async () => {
    const seen: Array<number | null> = [];
    const transformed = pull(['a', 'b'], tap((batch) => {
        seen.push(batch?.length ?? null);
        return null;
    }));

    strictEqual(await text(transformed), 'ab');
    deepStrictEqual(seen, [1, 1, null]);

    const controller = new AbortController();
    let transformSignal: AbortSignal | undefined;
    async function* expanded() {
        yield 'abc';
        yield ['d', 'e'];
    }
    const output = pull('a', (batch, { signal }) => {
        transformSignal = signal;
        return batch && expanded();
    }, batch => batch && String(batch.length), { signal: controller.signal });
    strictEqual(await text(output), '3');
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
    controller.abort();
    strictEqual(transformSignal!.aborted, false);
});

Deno.test('node26 stream/iter: limits and aborts stop consumption', async () => {
    await rejects(() => bytes('too long', { limit: 3 }), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });

    const controller = new AbortController();
    const reason = new Error('stop');
    controller.abort(reason);
    await rejects(() => text('x', { signal: controller.signal }), error => error === reason);
    await rejects(() => dump([], { signal: controller.signal }), error => error === reason);
    throws(() => dumpSync(['α', 'β'], { limit: 3 }), { code: 'ERR_OUT_OF_RANGE' });
    throws(() => textSync(Uint8Array.of(0xff)), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
    strictEqual(textSync([Uint8Array.of(0xef, 0xbb, 0xbf, 0xe2), Uint8Array.of(0x82, 0xac)]), '€');
    throws(() => textSync('abc', { encoding: 'hex' }), { code: 'ERR_INVALID_ARG_VALUE' });
});

Deno.test('node26 stream/iter: streamable protocols retain batch boundaries and byte windows', async () => {
    const bytes = Uint8Array.of(9, 65, 66, 8);
    const source = {
        [toStreamable]() { return [bytes.subarray(1, 2), bytes.subarray(2, 3), ['C', ['D', 'E']]]; },
        [toAsyncStreamable]() { return Promise.resolve([['F', 'G'], 'H']); },
    };
    const sync = fromSync(source);
    deepStrictEqual(Array.from(sync, batch => batch.length), [2, 3]);
    strictEqual(textSync(sync), 'ABCDE');
    const converted = from(source);
    strictEqual(await text(converted), 'FGH');
    strictEqual(await text(converted), 'FGH');
    async function* nested() {
        yield ['a', ['b', 'c'], (async function* () { yield 'd'; yield ['e', 'f']; })(), 'g'];
    }
    const groups: string[] = [];
    for await (const group of from(nested())) groups.push(textSync(group));
    deepStrictEqual(groups, ['abc', 'd', 'ef', 'g']);
    const many = Array.from({ length: 257 }, () => bytes);
    deepStrictEqual(Array.from(fromSync(many), batch => batch.length), [128, 128, 1]);
    const seen: string[] = [];
    const count = pipeToSync(['a', ['b', 'c']], batch => batch && [batch, '!'], {
        writeSync() { throw new Error('batch was split'); },
        writevSync(batch) { seen.push(textSync(batch)); return batch.length; },
    });
    deepStrictEqual(seen, ['a!', 'bc!']);
    strictEqual(count, 5);
});

Deno.test('node26 stream/iter: merge pulls concurrently and closes pending peers on early exit or abort', async () => {
    let reads = 0;
    let closed = 0;
    const waiting = Promise.withResolvers<void>();
    const slow = {
        [Symbol.asyncIterator]() { return this; },
        next() {
            if (++reads === 3) waiting.resolve();
            return new Promise<IteratorResult<string>>(() => {});
        },
        async return() { closed++; return { done: true, value: undefined } as const; },
    };
    const reader = merge(slow, 'ready')[Symbol.asyncIterator]();
    strictEqual(textSync((await withTimeout(reader.next())).value), 'ready');
    await withTimeout(reader.return!());
    strictEqual(reads, 1);
    strictEqual(closed, 1);
    const controller = new AbortController();
    const pending = dump(merge(slow, slow, { signal: controller.signal }));
    await withTimeout(waiting.promise);
    const reason = new Error('cancel pending pulls');
    controller.abort(reason);
    await rejects(withTimeout(pending), error => error === reason);
    strictEqual(closed, 3);
    strictEqual(getEventListeners(controller.signal, 'abort').length, 0);

    const draining = new AbortController();
    const queued = merge([Uint8Array.of(65)], 'B', { signal: draining.signal })[Symbol.asyncIterator]();
    strictEqual(textSync((await queued.next()).value), 'A');
    draining.abort(reason);
    strictEqual(textSync((await queued.next()).value), 'B');
    strictEqual((await queued.next()).done, true);

    const single = new AbortController();
    const active = merge({
        [Symbol.asyncIterator]() { return this; },
        async next() { return { done: false, value: 'live' } as const; },
        return() { closed++; return new Promise<IteratorResult<string>>(() => {}); },
    }, { signal: single.signal })[Symbol.asyncIterator]();
    strictEqual(textSync((await active.next()).value), 'live');
    single.abort(reason);
    await rejects(withTimeout(active.next()), error => error === reason);
    strictEqual(closed, 4);
    strictEqual(getEventListeners(single.signal, 'abort').length, 0);
});

Deno.test('node26 stream/iter: teardown separates read errors, cancellation and cleanup failures', async () => {
    const failure = new Error('read');
    const cleanup = new Error('close');
    let returns = 0;
    const source = {
        [Symbol.asyncIterator]() { return this; },
        async next() { return { done: false, value: 'a' } as const; },
        async return(): Promise<never> { returns++; throw cleanup; },
    };
    const broken = { ...source, async next(): Promise<never> { throw failure; } };
    await rejects(text(broken), error => error === failure);
    strictEqual(returns, 0);
    const active = merge(source, [])[Symbol.asyncIterator]();
    strictEqual(textSync((await active.next()).value), 'a');
    await rejects(active.return!(), error => error === cleanup);
    strictEqual(returns, 1);
    const releasing = Promise.withResolvers<void>();
    const slower = { ...source, async return(): Promise<never> { await releasing.promise; throw new Error('late'); } };
    const faster = { ...source, async return(): Promise<never> { releasing.resolve(); throw cleanup; } };
    const combined = merge(slower, faster)[Symbol.asyncIterator]();
    strictEqual(textSync((await combined.next()).value), 'a');
    await rejects(withTimeout(combined.throw!(failure)), error =>
        error instanceof SuppressedError && error.error === failure && error.suppressed === cleanup);
    let transformSignal: AbortSignal | undefined;
    const stream = pull(source, (_batch, { signal }) => {
        transformSignal = signal;
        throw failure;
    });
    await rejects(dump(stream), error => error === failure);
    strictEqual(transformSignal!.reason, failure);
    strictEqual(returns, 2);
});

Deno.test('node26 stream/iter: pipe failure retains the primary error and releases the source', async () => {
    const reason = new Error('cannot write');
    let closed = false;
    function* source() {
        try { yield 'a'; yield 'b'; } finally { closed = true; }
    }
    const failures: unknown[] = [];
    const writer = {
        async write() { throw reason; },
        fail(error: unknown) { failures.push(error); throw new Error('secondary failure'); },
    };
    await rejects(pipeTo(source(), writer), error => error === reason);
    strictEqual(closed, true);
    await rejects(pipeTo('a', writer, { preventFail: true }), error => error === reason);
    deepStrictEqual(failures, [reason]);
    throws(() => pipeToSync('x', { writeSync: () => false }), { code: 'ERR_OUT_OF_RANGE' });
    const syncWriter = { writeSync: () => 1, endSync: () => -1, fail: writer.fail };
    throws(() => pipeToSync('x', syncWriter), { code: 'ERR_INVALID_STATE' });
    deepStrictEqual(failures, [reason]);
});

Deno.test('node26 stream/iter: detached bytes cannot silently change consumed or written counts', async () => {
    function* source() {
        const chunk = Uint8Array.of(65);
        yield [chunk];
        structuredClone(chunk.buffer, { transfer: [chunk.buffer] });
        yield 'b';
    }
    const invalid = { name: 'TypeError', code: 'ERR_INVALID_STATE' };
    await rejects(bytes(source()), invalid);
    throws(() => textSync(source()), invalid);
    const output = Uint8Array.of(65);
    await rejects(pipeTo([output, output], {
        async write() { throw new Error('batch was split'); },
        async writev() { structuredClone(output.buffer, { transfer: [output.buffer] }); },
    }), invalid);
});

Deno.test('node26 zlib/iter: compression produces output before EOF and releases interrupted input', () => {
    const visits: string[] = [];
    function* input() {
        try {
            visits.push('first');
            yield 'deflate ';
            visits.push('last');
            yield 'payload';
        } finally {
            visits.push('closed');
        }
    }
    const transform = compressDeflateSync();
    const reader = pullSync(input(), transform)[Symbol.iterator]();
    const head = reader.next();
    strictEqual(head.done, false);
    strictEqual(head.value[0].length, 2);
    deepStrictEqual(visits, ['first']);
    reader.return!();
    deepStrictEqual(visits, ['first', 'closed']);
    const restored = pullSync(input(), transform, decompressDeflateSync());
    strictEqual(textSync(restored), 'deflate payload');
    const options = { dictionary: Buffer.from('deflate payload'), windowBits: 10 };
    const packed = bytesSync(pullSync(input(), compressDeflateSync(options)));
    throws(() => dumpSync(pullSync(packed, decompressDeflateSync())), { code: 'Z_NEED_DICT', errno: 2 });
    const parts = [[packed.subarray(0, 3)], [packed.subarray(3)]];
    strictEqual(textSync(pullSync(parts, decompressDeflateSync(options))), 'deflate payload');
    throws(() => dumpSync(pullSync(input(), compressDeflateSync({ chunkSize: 12 }))), { code: 'ERR_OUT_OF_RANGE' });
});

Deno.test('node26 zlib/iter: gzip streams bounded batches across split members before validating the trailer', async () => {
    const member = bytesSync(pullSync('A'.repeat(65541), compressGzipSync()));
    const tail = await bytes(pull(['next ', 'member'], compressGzip()));
    const chunks = [[member], [tail.subarray(0, 1)], [tail.subarray(1)]];
    const decoded = Array.from(pullSync(chunks, decompressGzipSync({ chunkSize: 1024 })));
    deepStrictEqual(decoded.map(batch => batch.length), [64, 1, 1]);
    strictEqual(decoded[0].every(chunk => Buffer.isBuffer(chunk) && chunk.length === 1024), true);
    strictEqual(textSync(decoded[1]), 'AAAAA');
    strictEqual(textSync(decoded[2]), 'next member');
    strictEqual(await text(pull(chunks, decompressGzip())), 'A'.repeat(65541) + 'next member');
    strictEqual(textSync(pullSync([tail, Uint8Array.of(0), tail], decompressGzipSync())), 'next membernext member');

    const trailer = tail.slice(-8);
    trailer[0] ^= 1;
    const bad = pull([[tail.subarray(0, -8)], [trailer]], decompressGzip())[Symbol.asyncIterator]();
    strictEqual(textSync((await bad.next()).value), 'next member');
    await rejects(bad.next(), { code: 'Z_DATA_ERROR', errno: -3 });
    throws(() => dumpSync(pullSync(member.subarray(0, -1), decompressGzipSync())), { code: 'Z_BUF_ERROR' });
});

Deno.test('node26 zlib/iter: Brotli decodes split inputs and rejects incomplete data', async () => {
    if (!import.meta.use('brotli')) {
        const unavailable = { code: 'ERR_METHOD_NOT_IMPLEMENTED' };
        throws(() => dumpSync(pullSync('input', compressBrotliSync())), unavailable);
        throws(() => dumpSync(pullSync('input', decompressBrotliSync())), unavailable);
        await rejects(dump(pull('input', compressBrotli())), unavailable);
        await rejects(dump(pull('input', decompressBrotli())), unavailable);
        return;
    }
    const payload = 'brotli '.repeat(100);
    const packed = bytesSync(pullSync([payload, 'tail'], compressBrotliSync({ params: { 1: 4 } })));
    const parts = Array.from(packed, byte => [Uint8Array.of(byte)]);
    strictEqual(await text(pull(parts, decompressBrotli())), payload + 'tail');
    throws(() => dumpSync(pullSync(parts.slice(0, -1), decompressBrotliSync())), { code: 'Z_BUF_ERROR' });
    throws(() => dumpSync(pullSync(Uint8Array.of(0xff), decompressBrotliSync())), { code: 'ERR__ERROR_FORMAT_PADDING_2', errno: -15 });
    if (import.meta.use('brotli')?.sharedDictionary) {
        const dictionary = Buffer.from('Brotli shared dictionary payload. '.repeat(10));
        const encoded = bytesSync(pullSync(dictionary, compressBrotliSync({ dictionary })));
        throws(() => dumpSync(pullSync(encoded, decompressBrotliSync())), { code: 'ERR__ERROR_FORMAT_DICTIONARY' });
        strictEqual(await text(pull(encoded, decompressBrotli({ dictionary }))), dictionary.toString());
    }
});

Deno.test('node26 zlib/iter: abort during compression preserves the caller reason', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    async function* source() {
        yield 'before abort';
        controller.abort(reason);
        yield 'after abort';
    }

    await rejects(
        () => text(pull(source(), compressGzip(), { signal: controller.signal })),
        error => error === reason,
    );

    const waiting = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let reads = 0;
    const stalled = {
        [Symbol.asyncIterator]() { return this; },
        async next(): Promise<IteratorResult<string>> {
            if (++reads === 1) return { done: false, value: 'ready' };
            waiting.resolve();
            return new Promise(() => {});
        },
        async return() { released.resolve(); return { done: true, value: undefined } as const; },
    };
    const reader = pull(stalled, compressGzip())[Symbol.asyncIterator]();
    const header = await withTimeout(reader.next());
    deepStrictEqual([...header.value[0].subarray(0, 2)], [0x1f, 0x8b]);
    await withTimeout(waiting.promise);
    await withTimeout(reader.return!());
    await withTimeout(released.promise);
    strictEqual(reads, 2);
});

Deno.test('node26 stream/iter: classic stream adapters cover common pipelines', async () => {
    strictEqual(await text(fromReadable(Readable.from(['classic ', 'readable']))), 'classic readable');
    strictEqual(await text(toReadable(from(['classic ', 'output']))), 'classic output');

    const chunks: Buffer[] = [];
    const classic = new Writable({
        write(chunk, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            callback();
        },
    });
    await pipeTo('writer adapter', fromWritable(classic));
    strictEqual(Buffer.concat(chunks).toString(), 'writer adapter');

    const writerChunks: Buffer[] = [];
    const writable = toWritable({
        async write(chunk) { writerChunks.push(Buffer.from(chunk)); },
    });
    const payload = Buffer.alloc(getDefaultHighWaterMark(false), 0x61);
    strictEqual(writable.write(payload), false);
    strictEqual(writable.writableNeedDrain, true);
    await once(writable, 'drain');
    strictEqual(writable.writableNeedDrain, false);
    writable.end('classic writable');
    await new Promise<void>((resolve, reject) => {
        writable.once('finish', resolve);
        writable.once('error', reject);
    });
    deepStrictEqual(writerChunks, [payload, Buffer.from('classic writable')]);
});

Deno.test('node26 zlib/iter: Zstd reassembles split frames and rejects truncated ones', async () => {
    if (!import.meta.use('zstd')) {
        const unavailable = { code: 'ERR_METHOD_NOT_IMPLEMENTED' };
        throws(() => dumpSync(pullSync('input', compressZstdSync())), unavailable);
        throws(() => dumpSync(pullSync('input', decompressZstdSync())), unavailable);
        await rejects(dump(pull('input', compressZstd())), unavailable);
        await rejects(dump(pull('input', decompressZstd())), unavailable);
        return;
    }
    const first = bytesSync(pullSync(['part ', 'one'], compressZstdSync({ pledgedSrcSize: 8 })));
    const second = await bytes(pull('part two', compressZstd({ params: { 100: 2 } })));
    const input = [first.subarray(0, 3), first.subarray(3), second];
    strictEqual(await text(pull(input, decompressZstd())), 'part onepart two');
    strictEqual(textSync(pullSync(input, decompressZstdSync())), 'part onepart two');
    await rejects(dump(pull(first.subarray(0, -1), decompressZstd())), { code: 'Z_BUF_ERROR' });
});
