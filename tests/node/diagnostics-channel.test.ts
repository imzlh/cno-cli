import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as dc from 'node:diagnostics_channel';

Deno.test('diagnostics_channel: publish notifies subscribers in subscription order', () => {
    const ch = dc.channel('publish.ch');
    const seen: Array<[string, unknown, string | symbol]> = [];
    const a = (message: unknown, name: string | symbol) => seen.push(['a', message, name]);
    const b = (message: unknown, name: string | symbol) => seen.push(['b', message, name]);

    strictEqual(ch.name, 'publish.ch');
    strictEqual(dc.channel('publish.ch'), ch, 'channel must be a singleton per name');
    strictEqual(ch.hasSubscribers, false);
    strictEqual(dc.hasSubscribers('unknown.publish.ch'), false);
    strictEqual(ch.subscribe(a), undefined);
    strictEqual(ch.subscribe(b), undefined);
    strictEqual(ch.hasSubscribers, true);
    strictEqual(ch.publish({ ok: true }), undefined);

    strictEqual(ch.unsubscribe(a), true);
    strictEqual(ch.hasSubscribers, true);
    strictEqual(ch.unsubscribe(b), true);
    strictEqual(ch.hasSubscribers, false);
    strictEqual(dc.hasSubscribers('publish.ch'), false);
    strictEqual(ch.unsubscribe(() => {}), false);

    deepStrictEqual(seen, [
        ['a', { ok: true }, 'publish.ch'],
        ['b', { ok: true }, 'publish.ch'],
    ]);
});

// --- 8. top-level subscribe/unsubscribe pair works -------------------------

Deno.test('diagnostics_channel: top-level subscribe/unsubscribe uses named channel', () => {
    const seen: Array<string | symbol> = [];
    const fn = (_message: unknown, name: string | symbol) => seen.push(name);

    strictEqual(dc.subscribe('named-sub.ch', fn), undefined);
    ok(dc.hasSubscribers('named-sub.ch'));
    dc.channel('named-sub.ch').publish('payload');
    strictEqual(dc.unsubscribe('named-sub.ch', fn), true);

    deepStrictEqual(seen, ['named-sub.ch']);
    ok(!dc.hasSubscribers('named-sub.ch'));
});

Deno.test('diagnostics_channel: top-level unsubscribe reports false for missing handler', () => {
    strictEqual(dc.unsubscribe('missing-unsub.ch', () => {}), false);
});

Deno.test('diagnostics_channel: symbol channel names are preserved', () => {
    const name = Symbol('symbol.ch');
    const ch = dc.channel(name);
    const seen: Array<string | symbol> = [];
    const fn = (_message: unknown, channelName: string | symbol) => seen.push(channelName);

    strictEqual(dc.channel(name), ch);
    strictEqual(ch.name, name);
    ch.subscribe(fn);
    ch.publish('payload');
    strictEqual(ch.unsubscribe(fn), true);
    deepStrictEqual(seen, [name]);
});

Deno.test('diagnostics_channel: invalid channel names are rejected where Node rejects them', () => {
    const invalid = 123 as unknown as string;
    strictEqual(dc.hasSubscribers(invalid), false);
    throws(() => dc.channel(invalid), TypeError);
    throws(() => dc.subscribe(invalid, () => {}), TypeError);
    throws(() => dc.unsubscribe(invalid, () => {}), TypeError);
});

Deno.test('diagnostics_channel: subscribe requires a function', () => {
    throws(() => {
        dc.channel('bad-subscription.ch').subscribe(123 as unknown as () => void);
    }, TypeError);
});

// --- 2. tracingChannel exposes phase channels with stable names -------------

Deno.test('diagnostics_channel: tracingChannel exposes phases and starts unsubscribed', () => {
    const trace = dc.tracingChannel('work');
    const names = [
        trace.start.name,
        trace.end.name,
        trace.asyncStart.name,
        trace.asyncEnd.name,
        trace.error.name,
    ];

    deepStrictEqual(names, [
        'tracing:work:start',
        'tracing:work:end',
        'tracing:work:asyncStart',
        'tracing:work:asyncEnd',
        'tracing:work:error',
    ]);
    strictEqual(trace.hasSubscribers, false);
    strictEqual(trace.start.hasSubscribers, false);
    strictEqual(trace.end.hasSubscribers, false);
});

