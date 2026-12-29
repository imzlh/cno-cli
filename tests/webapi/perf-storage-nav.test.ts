import { deepStrictEqual, notStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';

import type { NavigatorDirectSockets } from '../../cno/src/webapi/navigator/types.ts';
import { writeAll } from '../_helpers/http-connection.ts';
import { withTimeout } from '../_helpers/timeout.ts';

const algorithm = import.meta.use('algorithm');
const { opensocket } = navigator as Navigator & NavigatorDirectSockets;

Deno.test('performance upstream: mark returns entries and clones detail', () => {
    performance.clearMarks();

    const mark = performance.mark('upstream-mark');
    strictEqual(mark.detail, null);
    strictEqual(mark.name, 'upstream-mark');
    strictEqual(mark.entryType, 'mark');
    strictEqual(mark.duration, 0);
    strictEqual(performance.getEntries().at(-1), mark);
    strictEqual(performance.getEntriesByName('upstream-mark', 'mark').at(-1), mark);
    strictEqual(performance.getEntriesByType('mark').at(-1), mark);

    const detail = { foo: 'foo' };
    const objectMark = performance.mark('upstream-detail-object', { detail });
    deepStrictEqual(objectMark.detail, { foo: 'foo' });
    notStrictEqual(objectMark.detail, detail);

    const buffer = new ArrayBuffer(10);
    const bufferMark = performance.mark('upstream-detail-buffer', { detail: buffer });
    deepStrictEqual(bufferMark.detail, new ArrayBuffer(10));
    notStrictEqual(bufferMark.detail, buffer);

    class SubUint8Array extends Uint8Array {}
    const typed = new SubUint8Array([1, 2]);
    const typedMark = performance.mark('upstream-detail-typed', { detail: typed });
    ok(typedMark.detail instanceof Uint8Array);
    deepStrictEqual([...typedMark.detail], [1, 2]);
    strictEqual(typedMark.detail instanceof SubUint8Array, false);
});

Deno.test('performance upstream: measure and clear functions follow public semantics', () => {
    performance.clearMarks();
    performance.clearMeasures();

    const fromStart = performance.measure('upstream-from-start');
    strictEqual(fromStart.detail, null);
    strictEqual(fromStart.entryType, 'measure');
    strictEqual(fromStart.startTime, 0);

    const mark = performance.mark('upstream-mark-a');
    const fromMark = performance.measure('upstream-from-mark', 'upstream-mark-a');
    strictEqual(fromMark.startTime, mark.startTime);
    const end = performance.mark('upstream-mark-b');
    const between = performance.measure('upstream-between-marks', 'upstream-mark-a', 'upstream-mark-b');
    strictEqual(between.name, 'upstream-between-marks');
    strictEqual(between.startTime, mark.startTime);
    strictEqual(between.duration, end.startTime - mark.startTime);
    ok(performance.getEntriesByType('measure').includes(between));
    performance.clearMarks('upstream-mark-a');
    deepStrictEqual(performance.getEntriesByName('upstream-mark-a', 'mark'), []);

    performance.measure('upstream-from-start');
    const measuresNum = performance.getEntriesByType('measure').length;
    performance.clearMeasures('upstream-from-start');
    strictEqual(performance.getEntriesByType('measure').length, measuresNum - 2);

    performance.clearMeasures();
    strictEqual(performance.getEntriesByType('measure').length, 0);
    performance.clearMarks();

    performance.clearResourceTimings();
    deepStrictEqual(performance.getEntriesByType('resource'), []);
    performance.setResourceTimingBufferSize(100);
    performance.setResourceTimingBufferSize(0);
    throws(() => (performance.setResourceTimingBufferSize as () => void)(), TypeError);
});

Deno.test('performance upstream: measure uses the most recent mark with a duplicate name', async () => {
    performance.clearMarks();
    performance.clearMeasures();

    const first = performance.mark('upstream-duplicate-mark');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = performance.mark('upstream-duplicate-mark');
    const measure = performance.measure('upstream-from-latest-mark', 'upstream-duplicate-mark');

    strictEqual(measure.startTime, second.startTime);
    ok(measure.startTime >= first.startTime);
});

Deno.test('performance: markResourceTiming records resource entries without throwing', () => {
    performance.clearResourceTimings();
    performance.setResourceTimingBufferSize(100);

    const entry = performance.markResourceTiming(
        { startTime: 5, endTime: 17 },
        'http://example.test/resource',
        'fetch',
        globalThis,
        '',
        { encodedBodySize: 42 },
        200,
    );

    strictEqual(entry.name, 'http://example.test/resource');
    strictEqual(entry.entryType, 'resource');
    strictEqual(entry.startTime, 5);
    strictEqual(entry.duration, 12);
    strictEqual(entry.initiatorType, 'fetch');
    strictEqual(entry.transferSize, 42);
    strictEqual(performance.getEntriesByName('http://example.test/resource', 'resource').at(-1), entry);

    const markResourceTiming = performance.markResourceTiming;
    const unbound = markResourceTiming({ startTime: 1, endTime: 2 }, 'http://example.test/unbound', 'fetch');
    strictEqual(unbound.name, 'http://example.test/unbound');
    strictEqual(performance.getEntriesByName('http://example.test/unbound', 'resource').at(-1), unbound);
});

Deno.test('performance upstream: constructor guards and EventTarget inheritance', async () => {
    throws(() => new (Performance as unknown as { new(): Performance })(), TypeError);
    throws(() => new (PerformanceEntry as unknown as { new(): PerformanceEntry })(), TypeError);
    throws(() => new (PerformanceMeasure as unknown as { new(): PerformanceMeasure })(), TypeError);

    await new Promise<void>((resolve) => {
        performance.addEventListener('upstream-performance-event', () => resolve(), { once: true });
        performance.dispatchEvent(new Event('upstream-performance-event'));
    });
});

Deno.test('localStorage: overwriting stringifies and replaces the value', () => {
    const key = `cno-perf-storage-nav-${Deno.pid}-${Date.now()}-123`;
    localStorage.setItem(key, 'first');
    localStorage.setItem(key, 456 as unknown as string);
    strictEqual(localStorage.getItem(key), '456');
    localStorage.removeItem(key);
    strictEqual(localStorage.getItem(key), null);
});

Deno.test({ name: 'navigator TCP: delayed reads preserve bytes through EOF and settle closed', timeout: 10000 }, async () => {
    const hostname = '127.0.0.1';
    const listener = Deno.listen({ hostname, port: 0 });
    const options = { remoteAddress: hostname, remotePort: listener.addr.port, noDelay: true, keepAlive: true };
    try {
        const socket = await opensocket.openTCPSocket(options);
        const peer = await listener.accept();
        try {
            const writer = socket.writable.getWriter();
            await writer.write(Uint8Array.of(42));
            const byte = new Uint8Array(1);
            strictEqual(await peer.read(byte), 1);
            strictEqual(byte[0], 42);
            const reader = socket.readable.getReader();
            const expected = new Uint8Array(512 * 1024 + 73);
            for (let index = 0; index < expected.length; index++) expected[index] = index % 251;
            const send = writeAll(peer, expected).then(() => peer.closeWrite());
            const receive = async () => {
                const actual = new Uint8Array(expected.length);
                let offset = 0;
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!offset) await new Promise(resolve => setTimeout(resolve, 0));
                    actual.set(value, offset);
                    offset += value.length;
                }
                strictEqual(offset, expected.length);
                ok(algorithm.bytesEqual(actual, expected));
            };
            await withTimeout(Promise.all([send, receive(), socket.closed]), 5000, 'TCP drain');
            await rejects(writer.write(byte));
        } finally {
            peer.close();
            await socket.close();
        }
    } finally {
        listener.close();
    }
    await rejects(opensocket.openTCPSocket(options));
});

