import { strictEqual, ok, throws } from 'node:assert';

const T = Date.UTC(2021, 2, 4, 15, 7, 9); // Thu 2021-03-04T15:07:09Z
const hm = (tz: string) =>
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false })
        .format(T);

// --- zones that work ------------------------------------------------------

Deno.test('Intl tz: UTC and its aliases all resolve to offset 0', () => {
    for (const tz of ['UTC', 'utc', 'Etc/UTC', 'Etc/UCT', 'UCT', 'Universal', 'Zulu',
        'GMT', 'Etc/GMT', 'GMT0', 'Etc/GMT0', 'Greenwich', 'Etc/Greenwich', 'Etc/GMT+0']) {
        strictEqual(hm(tz), '15:07', 'zone ' + tz);
        strictEqual(new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone, 'UTC');
    }
});

Deno.test('Intl tz: Etc/GMT+N applies the POSIX sign inversion', () => {
    // Etc/GMT+5 is UTC-5, not UTC+5. Verified against node.
    strictEqual(hm('Etc/GMT+5'), '10:07');
    strictEqual(hm('Etc/GMT-5'), '20:07');
    strictEqual(hm('Etc/GMT-14'), '05:07');
    strictEqual(hm('etc/gmt+5'), '10:07', 'lookup is case-insensitive');
    strictEqual(
        new Intl.DateTimeFormat('en-US', { timeZone: 'etc/gmt+5' }).resolvedOptions().timeZone,
        'Etc/GMT+5',
        'canonical spelling is restored',
    );
});

Deno.test('Intl tz: Etc/GMT range is asymmetric, matching tzdata', () => {
    strictEqual(hm('Etc/GMT+12'), '03:07');
    throws(() => hm('Etc/GMT+13'), RangeError, 'positive side stops at 12');
    throws(() => hm('Etc/GMT+14'), RangeError);
    throws(() => hm('Etc/GMT-15'), RangeError, 'negative side stops at 14');
});

Deno.test('Intl tz: offset literals in all three spellings', () => {
    strictEqual(hm('+05:30'), '20:37');
    strictEqual(hm('+0530'), '20:37');
    strictEqual(hm('+05'), '20:07');
    strictEqual(hm('-08'), '07:07');
    strictEqual(hm('-05:00'), '10:07');
    strictEqual(hm('+23:59'), '15:06', 'one minute short of a full day');
});

Deno.test('Intl tz: offset literals are range-checked to 23:59', () => {
    throws(() => hm('+24:00'), RangeError);
    throws(() => hm('+99:00'), RangeError);
    throws(() => hm('+05:60'), RangeError, 'minutes must be < 60');
    throws(() => hm('+5:30'), RangeError, 'hours must be two digits');
    throws(() => hm('05:30'), RangeError, 'a sign is required');
    throws(() => hm('Z'), RangeError, 'node rejects bare Z as a timeZone');
});

Deno.test('Intl tz: system zones use the offset at each instant', () => {
    const formatter = (timeZone: string) => new Intl.DateTimeFormat('en-US', {
        timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const shanghai = formatter('asia/shanghai');
    strictEqual(shanghai.resolvedOptions().timeZone, 'Asia/Shanghai');
    strictEqual(shanghai.format(Date.parse('2026-09-23T16:00Z')), '09/24, 00:00');
    const newYork = formatter('America/New_York');
    for (const [instant, before, after] of [
        ['2026-03-08T07:00Z', '03/08, 01:59', '03/08, 03:00'],
        ['2026-11-01T06:00Z', '11/01, 01:59', '11/01, 01:00'],
        ['2050-03-13T07:00Z', '03/13, 01:59', '03/13, 03:00'],
    ]) {
        const time = Date.parse(instant);
        strictEqual(newYork.format(time - 1), before);
        strictEqual(newYork.format(time), after);
    }
    const saoPaulo = formatter('America/Sao_Paulo');
    const midnight = Date.parse('2018-11-04T03:00Z');
    strictEqual(saoPaulo.format(midnight - 1), '11/03, 23:59');
    strictEqual(saoPaulo.format(midnight), '11/04, 01:00');
});

Deno.test('Intl tz: unrecognized zones raise RangeError at construction', () => {
    for (const tz of ['Mars/Olympus', 'Factory', 'Etc/Unknown', 'garbage', '../localtime', 'posix/America/New_York']) {
        throws(
            () => new Intl.DateTimeFormat('en-US', { timeZone: tz }),
            (err: unknown) => err instanceof RangeError && err.message.includes(tz),
            'zone ' + tz,
        );
    }
});

// --- resolvedOptions round-trip (the property node has and cno lacked) ----

Deno.test('Intl tz: resolvedOptions().timeZone round-trips through the resolver', () => {
    const options: Intl.DateTimeFormatOptions = {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false,
    };
    for (const tz of [undefined, 'UTC', 'Etc/GMT+5', 'Etc/GMT-14', '+05:30', '-08:00', '+00:00']) {
        const f = new Intl.DateTimeFormat('en-US', { ...options, timeZone: tz });
        const reported = f.resolvedOptions().timeZone;
        ok(typeof reported === 'string' && reported.length > 0);
        // Feeding the reported value back must produce an identical formatter.
        const g = new Intl.DateTimeFormat('en-US', { ...options, timeZone: reported });
        strictEqual(g.format(T), f.format(T), 'round-trip for ' + String(tz));
        strictEqual(g.resolvedOptions().timeZone, reported, 'and it is a fixed point');
    }
});

Deno.test('Intl tz: an explicit offset literal is reported back as itself', () => {
    // Not collapsed to 'UTC': node reports +00:00 for an explicit +00:00.
    strictEqual(new Intl.DateTimeFormat('en', { timeZone: '+00:00' }).resolvedOptions().timeZone, '+00:00');
    strictEqual(new Intl.DateTimeFormat('en', { timeZone: '-00:00' }).resolvedOptions().timeZone, '+00:00');
    strictEqual(new Intl.DateTimeFormat('en', { timeZone: '+0530' }).resolvedOptions().timeZone, '+05:30');
});

Deno.test('Intl tz: the host zone is reported honestly, never as a false UTC', () => {
    const reported = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
    const today = new Date();
    const clock = new Intl.DateTimeFormat('en-US', {
        timeZone: reported, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    });
    const local = [today.getHours(), today.getMinutes()].map(value => String(value).padStart(2, '0'));
    strictEqual(clock.format(today), local.join(':'));
});
