import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as dc from 'node:diagnostics_channel';

for (const name of ['publish.ch', Symbol('symbol.ch')]) {
    Deno.test(`diagnostics_channel: ${String(name)} preserves subscription order and removal`, () => {
        const ch = dc.channel(name);
        const seen: Array<[string, unknown, string | symbol]> = [];
        const a = (message: unknown, name: string | symbol) => seen.push(['a', message, name]);
        const b = (message: unknown, name: string | symbol) => seen.push(['b', message, name]);

        strictEqual(ch.name, name);
        strictEqual(dc.channel(name), ch, 'channel must be a singleton per name');
        strictEqual(ch.hasSubscribers, false);
        strictEqual(dc.hasSubscribers('unknown.publish.ch'), false);
        strictEqual(ch.subscribe(a), undefined);
        strictEqual(ch.subscribe(b), undefined);
        strictEqual(ch.hasSubscribers, true);
        strictEqual(ch.publish({ ok: true }), undefined);

        strictEqual(ch.unsubscribe(a), true);
        strictEqual(ch.hasSubscribers, true);
        ch.subscribe(b);
        strictEqual(ch.unsubscribe(b), true);
        strictEqual(ch.hasSubscribers, true);
        ch.publish({ ok: true });
        strictEqual(ch.unsubscribe(b), true);
        strictEqual(ch.hasSubscribers, false);
        strictEqual(dc.hasSubscribers(name), false);
        strictEqual(ch.unsubscribe(() => {}), false);

        deepStrictEqual(seen, [
            ['a', { ok: true }, name],
            ['b', { ok: true }, name],
            ['b', { ok: true }, name],
        ]);
    });
}

Deno.test('diagnostics_channel: top-level subscribe/unsubscribe uses named channel', () => {
    const seen: Array<string | symbol> = [];
    const fn = (_message: unknown, name: string | symbol) => seen.push(name);

    strictEqual(dc.subscribe('named-sub.ch', fn), undefined);
    ok(dc.hasSubscribers('named-sub.ch'));
    dc.channel('named-sub.ch').publish('payload');
    strictEqual(dc.unsubscribe('named-sub.ch', fn), true);

    deepStrictEqual(seen, ['named-sub.ch']);
    ok(!dc.hasSubscribers('named-sub.ch'));
    strictEqual(dc.unsubscribe('missing-unsub.ch', () => {}), false);
});

Deno.test('diagnostics_channel: invalid channel names are rejected where Node rejects them', () => {
    const invalid = 123 as unknown as string;
    strictEqual(dc.hasSubscribers(invalid), false);
    throws(() => dc.channel(invalid), TypeError);
    throws(() => dc.subscribe(invalid, () => {}), TypeError);
    throws(() => dc.unsubscribe(invalid, () => {}), TypeError);
});

Deno.test('diagnostics_channel: subscribe requires a function', () => {
    throws(() => dc.channel('bad-subscription.ch').subscribe(123 as unknown as () => void), TypeError);
});

Deno.test('diagnostics_channel: tracingChannel traceSync publishes result context', () => {
    const trace = dc.tracingChannel('sync');
    const phases = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'] as const;
    deepStrictEqual(phases.map((phase) => trace[phase].name), phases.map((phase) => `tracing:sync:${phase}`));
    strictEqual(trace.hasSubscribers, false);
    for (const phase of phases) strictEqual(trace[phase].hasSubscribers, false);
    const seen: Array<[string, unknown]> = [];
    const handlers = {
        start: (message: unknown) => seen.push(['start', (message as { result?: unknown }).result]),
        end: (message: unknown) => seen.push(['end', (message as { result?: unknown }).result]),
    };
    trace.subscribe(handlers);
    ok(trace.hasSubscribers);

    try {
        strictEqual(trace.traceSync((a: number, b: number) => a + b, {}, undefined, 2, 3), 5);
        deepStrictEqual(seen, [['start', undefined], ['end', 5]]);
    } finally {
        strictEqual(trace.unsubscribe(handlers), true);
        ok(!trace.hasSubscribers);
    }
});

for (const { channel, name, expected, phases } of [
    {
        channel: 'promise', name: 'tracePromise publishes async phases', expected: 8,
        phases: [['start', undefined], ['end', undefined], ['asyncStart', 8], ['asyncEnd', 8]],
    },
    {
        channel: 'callback', name: 'traceCallback wraps callback result', expected: 'done',
        phases: [['start', undefined], ['asyncStart', 'done'], ['asyncEnd', 'done'], ['end', undefined]],
    },
]) {
    Deno.test(`diagnostics_channel: tracingChannel ${name}`, async () => {
        const trace = dc.tracingChannel(channel);
        const seen: Array<[string, unknown]> = [];
        const handlers = {
            start: () => seen.push(['start', undefined]),
            end: () => seen.push(['end', undefined]),
            asyncStart: (message: unknown) => seen.push(['asyncStart', (message as { result?: unknown }).result]),
            asyncEnd: (message: unknown) => seen.push(['asyncEnd', (message as { result?: unknown }).result]),
        };
        trace.subscribe(handlers);

        try {
            const result = channel === 'promise'
                ? await trace.tracePromise(async (value: number) => value * 2, {}, undefined, 4)
                : await new Promise<string>((resolve, reject) => {
                    trace.traceCallback((callback: (error: Error | null, value: string) => void) => {
                        callback(null, 'done');
                    }, -1, {}, undefined, (error: Error | null, value: string) => {
                        if (error) reject(error);
                        else resolve(value);
                    });
                });
            strictEqual(result, expected);
            deepStrictEqual(seen, phases);
        } finally {
            trace.unsubscribe(handlers);
        }
    });
}
