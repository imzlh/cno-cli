import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { Http2Session } from '../../cno/src/node/http2/session.ts';
import { Http2Server } from '../../cno/src/node/http2/server.ts';
import { getDefaultSettings } from '../../cno/src/node/http2/settings.ts';
import type { ProtocolConnectionEvents } from '@cnojs/http/protocol';
import { withTimeout } from '../_helpers/timeout.ts';

function attach(session: Http2Session, events: string[]) {
    const configured: unknown[] = [];
    const native = {
        localSettings: getDefaultSettings(),
        remoteSettings: getDefaultSettings(),
        onsend: null as ((chunk: Uint8Array) => void) | null,
        onbeginframe: null as ((frameType: number, streamId: number, flags: number) => void) | null,
        onsettings: (ack: boolean) => { events.push(`native:${ack}`); },
        configure(settings: object) {
            const names = ['headerTableSize', 'enablePush', 'maxConcurrentStreams', 'initialWindowSize', 'maxFrameSize', 'maxHeaderListSize'];
            if (names.some(name => Reflect.get(settings, name) !== undefined)) configured.push(settings);
        },
    };
    Reflect.set(session, 'conn', { session: native, on() {}, close() {}, destroy() {} });
    Reflect.get(session, 'onTransportAttached').call(session, false);
    session.on('localSettings', () => events.push('local'));
    session.on('remoteSettings', () => events.push('remote'));
    return { native, configured };
}

Deno.test('http2: server close drains every session before rethrowing observer errors', () => {
    const server = new Http2Server();
    const events: number[] = [];
    const sessions = Reflect.get(server, 'sessions') as Set<{ close(): void }>;
    sessions.add({ close() { events.push(1); throw undefined; } });
    sessions.add({ close() { events.push(2); } });

    throws(() => server.close(), error => error === undefined);
    deepStrictEqual(events, [1, 2]);
});

Deno.test('http2: GOAWAY updates metadata and completes shutdown after throwing observers', async () => {
    for (const code of [0, 0xffff_ffff]) {
        for (const throwing of [false, true]) {
            const session = new Http2Session(0);
            const events: string[] = [];
            const observerFailure = new Error('GOAWAY observer failed');
            const handlers: Partial<ProtocolConnectionEvents> = {};
            Reflect.set(session, 'conn', {
                session: { localSettings: getDefaultSettings(), remoteSettings: getDefaultSettings() },
                on(callbacks: Partial<ProtocolConnectionEvents>) { Object.assign(handlers, callbacks); },
                beginDrain() { events.push('drain'); },
                isClosed() { return false; },
                destroy() { events.push('destroy'); session.onConnectionClosed(); },
            });
            Reflect.get(session, 'onTransportAttached').call(session, false);
            strictEqual(session.goawayCode, 0);
            strictEqual(session.goawayLastStreamID, 0);
            session.on('goaway', (receivedCode, lastStreamId, opaqueData) => {
                strictEqual(receivedCode, code);
                strictEqual(lastStreamId, 7);
                strictEqual(session.goawayCode, code);
                strictEqual(session.goawayLastStreamID, 7);
                strictEqual(session.closed, false);
                strictEqual(session.destroyed, false);
                ok(Buffer.isBuffer(opaqueData));
                deepStrictEqual([...opaqueData], [0, 128, 255]);
                events.push('goaway');
                if (throwing) throw observerFailure;
            });
            session.on('error', error => {
                strictEqual(error.code, 'ERR_HTTP2_SESSION_ERROR');
                strictEqual(error.message, `Session closed with error code ${code}`);
                strictEqual('errno' in error, false);
                events.push('error');
            });
            const closed = Promise.withResolvers<void>();
            session.on('close', () => { events.push('close'); closed.resolve(); });
            const notify = () => handlers.onGoaway!(7, code, new Uint8Array([0, 128, 255]));
            if (throwing) throws(notify, error => error === observerFailure);
            else notify();
            strictEqual(session.closed, true);
            if (code === 0) {
                deepStrictEqual(events, ['goaway', 'drain']);
                session.onConnectionClosed();
                await Promise.resolve();
                deepStrictEqual(events, ['goaway', 'drain', 'close']);
            } else {
                await withTimeout(closed.promise, 1000, 'GOAWAY error notification');
                deepStrictEqual(events, ['goaway', 'destroy', 'error', 'close']);
            }
            strictEqual(session.destroyed, true);
        }
    }
});