Deno.test('diagnostics_channel: duplicate subscriber is removed one subscription at a time', () => {
    const ch = dc.channel('dup.ch');
    const seen: string[] = [];
    const fn = () => seen.push('fn');
    ch.subscribe(fn);
    ch.subscribe(fn);

    strictEqual(ch.unsubscribe(fn), true);
    ok(ch.hasSubscribers);
    ch.publish('payload');
    strictEqual(ch.unsubscribe(fn), true);
    ok(!ch.hasSubscribers);
    deepStrictEqual(seen, ['fn']);
});

Deno.test('diagnostics_channel: tracingChannel subscribe and unsubscribe handlers', () => {
    const trace = dc.tracingChannel('sub-unsub');
    const seen: string[] = [];
    const handlers = {
        start: () => seen.push('start'),
        end: () => seen.push('end'),
    };

    trace.subscribe(handlers);
    ok(trace.hasSubscribers);
    trace.traceSync(() => 'ok');
    strictEqual(trace.unsubscribe(handlers), true);
    ok(!trace.hasSubscribers);
    deepStrictEqual(seen, ['start', 'end']);
});

Deno.test('diagnostics_channel: tracingChannel traceSync publishes result context', () => {
    const trace = dc.tracingChannel('sync');
    const seen: Array<[string, unknown]> = [];
    const onStart = (message: unknown) => seen.push(['start', (message as { result?: unknown }).result]);
    const onEnd = (message: unknown) => seen.push(['end', (message as { result?: unknown }).result]);
    trace.start.subscribe(onStart);
    trace.end.subscribe(onEnd);

    try {
        strictEqual(trace.traceSync((a: number, b: number) => a + b, {}, undefined, 2, 3), 5);
        deepStrictEqual(seen, [['start', undefined], ['end', 5]]);
    } finally {
        trace.start.unsubscribe(onStart);
        trace.end.unsubscribe(onEnd);
    }
});

Deno.test('diagnostics_channel: tracingChannel tracePromise publishes async phases', async () => {
    const trace = dc.tracingChannel('promise');
    const seen: Array<[string, unknown]> = [];
    const onStart = () => seen.push(['start', undefined]);
    const onEnd = () => seen.push(['end', undefined]);
    const onAsyncStart = (message: unknown) => seen.push(['asyncStart', (message as { result?: unknown }).result]);
    const onAsyncEnd = (message: unknown) => seen.push(['asyncEnd', (message as { result?: unknown }).result]);
    trace.start.subscribe(onStart);
    trace.end.subscribe(onEnd);
    trace.asyncStart.subscribe(onAsyncStart);
    trace.asyncEnd.subscribe(onAsyncEnd);

    try {
        strictEqual(await trace.tracePromise(async (value: number) => value * 2, {}, undefined, 4), 8);
        deepStrictEqual(seen, [['start', undefined], ['end', undefined], ['asyncStart', 8], ['asyncEnd', 8]]);
    } finally {
        trace.start.unsubscribe(onStart);
        trace.end.unsubscribe(onEnd);
        trace.asyncStart.unsubscribe(onAsyncStart);
        trace.asyncEnd.unsubscribe(onAsyncEnd);
    }
});

Deno.test('diagnostics_channel: tracingChannel traceCallback wraps callback result', async () => {
    const trace = dc.tracingChannel('callback');
    const seen: Array<[string, unknown]> = [];
    const onStart = () => seen.push(['start', undefined]);
    const onEnd = () => seen.push(['end', undefined]);
    const onAsyncStart = (message: unknown) => seen.push(['asyncStart', (message as { result?: unknown }).result]);
    const onAsyncEnd = (message: unknown) => seen.push(['asyncEnd', (message as { result?: unknown }).result]);
    trace.start.subscribe(onStart);
    trace.end.subscribe(onEnd);
    trace.asyncStart.subscribe(onAsyncStart);
    trace.asyncEnd.subscribe(onAsyncEnd);

    try {
        const result = await new Promise<string>((resolve, reject) => {
            trace.traceCallback((callback: (error: Error | null, value: string) => void) => {
                callback(null, 'done');
            }, -1, {}, undefined, (error: Error | null, value: string) => {
                if (error) reject(error);
                else resolve(value);
            });
        });
        strictEqual(result, 'done');
        deepStrictEqual(seen, [['start', undefined], ['asyncStart', 'done'], ['asyncEnd', 'done'], ['end', undefined]]);
    } finally {
        trace.start.unsubscribe(onStart);
        trace.end.unsubscribe(onEnd);
        trace.asyncStart.unsubscribe(onAsyncStart);
        trace.asyncEnd.unsubscribe(onAsyncEnd);
    }
});
