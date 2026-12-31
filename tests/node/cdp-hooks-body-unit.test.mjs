// @cno-host: false
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

// Transform only these two modules: native transports are fixture boundaries,
// while the real Hooks implementation and wire enum values stay under test.
function compile(path) {
    return transformSync(readFileSync(new URL(path, import.meta.url), 'utf8'), {
        loader: 'ts', format: 'cjs', target: 'es2024',
        define: { 'import.meta.use': '__useNative' },
    }).code;
}
const hooksCode = compile('../../src/inspector/main/hooks.ts');
const wireModule = { exports: {} };
runInNewContext(compile('../../src/inspector/shared/wire.ts'), { module: wireModule });
const wire = wireModule.exports;

function fixture({ preview = 16, budget = 8 } = {}) {
    const clock = { now: 200_000 };
    const callbacks = {};
    const events = [];
    const allocations = [];
    const copies = [];
    const control = { budget: String(budget), throwEmit: false };
    const channels = new Map();
    const bus = {
        get: (namespace, key) => channels.get(namespace + ':' + key),
        set: (namespace, key, value) => channels.set(namespace + ':' + key, value),
        delete: (namespace, key) => channels.delete(namespace + ':' + key),
    };
    const trackedUint8Array = new Proxy(Uint8Array, {
        construct(target, args) {
            const input = args[0];
            const copying = ArrayBuffer.isView(input);
            allocations.push(copying ? input.byteLength : input);
            if (copying) copies.push(input.byteLength);
            return Reflect.construct(target, args);
        },
    });
    const algorithm = {
        bytesConcat(chunks) {
            const merged = new trackedUint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
            let offset = 0;
            for (const chunk of chunks) {
                merged.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return merged;
        },
    };
    const modules = {
        '../../../cno/src/utils/memory-tier': {
            getTierLimits: () => ({ inspectorPreviewBodyBytes: preview, maxPendingBodyBytes: 8 }),
        },
        '../../../cno/src/utils/network-hooks': {
            setFetchHook: hook => { callbacks.fetch = hook; },
            setServeHook: hook => { callbacks.serve = hook; },
            setWebSocketHook: hook => { callbacks.websocket = hook; },
            setFetchInterceptHook: hook => { callbacks.intercept = hook; },
            getFetchHook: () => callbacks.fetch,
            getServeHook: () => callbacks.serve,
            getWebSocketHook: () => callbacks.websocket,
            getFetchInterceptHook: () => callbacks.intercept,
            captureUserNetworkCallFrames: () => undefined,
        },
        '../../../cts/src/utils/memfs': {},
        '../../../cts/src/utils/path': {},
        '../shared/native': { native: {} },
        '../shared/errors': {},
        '../shared/console-utils': {},
        '../shared/user-files': {},
        '../shared/wire': wire,
        '../../env': { readEnv: () => control.budget },
    };
    const module = { exports: {} };
    runInNewContext(hooksCode, {
        module,
        require(path) {
            assert.ok(Object.hasOwn(modules, path), `unexpected dependency: ${path}`);
            return modules[path];
        },
        __useNative: name => name === 'evbus' ? bus : name === 'algorithm' ? algorithm : {},
        Date: { now: () => clock.now },
        Uint8Array: trackedUint8Array,
    });
    const hooks = new module.exports.Hooks({
        emit(ev, params) {
            if (control.throwEmit) throw new Error('worker gone');
            events.push({ ev, params });
            return true;
        },
    }, {});
    hooks.installNetwork();
    return {
        hooks, states: hooks.bodySources, callbacks, events, copies, allocations, clock, control,
        data(source, requestId, bytes) {
            const data = Uint8Array.from(bytes);
            callbacks[source].onData({ requestId, data, timestamp: clock.now / 1000 });
            return data;
        },
        finish(source, requestId, extra = {}) {
            callbacks[source].onFinished({ requestId, success: true, timestamp: clock.now / 1000, ...extra });
            return events.at(-1)?.params;
        },
        resetCopies() { copies.length = 0; allocations.length = 0; },
    };
}

const bytesOf = chunks => chunks === undefined ? undefined : Array.from(chunks, chunk => [...chunk]);

test('hooks websocket frames share one payload shape with direction-specific events', () => {
    const f = fixture();
    const frame = { source: 'fetch', requestId: 'ws', opcode: 1, masked: true, payloadData: 'ping', timestamp: 1 };
    f.callbacks.websocket.onFrameReceived(frame);
    f.callbacks.websocket.onFrameSent({ ...frame, masked: false, payloadData: 'pong' });
    assert.deepEqual(f.events.map(({ ev, params }) => [
        ev, params.ev, params.source, params.requestId, params.opcode, params.masked, params.payloadData, params.timestamp,
    ]), [
        [wire.WorkerEvent.NetWs, wire.NetWSKind.Recv, 'fetch', 'ws', 1, true, 'ping', 1],
        [wire.WorkerEvent.NetWs, wire.NetWSKind.Sent, 'fetch', 'ws', 1, false, 'pong', 1],
    ]);
});

test('hooks body states retain source-specific events, metadata and independent counters', () => {
    const f = fixture();
    const connection = { remoteIPAddress: '127.0.0.1', remotePort: 443 };
    for (const source of ['fetch', 'serve']) {
        const info = { requestId: 'same', timestamp: 1, url: 'https://example.test/', method: 'GET', headers: {} };
        f.callbacks[source].onRequest({ ...info, postData: null, resourceType: 'XHR' });
        f.callbacks[source].onResponse({ ...info, status: 200, statusText: 'OK', resourceType: 'XHR', connection });
    }
    assert.deepEqual(f.events.map(event => [event.ev, event.params.ev, event.params.source]), [
        [wire.WorkerEvent.NetFetch, wire.NetworkEventKind.Req, 'fetch'],
        [wire.WorkerEvent.NetFetch, wire.NetworkEventKind.Res, 'fetch'],
        [wire.WorkerEvent.NetServe, wire.NetworkEventKind.Req, 'serve'],
        [wire.WorkerEvent.NetServe, wire.NetworkEventKind.Res, 'serve'],
    ]);
    assert.equal(f.events[0].params.postData, undefined);
    assert.equal(f.events[0].params.resourceType, 'XHR');
    assert.equal(f.events[1].params.connection, connection);
    assert.equal(f.events[3].params.statusText, 'OK');
    assert.ok(!Object.hasOwn(f.events[3].params, 'connection'));
    f.events.length = 0;
    f.data('fetch', 'same', [1, 2]);
    f.data('serve', 'same', [3, 4, 5]);
    assert.equal(f.events.length, 0, 'buffered chunks do not emit Data events');
    assert.equal(f.hooks.memoryUsage().fetchBodyBufferBytes, 2);
    assert.equal(f.hooks.memoryUsage().serveBodyBufferBytes, 3);
    const fetchDone = f.finish('fetch', 'same', { connection, success: false, errorText: 'failed' });
    assert.deepEqual(structuredClone(fetchDone), {
        ev: wire.NetworkEventKind.Done, source: 'fetch', requestId: 'same', timestamp: 200,
        success: false, errorText: 'failed', connection, body: [new Uint8Array([1, 2])], totalBytes: 2,
    });
    assert.equal(f.states.serve.bytes, 3, 'finishing fetch must not clear the same serve id');
    const serveDone = f.finish('serve', 'same', { connection });
    assert.equal(serveDone.ev, wire.NetworkEventKind.Done);
    assert.equal(serveDone.source, 'serve');
    assert.equal(serveDone.totalBytes, 3);
    assert.deepEqual(bytesOf(serveDone.body), [[3, 4, 5]]);
    assert.ok(!Object.hasOwn(serveDone, 'connection'));
    assert.deepEqual(f.events.map(event => event.ev), [wire.WorkerEvent.NetFetch, wire.WorkerEvent.NetServe]);
});

for (const source of ['fetch', 'serve']) {
    test(`hooks ${source}: copy only buffered or live bytes, keep dropped-byte totals`, () => {
        const f = fixture({ budget: 32 });
        const state = f.states[source];
        const first = f.data(source, 'body', [1, 2, 3, 4]);
        first.fill(255);
        assert.deepEqual([...state.buffers.get('body').chunks[0]], [1, 2, 3, 4]);
        assert.deepEqual(f.copies, [4]);
        f.resetCopies();
        f.data(source, 'body', new Uint8Array(13));
        assert.deepEqual(f.copies, [], 'preview overflow must not copy discarded input');
        assert.deepEqual(f.allocations.filter(size => size > 0), []);
        assert.equal(state.buffers.get('body').total, 0, 'preview truncation retains its reaper placeholder');
        assert.equal(state.bytes, 0);
        assert.deepEqual([...state.completed.get('body').data], [1, 2, 3, 4]);
        f.data(source, 'body', new Uint8Array(5));
        assert.deepEqual(f.copies, [], 'already-dropped chunks must not be copied');
        assert.deepEqual(f.events.map(({ params }) => [params.source, params.data.byteLength, params.byteLength]),
            [[source, 0, 13], [source, 0, 5]]);
        const event = source === 'fetch' ? wire.WorkerEvent.NetFetch : wire.WorkerEvent.NetServe;
        assert.ok(f.events.every(({ ev, params }) => ev === event && params.ev === wire.NetworkEventKind.Data && params.timestamp === 200));

        assert.deepEqual([...f.hooks.enableStreamingForRequest('body', source)], [1, 2, 3, 4]);
        assert.equal(state.dropped.has('body'), false);
        f.resetCopies();
        const live = f.data(source, 'body', [7, 8, 9]);
        live.fill(255);
        assert.deepEqual(f.copies, [3]);
        assert.deepEqual([...f.events.at(-1).params.data], [7, 8, 9]);
        assert.equal(f.finish(source, 'body').totalBytes, 25);
        assert.equal(state.live.size, 0);
        assert.equal(state.dropped.size, 0);
    });

    test(`hooks ${source}: capacity evicts other requests FIFO before the current buffer`, () => {
        const f = fixture();
        const state = f.states[source];
        f.data(source, 'current', [1, 2, 3, 4]);
        f.data(source, 'older', [5, 6]);
        f.data(source, 'newer', [7, 8]);
        const current = state.buffers.get('current');
        f.data(source, 'current', [9, 10, 11]);
        assert.equal(state.buffers.get('current'), current, 'the caller-held buffer must remain attached');
        assert.deepEqual([...state.completed.keys()], ['older', 'newer']);
        assert.deepEqual([...state.buffers.keys()], ['current']);
        assert.equal(state.bytes, 7);
        f.resetCopies();
        f.data(source, 'oversized', new Uint8Array(9));
        assert.equal(state.bytes, 7, 'a chunk that cannot fit must not evict other bodies');
        assert.equal(f.finish(source, 'oversized').totalBytes, 9);
        f.data(source, 'current', [12, 13]);
        assert.deepEqual(f.copies, [], 'capacity rejection must not copy incoming bytes');
        assert.equal(state.buffers.size, 0, 'capacity drops do not leave preview placeholders');
        assert.equal(state.bytes, 0, 'no orphaned buffer may inflate the counter');
        assert.deepEqual([...state.completed.keys()], ['older', 'newer', 'current']);
        assert.equal(f.finish(source, 'current').totalBytes, 9);
    });

    test(`hooks ${source}: streaming hands off an owned history once, in one allocation`, () => {
        for (const [chunks, expected] of [
            [[], []], [[[1, 2]], [1, 2]], [[[1, 2], [3]], [1, 2, 3]],
            [[[4, 5], [6, 7]], [4, 5]], [[[1, 2, 3, 4]], []],
        ]) {
            const session = fixture({ preview: 3 });
            const state = session.states[source];
            for (const chunk of chunks) session.data(source, 'handoff', chunk);
            const retained = state.completed.get('handoff')?.data;
            const originals = retained ? [retained] : state.buffers.get('handoff')?.chunks ?? [];
            session.resetCopies();
            const data = session.hooks.enableStreamingForRequest('handoff', source);
            assert.deepEqual([...data], expected);
            assert.deepEqual(session.allocations, [expected.length]);
            for (const original of originals) assert.notEqual(data.buffer, original.buffer);
            assert.equal(state.buffers.size, 0);
            assert.equal(state.completed.size, 0);
            assert.equal(state.bytes, 0);
            assert.equal(session.hooks.enableStreamingForRequest('handoff', source).byteLength, 0);
            assert.equal(session.finish(source, 'handoff').totalBytes, chunks.flat().length);
        }
    });

    test(`hooks ${source}: completed previews are capped FIFO and Done preserves absent/empty bodies`, () => {
        const f = fixture({ preview: 2 });
        const state = f.states[source];
        assert.equal(f.finish(source, 'absent').body, undefined);
        f.data(source, 'zero-chunk', []);
        assert.deepEqual(bytesOf(f.finish(source, 'zero-chunk').body), [[]]);
        for (let i = 0; i < 52; i++) {
            f.data(source, `r${i}`, [i]);
            f.data(source, `r${i}`, [1, 2]);
        }
        assert.equal(state.completed.size, 50);
        assert.equal(state.completed.keys().next().value, 'r2');
        assert.equal(state.bytes, 0);
        assert.deepEqual(bytesOf(f.finish(source, 'r0').body), [], 'evicted preview leaves an empty placeholder');
        const done = f.finish(source, 'r51');
        assert.deepEqual(bytesOf(done.body), [[51]]);
        assert.equal(done.totalBytes, 3);
    });

    test(`hooks ${source}: cleanup follows activity and reclaims dropped bodies without Done`, () => {
        const session = fixture({ preview: 4, budget: 3 });
        const state = session.states[source];
        session.data(source, 'truncated', [1]);
        session.data(source, 'truncated', [2, 3, 4, 5]);
        session.data(source, 'dropped', [1, 2, 3, 4]);
        session.data(source, 'buffered', [1]);
        session.hooks.enableStreamingForRequest('live', source);
        session.clock.now += 30_000;
        session.finish(source, 'tick');
        assert.ok(state.buffers.has('truncated'));
        session.clock.now += 29_999;
        session.finish(source, 'tick');
        assert.ok(state.buffers.has('truncated'));
        session.clock.now++;
        session.data(source, 'live', [1, 2]);
        assert.ok(!state.buffers.has('truncated'));
        assert.equal(state.completed.size, 1);
        session.clock.now += 60_000;
        session.data(source, 'buffered', [2]);
        assert.equal(state.dropped.size, 2);
        session.clock.now += 30_000;
        session.data(source, 'live', [3]);
        assert.deepEqual([...session.events.at(-1).params.data], [3]);
        assert.equal(state.dropped.size, 0);
        assert.equal(state.completed.size, 0);
        assert.equal(session.finish(source, 'live').totalBytes, 3);
        assert.equal(state.bytes, 2);
        session.clock.now += 120_001;
        session.hooks.enableStreamingForRequest('new', source);
        assert.equal(state.buffers.size, 0);
        assert.equal(state.bytes, 0);
    });
}

test('hooks streaming keeps legacy combined history and expires each source independently', () => {
    const { data, hooks, states, finish, clock } = fixture();
    data('fetch', 'same', [1, 2]);
    data('serve', 'same', [3, 4]);
    assert.deepEqual([...hooks.enableStreamingForRequest('same')], [1, 2, 3, 4]);
    assert.equal(hooks.enableStreamingForRequest('same').byteLength, 0);
    assert.equal(states.fetch.bytes + states.serve.bytes, 0);
    assert.equal(finish('fetch', 'same').totalBytes, 2);
    assert.ok(states.serve.live.has('same'));
    hooks.enableStreamingForRequest('only', 'fetch');
    assert.ok(!states.serve.live.has('only'));
    for (let index = 0; index < 500; index++) {
        hooks.enableStreamingForRequest(String(index), 'serve');
        data('fetch', String(index), new Uint8Array(9));
    }
    assert.equal(states.fetch.live.size, 1);
    assert.equal(states.serve.live.size, 501);
    clock.now += 120_001;
    data('fetch', 'same', [9]);
    assert.equal(states.fetch.live.size + states.serve.live.size + states.fetch.dropped.size, 0);
    assert.deepEqual(bytesOf(finish('fetch', 'same').body), [[9]]);
});

test('hooks pending-byte limit still reads changing environment values with the same fallback', () => {
    const f = fixture();
    for (const [value, expected] of [[null, 8], ['', 8], ['0', 8], ['-1', 8], ['invalid', 8], ['Infinity', 8], ['16.9', 16], ['0.5', 0]]) {
        f.control.budget = value;
        assert.equal(f.hooks.maxPendingBodyBytes(), expected);
    }
});

test('hooks release failed interceptions and teardown drains both sources', async () => {
    const { callbacks, hooks, states, data, finish, control } = fixture();
    const pending = callbacks.intercept.onRequest({ requestId: 'pending' });
    control.throwEmit = true;
    const undelivered = callbacks.intercept.onRequest({ requestId: 'no-worker' });
    assert.equal(hooks.memoryUsage().pendingIntercepts, 1);
    assert.equal(await undelivered, null);
    for (const source of ['fetch', 'serve']) {
        hooks.enableStreamingForRequest('live', source);
        data(source, 'live', [1, 2]);
        finish(source, 'live');
        data(source, 'truncated', [3]);
        data(source, 'truncated', new Uint8Array(16));
        data(source, 'pending', [4]);
        hooks.enableStreamingForRequest('still-open', source);
    }
    hooks.teardown();
    assert.equal(await pending, null);
    for (const count of Object.values(hooks.memoryUsage())) assert.equal(count, 0);
    for (const state of Object.values(states)) {
        for (const [name, value] of Object.entries(state)) assert.equal(name === 'bytes' ? value : value.size, 0);
    }
    assert.ok(Object.values(callbacks).every(hook => hook === null));
});
