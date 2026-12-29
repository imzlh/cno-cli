import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as perfHooks from 'node:perf_hooks';
import type { PerformanceObserverInit } from 'node:perf_hooks';
import { setTimeout } from 'node:timers';

const {
    performance,
    PerformanceObserver,
    createHistogram,
    monitorEventLoopDelay,
} = perfHooks;

Deno.test({ name: 'perf_hooks: histogram aggregates own sample snapshots across record add and reset', timeout: 10000 }, () => {
    const histogram = createHistogram();
    strictEqual(histogram.count, 0);
    strictEqual(histogram.min, 9223372036854775807);
    strictEqual(histogram.minBigInt, 9223372036854775807n);
    strictEqual(histogram.max, 0);
    ok(Number.isNaN(histogram.mean));
    ok(Number.isNaN(histogram.stddev));
    deepStrictEqual([...histogram.percentiles], [[100, 0]]);

    for (const value of [5, 10n, 1, 9, 5]) histogram.record(value);
    strictEqual(histogram.count, 5);
    strictEqual(histogram.min, 1);
    strictEqual(histogram.max, 10);
    strictEqual(histogram.mean, 6);
    strictEqual(histogram.stddev, Math.sqrt(10.4));
    const expected = [[0, 1], [25, 5], [50, 5], [75, 9], [90, 10], [99, 10], [99.9, 10], [100, 10]];
    const snapshot = histogram.percentiles;
    deepStrictEqual([...snapshot], expected);
    deepStrictEqual([...histogram.percentilesBigInt], expected.map(([key, value]) => [key, BigInt(value)]));
    for (const [percentile, value] of expected.slice(1)) strictEqual(histogram.percentile(percentile), value);
    snapshot.clear();
    deepStrictEqual([...histogram.percentiles], expected);

    const source = createHistogram();
    source.record(2);
    source.record(8);
    histogram.add(source);
    source.reset();
    strictEqual(source.count, 0);
    strictEqual(histogram.count, 7);
    const beforeSelfAdd = [...histogram.percentiles];
    histogram.add(histogram);
    strictEqual(histogram.count, 14);
    deepStrictEqual([...histogram.percentiles], beforeSelfAdd);
    histogram.reset();
    strictEqual(histogram.min, 9223372036854775807);
    strictEqual(histogram.max, 0);
    deepStrictEqual([...histogram.percentiles], [[100, 0]]);

    for (let index = 0; index < 70000; index++) source.record(index % 1024 + 1);
    histogram.add(source);
    source.add(source);
    strictEqual(source.count, 140000);
    strictEqual(histogram.count, 70000);
    for (const samples of [source, histogram]) {
        strictEqual(samples.min, 1);
        strictEqual(samples.max, 1024);
        strictEqual(samples.minBigInt, 1n);
        strictEqual(samples.maxBigInt, 1024n);
        strictEqual(samples.percentiles.get(100), 1024);
    }

    const aggregate = [...histogram.percentiles];
    histogram.percentile = () => { throw new Error('aggregate called the public percentile method'); };
    Object.defineProperty(histogram, 'min', { value: 77 });
    deepStrictEqual([...histogram.percentiles], aggregate);
    deepStrictEqual([...histogram.percentilesBigInt], aggregate.map(([key, value]) => [key, BigInt(value)]));
    const projection = JSON.parse(JSON.stringify(histogram));
    strictEqual(projection.min, 77);
    deepStrictEqual(projection.percentiles, Object.fromEntries(aggregate));
});

Deno.test({ name: 'perf_hooks upstream: monitorEventLoopDelay records samples while enabled', timeout: 10000 }, async () => {
    const monitor = monitorEventLoopDelay({ resolution: 10 });
    strictEqual(monitor.count, 0);
    monitor.enable();
    await new Promise((resolve) => setTimeout(resolve, 100));
    monitor.disable();

    ok(monitor.count > 0);
    ok(monitor.min > 0);
    ok(monitor.minBigInt > 0n);
});

Deno.test({ name: 'perf_hooks upstream: performance.timeOrigin is read-only', timeout: 10000 }, () => {
    const original = performance.timeOrigin;
    throws(() => {
        (performance as Performance & { timeOrigin: number }).timeOrigin = 1;
    }, TypeError);
    strictEqual(performance.timeOrigin, original);
});

Deno.test({ name: 'perf_hooks upstream: PerformanceObserver validates observe options', timeout: 10000 }, () => {
    const obs = new PerformanceObserver(() => {});
    try {
        throws(() => obs.observe(undefined as unknown as PerformanceObserverInit), TypeError);
        throws(() => obs.observe({ entryTypes: ['mark'], type: 'mark' }), TypeError);
        throws(() => obs.observe({ entryTypes: 'mark' } as unknown as PerformanceObserverInit), TypeError);
        obs.disconnect();
        obs.observe({ type: 'mark', buffered: true });
    } finally {
        obs.disconnect();
    }
});

Deno.test('perf_hooks: performance is the shared global instance', () => {
    strictEqual(performance, globalThis.performance);
});

Deno.test({ name: 'perf_hooks: measure throws for missing marks', timeout: 10000 }, () => {
    performance.clearMarks();
    performance.clearMeasures();
    throws(() => performance.measure('missing-measure', 'does-not-exist'), (error: unknown) => {
        const actual = error as Error & { code?: number };
        return actual.name === 'SyntaxError' && !(error instanceof SyntaxError) && actual.code === 12;
    });
});

Deno.test({ name: 'perf_hooks: timerify wraps function and emits function entry', timeout: 10000 }, async () => {
    const seen: Array<{ name: string; type: string; detail?: unknown }> = [];
    const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            seen.push({ name: entry.name, type: entry.entryType, detail: (entry as PerformanceEntry & { detail?: unknown }).detail });
        }
    });
    obs.observe({ entryTypes: ['function'] });
    try {
        function add(a: number, b: number) {
            return a + b;
        }
        const wrapped = performance.timerify(add);
        strictEqual(wrapped.name, 'timerified add');
        strictEqual(wrapped(2, 3), 5);
        await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
        obs.disconnect();
    }
    ok(seen.some((entry) => entry.name === 'add' && entry.type === 'function' && Array.isArray(entry.detail) && entry.detail[0] === 2 && entry.detail[1] === 3));
});

Deno.test({ name: 'perf_hooks upstream: observer takeRecords and disconnect semantics', timeout: 10000 }, () => {
    performance.clearMarks();
    const seen: string[] = [];
    const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) seen.push(entry.name);
    });

    obs.observe({ entryTypes: ['mark'], buffered: true });
    performance.mark('take-record-a');
    performance.mark('take-record-b');
    deepStrictEqual(obs.takeRecords().map((entry) => entry.name), ['take-record-a', 'take-record-b']);
    deepStrictEqual(obs.takeRecords(), []);

    obs.disconnect();
    performance.mark('take-record-c');
    deepStrictEqual(obs.takeRecords(), []);
    deepStrictEqual(seen, []);
    performance.clearMarks();
});
