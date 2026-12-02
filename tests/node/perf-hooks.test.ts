import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as perfHooks from 'node:perf_hooks';

const {
    performance,
    PerformanceObserver,
    createHistogram,
    monitorEventLoopDelay,
    constants,
} = perfHooks;

Deno.test({ name: 'perf_hooks: createHistogram records count min and max', timeout: 10000 }, () => {
    const h = createHistogram?.();
    if (!h) return;
    h.record(5);
    h.record(10);
    strictEqual(h.count, 2);
    strictEqual(h.min, 5);
    strictEqual(h.max, 10);
});

Deno.test({ name: 'perf_hooks upstream: monitorEventLoopDelay records samples while enabled', timeout: 10000 }, async () => {
    const monitor = monitorEventLoopDelay?.({ resolution: 10 });
    if (!monitor) return;
    strictEqual(monitor.count, 0);
    monitor.enable();
    await new Promise((resolve) => setTimeout(resolve, 100));
    monitor.disable();

    ok(monitor.count > 0);
    ok(monitor.min > 0);
    ok(monitor.minBigInt > 0n);
});

Deno.test({ name: 'perf_hooks: constants object exists', timeout: 10000 }, () => {
    ok(constants && typeof constants === 'object');
    strictEqual(constants.NODE_PERFORMANCE_GC_MAJOR, 4);
    strictEqual(constants.NODE_PERFORMANCE_GC_MINOR, 1);
    strictEqual(constants.NODE_PERFORMANCE_GC_FLAGS_FORCED, 4);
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
        throws(() => obs.observe({ entryTypes: ['mark'], type: 'mark' } as PerformanceObserverInit), TypeError);
        throws(() => obs.observe({ entryTypes: 'mark' } as unknown as PerformanceObserverInit), TypeError);
        // Verified against real Node v24.18.0: the ERR_INVALID_ARG_TYPE throw above
        // happens *after* observe() has already latched the observer into
        // multiple-observation mode, so a following `{ type }` call throws
        // DOMException 'InvalidModificationError' ("can not change to single
        // observation") rather than succeeding. Node's disconnect() clears that
        // latched mode, so reset before exercising the single-type path.
        obs.disconnect();
        obs.observe({ type: 'mark', buffered: true });
    } finally {
        obs.disconnect();
    }
});

Deno.test({ name: 'perf_hooks: PerformanceObserver.supportedEntryTypes includes mark and measure', timeout: 10000 }, () => {
    ok(Array.isArray(PerformanceObserver.supportedEntryTypes));
    ok(PerformanceObserver.supportedEntryTypes.includes('mark'));
    ok(PerformanceObserver.supportedEntryTypes.includes('measure'));
    ok(PerformanceObserver.supportedEntryTypes.includes('function'));
    ok(PerformanceObserver.supportedEntryTypes.includes('resource'));
});

Deno.test({ name: 'perf_hooks: mark stores detail and measure without marks starts at zero', timeout: 10000 }, () => {
    performance.clearMarks();
    performance.clearMeasures();
    const mark = performance.mark('detail-mark', { detail: { a: 1 } });
    strictEqual((mark as PerformanceEntry & { detail?: { a: number } }).detail?.a, 1);
    const measure = performance.measure('from-origin');
    strictEqual(measure.entryType, 'measure');
    strictEqual(measure.startTime, 0);
    performance.clearMarks();
    performance.clearMeasures();
});

Deno.test({ name: 'perf_hooks: measure throws for missing marks', timeout: 10000 }, () => {
    performance.clearMarks();
    performance.clearMeasures();
    // Real Node v24.18 throws a DOMException whose `.name` is 'SyntaxError' and
    // whose `.code` is 12 — it is NOT an instanceof SyntaxError, so
    // `throws(fn, SyntaxError)` fails there too.
    let thrown: unknown;
    try {
        performance.measure('missing-measure', 'does-not-exist');
    } catch (error) {
        thrown = error;
    }
    strictEqual((thrown as Error | undefined)?.name, 'SyntaxError');
    strictEqual(thrown instanceof SyntaxError, false);
    strictEqual((thrown as { code?: number } | undefined)?.code, 12);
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
        const sum = (count: number) => {
            let total = 0;
            for (let index = 0; index < count; index++) total += index;
            return total;
        };
        const timed = performance.timerify(sum);
        strictEqual(timed(1000), sum(1000), 'timerify must not change the return value');
        await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
        obs.disconnect();
    }
    ok(seen.some((entry) => entry.name === 'add' && entry.type === 'function' && Array.isArray(entry.detail) && entry.detail[0] === 2 && entry.detail[1] === 3));
    ok(seen.some((entry) => entry.name === 'sum' && entry.type === 'function'));
});

Deno.test({ name: 'perf_hooks upstream: markResourceTiming records resource entries', timeout: 10000 }, () => {
    performance.clearResourceTimings?.();
    const entry = performance.markResourceTiming(
        { startTime: 5, endTime: 17 },
        'http://example.test/node-resource',
        'fetch',
        globalThis,
        '',
        { encodedBodySize: 42 },
        200,
    ) as PerformanceEntry & { initiatorType?: string; transferSize?: number };

    strictEqual(entry.name, 'http://example.test/node-resource');
    strictEqual(entry.entryType, 'resource');
    strictEqual(entry.startTime, 5);
    strictEqual(entry.duration, 12);
    strictEqual(entry.initiatorType, 'fetch');
    strictEqual(entry.transferSize, 42);
    strictEqual(performance.getEntriesByName('http://example.test/node-resource', 'resource').at(-1), entry);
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
    // Verified against real Node v24.18: takeRecords() *drains* the queue, so the
    // callback never receives those entries. `seen` stays empty both
    // synchronously and after a tick. Asserting otherwise only holds for a
    // synchronous-dispatch observer, which Node is not.
    deepStrictEqual(seen, []);
    performance.clearMarks();
});
