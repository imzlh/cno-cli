import { deepStrictEqual, notStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import {
    Share,
    SyncShare,
    share,
    shareProtocol,
    shareSync,
    shareSyncProtocol,
    text,
    textSync,
} from 'node:stream/iter';

Deno.test('stream/iter: shared readers serialize pulls and join at the earliest unread batch', async () => {
    const visits: string[] = [];
    async function* source() {
        for (const part of ['a', 'b', 'c', 'd']) {
            visits.push(part);
            yield part;
        }
    }
    const shared = share(source());
    const fast = shared.pull()[Symbol.asyncIterator]();
    const other = shared.pull();
    strictEqual(shared.consumerCount, 2);
    deepStrictEqual(visits, []);
    const [first, second, copy] = await Promise.all([fast.next(), fast.next(), other[Symbol.asyncIterator]().next()]);
    deepStrictEqual(visits, ['a', 'b']);
    notStrictEqual(first.value, copy.value);
    strictEqual(first.value[0], copy.value[0]);
    strictEqual(textSync(second.value), 'b');
    const late = shared.pull(batch => batch && textSync(batch).toUpperCase());
    await fast.return!();
    deepStrictEqual(await Promise.all([text(late), text(other)]), ['BCD', 'bcd']);
    deepStrictEqual(visits, ['a', 'b', 'c', 'd']);
    strictEqual(shared.consumerCount, 0);
    strictEqual(await text(shared.pull()), '');
});

Deno.test('stream/iter: byte budgets detach only the strict reader and evict whole chunks', async () => {
    const shared = share(['界', 'end'], { budget: 3 });
    const fast = shared.pull()[Symbol.asyncIterator]();
    const slow = shared.pull();
    strictEqual(textSync((await fast.next()).value), '界');
    await rejects(fast.next(), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
    strictEqual(shared.consumerCount, 1);
    strictEqual(await text(slow), '界end');

    const sync = shareSync(['a', 'b'], { budget: 1 });
    const blocked = sync.pull()[Symbol.iterator]();
    const survivor = sync.pull();
    blocked.next();
    throws(() => blocked.next(), { code: 'ERR_OUT_OF_RANGE' });
    strictEqual(textSync(survivor), 'ab');
    for (const backpressure of ['drop-newest', 'unbounded'] as const) {
        throws(() => shareSync('a', { backpressure }), { code: 'ERR_INVALID_ARG_VALUE' });
    }

    const split = shareSync([['a', 'b', 'c', 'd', 'e']], { budget: 3, backpressure: 'drop-oldest' });
    const ahead = split.pull();
    const behind = split.pull();
    deepStrictEqual(Array.from(ahead, batch => textSync(batch)), ['ab', 'cd', 'e']);
    strictEqual(textSync(behind), 'e');
    strictEqual(split.consumerCount, 0);
});

Deno.test('stream/iter: backpressured pulls wake on the lagging reader leaving', async () => {
    for (const backpressure of ['drop-newest', 'unbounded'] as const) {
        const dropped = Promise.withResolvers<void>();
        async function* source() {
            yield 'a';
            dropped.resolve();
            yield 'b';
            yield 'c';
        }
        const shared = share(source(), { budget: 1, backpressure });
        const fast = shared.pull();
        const slow = shared.pull()[Symbol.asyncIterator]();
        const ahead = fast[Symbol.asyncIterator]();
        await ahead.next();
        const next = ahead.next();
        if (backpressure === 'drop-newest') await dropped.promise;
        await slow.return!();
        strictEqual(textSync((await next).value), backpressure === 'drop-newest' ? 'c' : 'b');
        strictEqual(await text(fast), backpressure === 'drop-newest' ? '' : 'c');
        strictEqual(shared.consumerCount, 0);
    }
});

Deno.test('stream/iter: per-reader abort detaches locally; factory abort closes a pending source once', async () => {
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<IteratorResult<string>>();
    let closed = 0;
    const factory = new AbortController();
    const local = new AbortController();
    const source = {
        [Symbol.asyncIterator]() {
            return {
                next() {
                    entered.resolve();
                    return pending.promise;
                },
                async return() {
                    closed++;
                    throw new Error('cleanup failed');
                },
            };
        },
    };
    const shared = share(source, { signal: factory.signal });
    const first = shared.pull({ signal: local.signal })[Symbol.asyncIterator]().next();
    const second = shared.pull()[Symbol.asyncIterator]().next();
    await entered.promise;
    const localReason = new Error('one reader');
    local.abort(localReason);
    await rejects(first, error => error === localReason);
    strictEqual(shared.consumerCount, 1);
    strictEqual(closed, 0);
    const reason = new Error('all readers');
    factory.abort(reason);
    await rejects(second, error => error === reason);
    shared.cancel(new Error('ignored'));
    pending.resolve({ done: false, value: 'late' });
    await rejects(text(shared.pull()), error => error === reason);
    strictEqual(shared.consumerCount, 0);
    strictEqual(closed, 1);
});

Deno.test('stream/iter: shared failures preserve the source error and invalidate detached views', async () => {
    const failure = new Error('read failed');
    function* source() {
        yield 'ok';
        throw failure;
    }
    const shared = share(source());
    const late = shared.pull()[Symbol.asyncIterator]();
    await rejects(text(shared.pull()), error => error === failure);
    strictEqual(textSync((await late.next()).value), 'ok');
    await rejects(late.next(), error => error === failure);
    strictEqual(shared.consumerCount, 0);

    const payload = new Uint8Array([1, 2]);
    const sync = shareSync(payload);
    const reader = sync.pull()[Symbol.iterator]();
    const other = sync.pull()[Symbol.iterator]();
    strictEqual(reader.next().value[0], payload);
    structuredClone(payload.buffer, { transfer: [payload.buffer] });
    throws(() => other.next(), { code: 'ERR_INVALID_STATE' });
    throws(() => reader.next(), { code: 'ERR_INVALID_STATE' });
    strictEqual(sync.consumerCount, 0);
});

Deno.test('stream/iter: Share and SyncShare invoke only their own protocol before iterable fallback', async () => {
    const options = { budget: 7 };
    const input = {
        [shareProtocol](received: object) {
            strictEqual(this, input);
            strictEqual(received, options);
            return share('async');
        },
        [shareSyncProtocol]() { return shareSync('sync'); },
        *[Symbol.iterator]() { yield 'input'; },
    };
    strictEqual(await text(Share.from(input, options).pull()), 'async');
    strictEqual(textSync(SyncShare.fromSync(input).pull()), 'sync');
    strictEqual(await text(share(input).pull()), 'input');
    strictEqual(textSync(shareSync(input).pull()), 'input');
    throws(() => Share.from({ [shareProtocol]: () => null } as never), { code: 'ERR_INVALID_RETURN_VALUE' });
    throws(() => SyncShare.fromSync({ [shareSyncProtocol]: () => 1 } as never), { code: 'ERR_INVALID_RETURN_VALUE' });
});