Deno.test({ name: 'http2: session timeout follows inbound and outbound activity', timeout: 5000 }, async () => {
    const session = new Http2Session(0);
    const { native } = attach(session, []);
    const timedOut = Promise.withResolvers<void>();
    let timeoutCount = 0;
    session.on('timeout', () => {
        timeoutCount++;
        timedOut.resolve();
    });
    session.setTimeout(500);

    try {
        await new Promise(resolve => setTimeout(resolve, 300));
        native.onbeginframe?.(0, 1, 0);
        await new Promise(resolve => setTimeout(resolve, 300));
        strictEqual(timeoutCount, 0, 'inbound frame resets the idle deadline');
        native.onsend?.(new Uint8Array(0));
        await new Promise(resolve => setTimeout(resolve, 300));
        strictEqual(timeoutCount, 0, 'outbound frame resets the idle deadline');
        await withTimeout(timedOut.promise, 500, 'HTTP/2 idle timeout');
        strictEqual(timeoutCount, 1);
    } finally {
        session.destroy();
    }
});

Deno.test('http2: initial settings and repeated acknowledgements preserve frame order', () => {
    const session = new Http2Session(0, { initialWindowSize: 131072 });
    strictEqual(session.localSettings.initialWindowSize, 131072);
    strictEqual(session.localSettings.headerTableSize, getDefaultSettings().headerTableSize);
    strictEqual(session.localSettings.maxHeaderListSize, getDefaultSettings().maxHeaderListSize);
    const events: string[] = [];
    session.settings({ maxConcurrentStreams: 1 }, () => events.push('first'));
    session.settings({ maxConcurrentStreams: 2 });
    const { native, configured } = attach(session, events);
    const handler = native.onsettings;
    session.settings({ maxConcurrentStreams: 3 }, () => events.push('third'));
    strictEqual(native.onsettings, handler, 'settings must not wrap the ACK handler again');
    strictEqual(configured.length, 3);

    native.onsettings(false);
    deepStrictEqual(events, ['native:false', 'remote']);
    native.onsettings(true);
    deepStrictEqual(events, ['native:false', 'remote', 'native:true', 'local']);
    strictEqual(session.pendingSettingsAck, true, 'initial ACK must leave explicit SETTINGS pending');
    native.onsettings(true);
    native.onsettings(true);
    deepStrictEqual(events.slice(4), ['native:true', 'first', 'local', 'native:true', 'local']);
    strictEqual(session.pendingSettingsAck, true);
    native.onsettings(true);
    deepStrictEqual(events.slice(-3), ['native:true', 'third', 'local']);
    strictEqual(session.pendingSettingsAck, false);
    events.length = 0;
    for (let index = 0; index < 20; index++) {
        session.settings({ maxConcurrentStreams: index + 1 }, () => events.push('callback'));
        strictEqual(native.onsettings, handler);
        native.onsettings(true);
        strictEqual(session.pendingSettingsAck, false);
    }
    deepStrictEqual(events, Array.from({ length: 20 }, () => ['native:true', 'callback', 'local']).flat());
    session.destroy();
});

Deno.test('http2: ping callbacks match ACK payloads and reject invalid lengths', () => {
    const session = new Http2Session(0);
    let onping: ((isAck: boolean, payload: Uint8Array) => void) | null = null;
    const sent: Uint8Array[] = [];
    Reflect.set(session, 'conn', {
        session: {
            localSettings: getDefaultSettings(),
            remoteSettings: getDefaultSettings(),
            configure() {},
            ping(payload: Uint8Array) { sent.push(payload); },
            get onping() { return onping; },
            set onping(value: typeof onping) { onping = value; },
        },
        on() {},
        close() {},
        destroy() {},
    });
    Reflect.get(session, 'onTransportAttached').call(session, false);

    const callbacks: string[] = [];
    const first = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const second = new Uint8Array([8, 7, 6, 5, 4, 3, 2, 1]);
    session.ping(first, (error, _duration, payload) => callbacks.push(`first:${error}:${payload[0]}`));
    session.ping(second, (error, _duration, payload) => callbacks.push(`second:${error}:${payload[0]}`));
    session.ping(first, (error, _duration, payload) => callbacks.push(`third:${error}:${payload[0]}`));
    session.ping(undefined, (error, _duration, payload) => callbacks.push(`default:${error}:${payload.length}`));
    strictEqual(sent.length, 4);
    strictEqual(sent[3]?.byteLength, 8);
    throws(() => session.ping(new Uint8Array(7)), { code: 'ERR_HTTP2_PING_LENGTH' });
    onping?.(true, second);
    onping?.(true, first);
    onping?.(true, first);
    onping?.(true, sent[3]!);
    deepStrictEqual(callbacks, ['second:null:8', 'first:null:1', 'third:null:1', 'default:null:8']);
    session.destroy();
});

