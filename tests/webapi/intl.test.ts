import { deepStrictEqual, strictEqual, ok } from 'node:assert';

// ============================================================================
// Intl — DateTimeFormat / NumberFormat / Collator / PluralRules / DisplayNames
// ============================================================================

// --- DateTimeFormat -------------------------------------------------------

Deno.test('Intl.DateTimeFormat: default host zone formats local dates and parts', () => {
    const f = new Intl.DateTimeFormat('en-US');
    const date = new Date(2020, 0, 2);
    strictEqual(f.format(date), '1/2/2020');
    deepStrictEqual(f.formatToParts(date), [
        { type: 'month', value: '1' },
        { type: 'literal', value: '/' },
        { type: 'day', value: '2' },
        { type: 'literal', value: '/' },
        { type: 'year', value: '2020' },
    ]);
    strictEqual(f.formatRange(new Date(2020, 0, 1), date), '1/1/2020\u2009\u2013\u20091/2/2020');
    strictEqual(new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long' }).format(date),
        'January 2020');
});

Deno.test('Intl.DateTimeFormat: resolvedOptions returns config', () => {
    strictEqual(new Intl.DateTimeFormat('en-US', { dateStyle: 'full' }).resolvedOptions().locale, 'en-US');
});

// --- NumberFormat ---------------------------------------------------------

Deno.test('Intl.NumberFormat: formatRange', () => {
    const f = new Intl.NumberFormat('en-US');
    const s = f.formatRange(1, 5);
    ok(typeof s === 'string' && s.length > 0);
});

Deno.test('Intl.NumberFormat: resolvedOptions', () => {
    const o = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'EUR' }).resolvedOptions();
    strictEqual(o.style, 'currency');
    strictEqual(o.currency, 'EUR');
});

// --- Collator -------------------------------------------------------------

Deno.test('Intl.Collator: compare orders strings', () => {
    const c = new Intl.Collator('en-US');
    ok(c.compare('a', 'b') < 0);
    ok(c.compare('b', 'a') > 0);
    ok(c.compare('a', 'a') === 0);
    strictEqual(new Intl.Collator('en-US', { sensitivity: 'base' }).compare('a', 'A'), 0);
});

Deno.test('Intl.Collator: resolvedOptions', () => {
    strictEqual(new Intl.Collator('en-US', { numeric: true }).resolvedOptions().numeric, true);
});

Deno.test('Intl.Collator: supportedLocalesOf', () => {
    const locales = Intl.Collator.supportedLocalesOf(['en-US', 'de-DE']);
    ok(Array.isArray(locales));
});

// --- PluralRules ----------------------------------------------------------

Deno.test('Intl.PluralRules: selects plural category', () => {
    const r = new Intl.PluralRules('en-US');
    strictEqual(r.select(1), 'one');
    strictEqual(r.select(5), 'other');
});

Deno.test('Intl.PLuralRules: selectRange', () => {
    const r = new Intl.PluralRules('en-US');
    const cat = r.selectRange(1, 5);
    ok(typeof cat === 'string');
});

Deno.test('Intl.PluralRules: resolvedOptions', () => {
    const r = new Intl.PluralRules('en-US');
    const o = r.resolvedOptions();
    ok(o.type === 'cardinal' || o.type === 'ordinal');
});

// --- DisplayNames ----------------------------------------------------------

Deno.test('Intl.DisplayNames: language, region and currency display', () => {
    const cases: [Intl.DisplayNamesOptions['type'], string][] = [
        ['language', 'fr'], ['region', 'US'], ['currency', 'USD'],
    ];
    for (const [type, code] of cases) {
        const d = new Intl.DisplayNames('en-US', { type });
        const s = d.of(code);
        ok(typeof s === 'string' && s.length > 0);
    }
});

Deno.test('Intl.DisplayNames: resolvedOptions', () => {
    strictEqual(new Intl.DisplayNames('en-US', { type: 'region' }).resolvedOptions().type, 'region');
});

// --- RelativeTimeFormat ---------------------------------------------------

Deno.test('Intl.RelativeTimeFormat: formats relative time', () => {
    const f = new Intl.RelativeTimeFormat('en-US');
    const s = f.format(-1, 'day');
    ok(typeof s === 'string' && s.length > 0);
});

Deno.test('Intl.RelativeTimeFormat: formatToParts', () => {
    const f = new Intl.RelativeTimeFormat('en-US');
    const parts = f.formatToParts(3, 'month');
    ok(Array.isArray(parts));
});

// --- ListFormat -----------------------------------------------------------

Deno.test('Intl upstream: ListFormat honors type style iterables and formatToParts', () => {
    strictEqual(new Intl.ListFormat('en-US').format(['a', 'b', 'c']), 'a, b, and c');
    const conjunction = new Intl.ListFormat('en', {
        style: 'long',
        type: 'conjunction',
    });
    strictEqual(conjunction.format(['red', 'green', 'blue']), 'red, green, and blue');
    strictEqual(conjunction.format(new Set(['red', 'green', 'blue'])), 'red, green, and blue');
    deepStrictEqual(conjunction.resolvedOptions(), {
        locale: 'en',
        type: 'conjunction',
        style: 'long',
    });

    const disjunction = new Intl.ListFormat('en', {
        style: 'short',
        type: 'disjunction',
    });
    for (const list of [['Rust', 'golang'], new Set(['Rust', 'golang'])]) {
        deepStrictEqual(disjunction.formatToParts(list), [
            { type: 'element', value: 'Rust' },
            { type: 'literal', value: ' or ' },
            { type: 'element', value: 'golang' },
        ]);
    }
});

// --- getCanonicalLocales ---------------------------------------------------

Deno.test('Intl.getCanonicalLocales normalizes', () => {
    deepStrictEqual(Intl.getCanonicalLocales('EN-us'), ['en-US']);
});

Deno.test('Intl upstream: v8BreakIterator is not exposed', () => {
    strictEqual((Intl as typeof Intl & { v8BreakIterator?: unknown }).v8BreakIterator, undefined);
});
