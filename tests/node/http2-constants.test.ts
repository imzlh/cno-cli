import { strictEqual, ok, throws } from 'node:assert';
import * as http2 from 'node:http2';
import * as net from 'node:net';
import { h2Available } from '@cnojs/http/h2-native';

Deno.test('http2 upstream: sensitiveHeaders is an unregistered symbol', () => {
    strictEqual(typeof http2.sensitiveHeaders, 'symbol');
    strictEqual(http2.sensitiveHeaders.description, 'sensitiveHeaders');
    strictEqual(Symbol.keyFor(http2.sensitiveHeaders), undefined);
});

Deno.test('http2: protocol constants preserve Node values', () => {
    for (const [constant, expected] of [
        ['NGHTTP2_NO_ERROR', 0x0], ['NGHTTP2_PROTOCOL_ERROR', 0x1], ['NGHTTP2_INTERNAL_ERROR', 0x2],
        ['NGHTTP2_FLOW_CONTROL_ERROR', 0x3], ['NGHTTP2_SETTINGS_TIMEOUT', 0x4], ['NGHTTP2_STREAM_CLOSED', 0x5],
        ['NGHTTP2_FRAME_SIZE_ERROR', 0x6], ['NGHTTP2_REFUSED_STREAM', 0x7], ['NGHTTP2_CANCEL', 0x8],
        ['NGHTTP2_COMPRESSION_ERROR', 0x9], ['NGHTTP2_CONNECT_ERROR', 0xa], ['NGHTTP2_ENHANCE_YOUR_CALM', 0xb],
        ['NGHTTP2_INADEQUATE_SECURITY', 0xc], ['NGHTTP2_HTTP_1_1_REQUIRED', 0xd],
        ['NGHTTP2_SETTINGS_HEADER_TABLE_SIZE', 0x1], ['NGHTTP2_SETTINGS_ENABLE_PUSH', 0x2],
        ['NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS', 0x3], ['NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE', 0x4],
        ['NGHTTP2_SETTINGS_MAX_FRAME_SIZE', 0x5], ['NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE', 0x6],
        ['HTTP2_HEADER_STATUS', ':status'], ['HTTP2_HEADER_METHOD', ':method'], ['HTTP2_HEADER_AUTHORITY', ':authority'],
        ['HTTP2_HEADER_SCHEME', ':scheme'], ['HTTP2_HEADER_PATH', ':path'],
        ['HTTP2_HEADER_CONTENT_TYPE', 'content-type'], ['HTTP2_HEADER_CONTENT_LENGTH', 'content-length'],
        ['HTTP2_METHOD_GET', 'GET'], ['HTTP2_METHOD_POST', 'POST'],
        ['HTTP_STATUS_OK', 200], ['HTTP_STATUS_NOT_FOUND', 404],
        ['DEFAULT_SETTINGS_HEADER_TABLE_SIZE', 4096], ['DEFAULT_SETTINGS_ENABLE_PUSH', 1],
        ['DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE', 65535],
        ['NGHTTP2_SESSION_SERVER', 0], ['NGHTTP2_SESSION_CLIENT', 1],
        ['NGHTTP2_STREAM_STATE_IDLE', 1], ['NGHTTP2_STREAM_STATE_OPEN', 2],
        ['NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE', 6], ['NGHTTP2_STREAM_STATE_CLOSED', 7],
        ['NGHTTP2_ERR_FRAME_SIZE_ERROR', -522], ['NGHTTP2_DEFAULT_WEIGHT', 16],
        ['DEFAULT_SETTINGS_MAX_FRAME_SIZE', 16384], ['DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE', 65535],
        ['DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS', 4294967295], ['MAX_INITIAL_WINDOW_SIZE', 2147483647],
        ['MAX_MAX_FRAME_SIZE', 16777215], ['MIN_MAX_FRAME_SIZE', 16384],
        ['PADDING_STRATEGY_NONE', 0], ['PADDING_STRATEGY_MAX', 2],
        ['NGHTTP2_STREAM_STATE_RESERVED_LOCAL', 3], ['HTTP2_METHOD_MKCALENDAR', 'MKCALENDAR'],
        ['HTTP2_HEADER_X_FRAME_OPTIONS', 'x-frame-options'], ['HTTP_STATUS_TEAPOT', 418],
    ] as const) {
        strictEqual(http2.constants[constant], expected, constant);
    }
});

// Server factories require the native H2 extension and otherwise fail closed.
Deno.test({
    name: 'http2: server factories build a listenable server when H2 is available',
    ignore: !h2Available(),
}, () => {
    const s = http2.createServer();
    try {
        ok(s instanceof net.Server, 'Http2Server must extend net.Server');
    } finally {
        s.close();
    }
});

Deno.test({
    name: 'http2: server factories fail closed when H2 is unavailable',
    ignore: h2Available(),
}, () => {
    for (const make of [
        () => http2.createServer(),
        () => http2.createSecureServer({ key: 'k', cert: 'c' }),
    ]) {
        throws(make, /HTTP\/2|CNO_EMBED_EXT_H2|not available/i);
    }
});

