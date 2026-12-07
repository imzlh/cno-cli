import { strictEqual, ok, throws } from 'node:assert';
import * as http2 from 'node:http2';
import { h2Available } from '@cnojs/http/h2-native';

Deno.test('http2 upstream: sensitiveHeaders is an unregistered symbol', () => {
    strictEqual(typeof http2.sensitiveHeaders, 'symbol');
    strictEqual(http2.sensitiveHeaders.description, 'sensitiveHeaders');
    strictEqual(Symbol.keyFor(http2.sensitiveHeaders), undefined);
});

// Server factories require the native H2 extension and otherwise fail closed.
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