Deno.test('http2: closing a session cancels pings before close with only an error', () => {
    const session = new Http2Session(0);
    const events: string[] = [];
    const native = {
        localSettings: getDefaultSettings(),
        remoteSettings: getDefaultSettings(),
        configure() {},
        ping() {},
    };
    Reflect.set(session, 'conn', { session: native, on() {}, close() {}, destroy() {} });
    Reflect.get(session, 'onTransportAttached').call(session, false);

    let callbackArgs: unknown[] | undefined;
    session.on('close', () => events.push('close'));
    session.ping(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), (...args) => {
        callbackArgs = args;
        events.push('ping');
    });
    session.close();

    strictEqual(callbackArgs?.length, 1);
    strictEqual((callbackArgs?.[0] as { code?: string }).code, 'ERR_HTTP2_PING_CANCEL');
    deepStrictEqual(events, ['ping', 'close']);
});

Deno.test('http2: destroy during drain emits error before close', () => {
    const session = new Http2Session(0);
    const events: string[] = [];
    const failure = new Error('destroyed during drain');
    const native = { localSettings: getDefaultSettings(), remoteSettings: getDefaultSettings(), configure() {}, ping() {} };
    const conn = {
        session: native,
        on() {},
        beginDrain() {},
        isClosed() { return false; },
        destroy() { session.onConnectionClosed(); },
        close() {},
    };
    Reflect.set(session, 'conn', conn);
    Reflect.get(session, 'onTransportAttached').call(session, false);
    session.on('error', error => {
        strictEqual(error, failure);
        events.push('error');
    });
    session.on('close', () => events.push('close'));
    session.close();
    session.destroy(failure);
    deepStrictEqual(events, ['error', 'close']);
});

Deno.test('http2: destroy from close listener does not emit close twice', () => {
    const session = new Http2Session(0);
    let closeEvents = 0;
    session.on('close', () => {
        closeEvents++;
        session.destroy();
    });

    session.destroy();
    strictEqual(closeEvents, 1);
});

Deno.test('http2: destroy from connection-close listener does not emit close twice', () => {
    const session = new Http2Session(0);
    const native = { localSettings: getDefaultSettings(), remoteSettings: getDefaultSettings(), configure() {}, ping() {} };
    Reflect.set(session, 'conn', { session: native, on() {}, close() {}, destroy() {} });
    Reflect.get(session, 'onTransportAttached').call(session, false);
    let closeEvents = 0;
    session.on('close', () => {
        closeEvents++;
        session.destroy();
    });

    session.onConnectionClosed();
    strictEqual(closeEvents, 1);
});

Deno.test('http2: close still drains after a ping callback throws', async () => {
    const session = new Http2Session(0);
    let drainStarted = false;
    Reflect.set(session, 'conn', {
        session: { localSettings: getDefaultSettings(), remoteSettings: getDefaultSettings(), configure() {}, ping() {} },
        on() {},
        beginDrain() { drainStarted = true; },
        isClosed() { return false; },
        close() {},
        destroy() {},
    });
    Reflect.get(session, 'onTransportAttached').call(session, false);
    const failure = new Error('ping callback failed');
    session.ping(new Uint8Array(8), () => { throw failure; });

    throws(() => session.close(), error => error === failure);
    strictEqual(drainStarted, true);
    session.onConnectionClosed();
    await Promise.resolve();
    strictEqual(session.destroyed, true);
});

