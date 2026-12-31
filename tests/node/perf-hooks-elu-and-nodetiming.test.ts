import { ok, strictEqual } from 'node:assert';
import { performance, PerformanceObserver } from 'node:perf_hooks';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

Deno.test({
    name: 'perf_hooks: eventLoopUtilization accumulates real time (needs rebuild)',
    ignore: true,
    fn: async () => {
        const a = performance.eventLoopUtilization();
        await sleep(150);
        const b = performance.eventLoopUtilization();
        ok(b.idle + b.active > 0, 'ELU must accumulate some time, got all zeros');
        ok(b.idle > a.idle, 'idle must grow across a sleep');
        const d = performance.eventLoopUtilization(b, a);
        ok(d.idle + d.active > 0, 'the delta form must report the elapsed window');
    },
});

Deno.test({
    name: 'perf_hooks: a gc PerformanceObserver receives entries (needs engine support)',
    ignore: true,
    fn: async () => {
        const seen: string[] = [];
        const obs = new PerformanceObserver((list) => {
            for (const e of list.getEntries()) seen.push(e.entryType);
        });
        obs.observe({ entryTypes: ['gc'] });
        try {
            for (let i = 0; i < 40; i++) {
                const junk = new Array(50_000).fill({ i });
                if (junk.length < 0) throw new Error('unreachable');
            }
            const maybeGc = (globalThis as { gc?: () => void }).gc;
            if (typeof maybeGc === 'function') maybeGc();
            await sleep(150);
            ok(seen.length > 0, 'expected at least one gc entry');
        } finally {
            obs.disconnect();
        }
    },
});

Deno.test({
    name: 'perf_hooks: nodeTiming exposes nodeStart, loopStart and uvMetricsInfo (needs rebuild)',
    ignore: true,
    fn: () => {
        const nt = performance.nodeTiming as unknown as Record<string, unknown>;
        strictEqual(typeof nt.nodeStart, 'number', 'nodeStart must be a number');
        ok((nt.nodeStart as number) >= 0, 'nodeStart must be non-negative');
        ok((nt.loopStart as number) > 0, 'loopStart must be set once the loop has run');
        strictEqual(typeof nt.uvMetricsInfo, 'object', 'uvMetricsInfo must be an object');
    },
});

Deno.test({
    name: 'perf_hooks: performance.toJSON includes nodeTiming and ELU (needs rebuild)',
    ignore: true,
    fn: () => {
        const keys = Object.keys(performance.toJSON() as object).sort();
        strictEqual(keys.join(','), 'eventLoopUtilization,nodeTiming,timeOrigin');
    },
});

Deno.test('perf_hooks: now() is monotonic with sub-millisecond resolution', () => {
    const samples: number[] = [];
    for (let i = 0; i < 20_000; i++) samples.push(performance.now());
    ok(samples.every((sample) => typeof sample === 'number' && sample >= 0));

    for (let i = 1; i < samples.length; i++) {
        ok(samples[i] >= samples[i - 1], `now() went backwards at sample ${i}`);
    }
    ok(new Set(samples).size > 100, 'now() must not be quantised to a coarse tick');
    ok(samples.some((s) => s % 1 !== 0), 'now() must report fractional milliseconds');

    let minDelta = Infinity;
    for (let i = 1; i < samples.length; i++) {
        const d = samples[i] - samples[i - 1];
        if (d > 0 && d < minDelta) minDelta = d;
    }
    ok(minDelta < 1, `resolution must beat 1ms, smallest non-zero delta was ${minDelta}`);
});

Deno.test('perf_hooks: timeOrigin plus now() tracks Date.now()', () => {
    ok(performance.timeOrigin > 1.5e12, 'timeOrigin must be a real epoch milliseconds value');
    const drift = Math.abs(performance.timeOrigin + performance.now() - Date.now());
    ok(drift < 5000, `timeOrigin + now() drifted ${drift}ms from Date.now()`);
});

Deno.test('perf_hooks: mark and measure entries land in getEntries', () => {
    performance.clearMarks();
    performance.clearMeasures();

    const firstMark = performance.mark('pm-a', { detail: { d: 1 } });
    strictEqual(firstMark.entryType, 'mark');
    performance.mark('pm-b');
    const marks = performance.getEntriesByType('mark');
    strictEqual(marks.length, 2);
    strictEqual(marks.map((e) => e.name).join(','), 'pm-a,pm-b');
    ok(marks.every((e) => e.entryType === 'mark'), 'entryType must be "mark"');
    ok(marks.every((e) => e.duration === 0), 'marks have zero duration');

    const measure = performance.measure('pm-meas', 'pm-a', 'pm-b');
    strictEqual(measure.entryType, 'measure');
    strictEqual(typeof measure.duration, 'number');
    strictEqual(performance.getEntriesByName('pm-meas', 'measure').length, 1);
    strictEqual(performance.getEntriesByName('pm-meas').map((entry) => entry.entryType).join(','), 'measure');

    performance.clearMarks('pm-a');
    strictEqual(performance.getEntriesByType('mark').map((e) => e.name).join(','), 'pm-b');
    strictEqual(performance.getEntriesByName('pm-a').length, 0);
    performance.clearMeasures('pm-meas');
    strictEqual(performance.getEntriesByName('pm-meas').length, 0);
    performance.clearMarks();
    performance.clearMeasures();
    strictEqual(performance.getEntriesByType('mark').length, 0, 'all marks cleared');
    strictEqual(performance.getEntriesByType('measure').length, 0, 'all measures cleared');
});

Deno.test({
    name: 'perf_hooks: getEntries has no browser navigation entry (needs rebuild)',
    ignore: true,
    fn: () => {
        performance.clearMarks();
        performance.clearMeasures();
        const types = performance.getEntries().map((e) => e.entryType);
        strictEqual(types.includes('navigation'), false, `unexpected navigation entry: ${types.join(',')}`);
    },
});