Deno.test('http2 upstream: each constant is non-writable and non-configurable', () => {
    const d = Object.getOwnPropertyDescriptor(http2.constants, 'NGHTTP2_NO_ERROR');
    strictEqual(d?.writable, false);
    strictEqual(d?.enumerable, true);
    strictEqual(d?.configurable, false);
    // Node leaves the container extensible and unfrozen.
    strictEqual(Object.isFrozen(http2.constants), false);
    strictEqual(Object.isExtensible(http2.constants), true);
    try {
        (http2.constants as unknown as Record<string, number>)['NGHTTP2_NO_ERROR'] = 123;
    } catch { /* strict-mode TypeError is fine too */ }
    strictEqual(http2.constants.NGHTTP2_NO_ERROR, 0);
});

Deno.test('http2 upstream: getDefaultSettings returns a null-prototype object', () => {
    const d = http2.getDefaultSettings();
    strictEqual(Object.getPrototypeOf(d), null);
    // Distinct object each call, so mutations cannot leak into the defaults.
    const other = http2.getDefaultSettings();
    strictEqual(d === other, false);
    (d as Record<string, number>)['headerTableSize'] = 999;
    strictEqual(http2.getDefaultSettings().headerTableSize, 4096);
});

Deno.test('http2 upstream: getPackedSettings treats a missing argument as {}', () => {
    strictEqual(http2.getPackedSettings().length, 0);
    strictEqual(http2.getPackedSettings(undefined).length, 0);
    throws(() => {
        http2.getPackedSettings(null as unknown as undefined);
    }, { code: 'ERR_INVALID_ARG_TYPE' });
});

Deno.test('http2 upstream: enablePush/enableConnectProtocol accept only booleans', () => {
    for (const key of ['enablePush', 'enableConnectProtocol']) {
        for (const bad of [0, 1, 2, '1', null]) {
            throws(() => {
                http2.getPackedSettings({ [key]: bad } as unknown as undefined);
            }, { code: 'ERR_HTTP2_INVALID_SETTING_VALUE' }, `${key}=${JSON.stringify(bad)}`);
        }
    }
    strictEqual(http2.getPackedSettings({ enablePush: true }).toString('hex'), '000200000001');
    strictEqual(http2.getPackedSettings({ enablePush: false }).toString('hex'), '000200000000');
});

Deno.test('http2 upstream: unknown SETTINGS ids surface as customSettings', () => {
    // Unknown ids are collected, keyed by numeric id, last-one-wins.
    const u = http2.getUnpackedSettings(Buffer.from('009900000001', 'hex'));
    strictEqual((u.customSettings as Record<string, number>)['153'], 1);
    const dup = http2.getUnpackedSettings(Buffer.from('009900000001009900000002', 'hex'));
    strictEqual((dup.customSettings as Record<string, number>)['153'], 2);
    // Known ids stay named; the custom bucket is created lazily in scan order.
    const mixed = http2.getUnpackedSettings(Buffer.from('000100001000009900000003', 'hex'));
    strictEqual(mixed.headerTableSize, 4096);
    strictEqual((mixed.customSettings as Record<string, number>)['153'], 3);
    ok(!('customSettings' in http2.getUnpackedSettings(Buffer.from('000100001000', 'hex'))));
});

Deno.test('http2 upstream: customSettings is packed back onto the wire', () => {
    strictEqual(
        http2.getPackedSettings({ customSettings: { 0x99: 7 } } as unknown as undefined).toString('hex'),
        '009900000007',
    );
    // Sorted by id alongside named settings.
    strictEqual(
        http2.getPackedSettings(
            { customSettings: { 0x99: 7 }, headerTableSize: 4096 } as unknown as undefined,
        ).toString('hex'),
        '000100001000009900000007',
    );
    // MAX_ADDITIONAL_SETTINGS permits at most 10 custom entries.
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [200 + i, 1]));
    throws(() => {
        http2.getPackedSettings({ customSettings: many } as unknown as undefined);
    }, { code: 'ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS' });
    strictEqual(
        http2.getPackedSettings(
            { customSettings: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [200 + i, 1])) } as unknown as undefined,
        ).length,
        60,
    );
    for (const bad of [{ 65536: 1 }, { '-1': 1 }, { foo: 1 }, { 0x99: -1 }, { 0x99: 2 ** 32 }]) {
        throws(() => {
            http2.getPackedSettings({ customSettings: bad } as unknown as undefined);
        }, { code: 'ERR_HTTP2_INVALID_SETTING_VALUE' }, JSON.stringify(bad));
    }
});

// Preserve zero custom ids and values on round-trip, deliberately unlike Node.
Deno.test('http2: customSettings survives a pack/unpack round-trip (diverges from Node)', () => {
    for (const hex of ['009900000000', '000000000000', '009900000007']) {
        const un = http2.getUnpackedSettings(Buffer.from(hex, 'hex'));
        const re = http2.getPackedSettings(un as unknown as undefined);
        strictEqual(re.toString('hex'), hex, `round-trip of ${hex}`);
    }
});