Deno.test('http2: close schedules callbacks when drain error listeners throw', async () => {
    const session = new Http2Session(0);
    const transportFailure = new Error('drain failed');
    const errorListenerFailure = new Error('error listener failed');
    const closeListenerFailure = new Error('close listener failed');
    const events: string[] = [];
    Reflect.set(session, 'conn', {
        session: { localSettings: getDefaultSettings(), remoteSettings: getDefaultSettings(), configure() {}, ping() {} },
        on() {},
        beginDrain() { throw transportFailure; },
        isClosed() { return false; },
        close() {},
        destroy() {},
    });
    Reflect.get(session, 'onTransportAttached').call(session, false);
    session.on('error', error => {
        strictEqual(error, transportFailure);
        events.push('error');
        throw errorListenerFailure;
    });
    session.on('close', () => {
        events.push('close');
        throw closeListenerFailure;
    });
    let callbackRan = false;

    throws(() => session.close(() => { callbackRan = true; }), error => error === errorListenerFailure);
    deepStrictEqual(events, ['error', 'close']);
    await Promise.resolve();
    strictEqual(callbackRan, true);
    strictEqual(session.destroyed, true);
});

for (const terminal of ['close', 'destroy'] as const) {
    Deno.test(`http2: ${terminal} completes teardown when cancellation and error listeners throw`, async () => {
        const session = new Http2Session(0);
        const events: string[] = [];
        const callbackFailure = new Error('ping listener failed');
        const transportFailure = new Error('transport failed');
        Reflect.set(session, 'conn', {
            session: {
                localSettings: getDefaultSettings(),
                remoteSettings: getDefaultSettings(),
                configure() {},
                ping() {},
            },
            on() {},
            close() { events.push('transport'); },
            destroy() { events.push('transport'); },
        });
        Reflect.get(session, 'onTransportAttached').call(session, false);
        session.settings({ maxConcurrentStreams: 1 }, () => {});
        session.setTimeout(60_000);
        session.on('error', error => {
            strictEqual(error, transportFailure);
            events.push('error');
            throw new Error('error listener failed');
        });
        session.on('close', () => events.push('close'));
        const payload = new Uint8Array(8);
        session.ping(payload, error => {
            strictEqual((error as NodeJS.ErrnoException | null)?.code, 'ERR_HTTP2_PING_CANCEL');
            events.push('first');
            throw callbackFailure;
        });
        session.ping(payload, error => {
            strictEqual((error as NodeJS.ErrnoException | null)?.code, 'ERR_HTTP2_PING_CANCEL');
            events.push('second');
        });
        let callbackRan = false;
        try {
            throws(() => terminal === 'close'
                ? session.close(() => { callbackRan = true; })
                : session.destroy(transportFailure), error => error === callbackFailure);
            strictEqual(Reflect.get(session, 'conn'), null);
            strictEqual(Reflect.get(session, 'timeoutTimer'), null);
            strictEqual(Reflect.get(session, 'settingsAckWaiters').length, 0);
            strictEqual(session.pendingSettingsAck, false);
            strictEqual(events.filter(event => event === 'transport').length, 1);
            deepStrictEqual(events.filter(event => event !== 'transport'),
                terminal === 'close' ? ['first', 'second', 'close'] : ['first', 'second', 'error', 'close']);
            await Promise.resolve();
            strictEqual(callbackRan, terminal === 'close');
        } finally {
            session.setTimeout(0);
            session.destroy();
        }
    });
}

Deno.test('http2: empty and ignored settings still submit frames before later callbacks', () => {
    const session = new Http2Session(0);
    const events: string[] = [];
    const { native, configured } = attach(session, events);
    native.onsettings(true);
    events.length = 0;
    session.settings({}, () => events.push('empty'));
    session.settings({ unknownSetting: 1 }, () => events.push('ignored'));
    session.settings({ headerTableSize: 1024 }, () => events.push('next'));
    strictEqual(configured.length, 3);
    for (const _frame of configured) native.onsettings(true);
    deepStrictEqual(events, ['native:true', 'empty', 'local', 'native:true', 'ignored', 'local', 'native:true', 'next', 'local']);
    strictEqual(session.pendingSettingsAck, false);
    session.destroy();
});

for (const terminal of ['close', 'destroy'] as const) {
    Deno.test(`http2: ${terminal} releases queued SETTINGS references`, () => {
        const session = new Http2Session(0);
        session.settings({ maxConcurrentStreams: 1 }, () => {});
        session[terminal]();
        strictEqual(Reflect.get(session, 'queuedSettings').length, 0);
        strictEqual(Reflect.get(session, 'settingsAckWaiters').length, 0);
        strictEqual(session.pendingSettingsAck, false);
    });
}