Deno.test({ name: 'navigator UDP: empty and queued datagrams retain boundaries and cancellation ends a pending read', timeout: 10000 }, async () => {
    const hostname = '127.0.0.1';
    const peer = Deno.listenDatagram({ hostname, port: 0, transport: 'udp' });
    const socket = await opensocket.openUDPSocket({ localAddress: hostname, localPort: 0 });
    try {
        const writer = socket.writable.getWriter();
        await writer.write({ remoteAddress: hostname, remotePort: peer.addr.port, data: Uint8Array.of(42) });
        const [sent, destination] = await withTimeout(peer.receive());
        deepStrictEqual([...sent], [42]);
        const reader = socket.readable.getReader();
        const reads = Promise.all([reader.read(), reader.read(), reader.read()]);
        for (const bytes of [[], [1, 2, 3], [4]]) await peer.send(Uint8Array.from(bytes), destination);
        const messages = await withTimeout(reads);
        deepStrictEqual(messages.map(({ value }) => [...value!.data]), [[], [1, 2, 3], [4]]);
        for (const { value } of messages) {
            strictEqual(value!.remoteAddress, hostname);
            strictEqual(value!.remotePort, peer.addr.port);
        }
        const pending = reader.read();
        await reader.cancel();
        strictEqual((await pending).done, true);
        await withTimeout(socket.closed);
    } finally {
        peer.close();
        await socket.close();
    }
});

Deno.test({ name: 'navigator: language falls back across locale env vars', timeout: 10000 }, async () => {
    const output = await new Deno.Command(Deno.execPath(), {
        args: ['eval', '--no-lock', 'console.log(JSON.stringify({ language: navigator.language, languages: navigator.languages }))'],
        clearEnv: true,
        env: { LC_ALL: 'zh_CN.UTF-8' },
    }).output();

    strictEqual(output.success, true);
    strictEqual(new TextDecoder().decode(output.stderr), '');
    deepStrictEqual(JSON.parse(new TextDecoder().decode(output.stdout)), {
        language: 'zh-CN',
        languages: ['zh-CN', 'zh'],
    });
});

Deno.test('navigator upstream: userAgentData exposes low entropy data and selected high entropy hints', async () => {
    ok(navigator.userAgent.includes('cno/'));
    ok(navigator.userAgent.includes('deno/'));

    const data = navigator.userAgentData;
    strictEqual(data.mobile, false);
    strictEqual(data.platform, navigator.platform);
    ok(data.brands.length >= 1);
    ok(data.brands.every((brand) => typeof brand.brand === 'string' && typeof brand.version === 'string'));

    deepStrictEqual(data.toJSON(), {
        brands: data.brands,
        mobile: false,
        platform: navigator.platform,
    });

    const highEntropy = await data.getHighEntropyValues(['fullVersionList', 'mobile', 'platform', 'not-a-hint']);
    strictEqual(highEntropy.mobile, false);
    strictEqual(highEntropy.platform, navigator.platform);
    deepStrictEqual(highEntropy.fullVersionList, data.brands);
    strictEqual('not-a-hint' in highEntropy, false);

    throws(() => new Navigator(), TypeError);
    throws(() => new NavigatorUAData(), TypeError);
});

Deno.test('navigator.permissions: query returns cached PermissionStatus by name', async () => {
    const first = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
    const second = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
    strictEqual(first, second);
    strictEqual(first.name, 'clipboard-read');
    strictEqual(first.state, 'granted');

    const geo = await navigator.permissions.query({ name: 'geolocation' as PermissionName });
    strictEqual(geo.state, 'prompt');
});

Deno.test('navigator.permissions: query rejects invalid descriptors', async () => {
    for (const descriptor of [
        undefined as unknown as PermissionDescriptor,
        {} as PermissionDescriptor,
        { name: 'not-real' as PermissionName },
    ]) {
        await rejects(() => navigator.permissions.query(descriptor), TypeError);
    }
});

Deno.test('navigator.clipboard: text round-trip and unsupported rich clipboard APIs', async () => {
    await navigator.clipboard.writeText('clip-text');
    strictEqual(await navigator.clipboard.readText(), 'clip-text');

    for (const operation of [() => navigator.clipboard.read(), () => navigator.clipboard.write([])]) {
        await rejects(operation, error => error instanceof DOMException && error.name === 'NotSupportedError');
    }
});

Deno.test('navigator upstream: share APIs report unsupported without side effects', async () => {
    strictEqual(navigator.canShare(), false);
    strictEqual(navigator.canShare({ title: 'hello', text: 'world', url: 'https://example.invalid/' }), false);

    await rejects(
        () => navigator.share({ title: 'hello' }),
        { name: 'NotSupportedError' },
    );
});

Deno.test('navigator: getBattery returns cached full battery status', async () => {
    const nav = navigator as Navigator & { getBattery(): Promise<any> };
    const first = await nav.getBattery();
    const second = await nav.getBattery();
    strictEqual(first, second);
    strictEqual(first.charging, true);
    strictEqual(first.chargingTime, 0);
    strictEqual(first.dischargingTime, Infinity);
    strictEqual(first.level, 1);
});
