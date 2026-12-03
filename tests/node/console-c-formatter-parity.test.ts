import { strictEqual } from 'node:assert';
import util from 'node:util';

// These native inspect/format entry points exercise the C formatter separately
// from node:util below. Patching process.stdout.write cannot capture this path.
// Expectations were measured on Node v24.18.0; retain them for ignored cases.
// Native formatter changes require a rebuild, not setup. Enable ignored cases
// after verifying the rebuilt path.

interface CConsole {
    inspect(value: unknown, options?: unknown): string;
    format(...args: unknown[]): string;
}

/** The C console module. Undefined would mean the native module vanished. */
function cConsole(): CConsole {
    const mod = (import.meta as unknown as { use(name: string): CConsole }).use('console');
    if (!mod || typeof mod.inspect !== 'function' || typeof mod.format !== 'function') {
        throw new Error('native console module missing inspect/format');
    }
    return mod;
}

const nativeCases: [string, (native: CConsole) => void][] = [
    ['C formatter D1: an embedded NUL must not truncate the string (fails until rebuild)', (native) => {
        strictEqual(native.inspect({ s: 'a\0b' }), "{ s: 'a\\x00b' }");
    }],
    ['C formatter D2/D3: control chars use node\'s escapes and uppercase hex (fails until rebuild)', (native) => {
        strictEqual(native.inspect({ s: 'a\x7fb' }), "{ s: 'a\\x7Fb' }");
        strictEqual(native.inspect({ s: 'a\x1bb' }), "{ s: 'a\\x1Bb' }");
        strictEqual(native.inspect({ s: 'a\vb' }), "{ s: 'a\\x0Bb' }");
        strictEqual(native.inspect({ s: 'a\bb' }), "{ s: 'a\\bb' }");
        strictEqual(native.inspect({ s: 'a\fb' }), "{ s: 'a\\fb' }");
    }],
    ['C formatter D6: a backtick is not chosen when the string contains ${ (fails until rebuild)', (native) => {
        strictEqual(native.inspect({ s: "it's \"hi\" ${x}" }), "{ s: 'it\\'s \"hi\" ${x}' }");
    }],
    ['C formatter D10: spec-s inspects objects instead of String()-ing them (fails until rebuild)', (native) => {
        strictEqual(native.format('%s', { a: 1 }), '{ a: 1 }');
        strictEqual(native.format('%s', [1, 2]), '[ 1, 2 ]');
        strictEqual(native.format('%s', { a: { b: { c: 1 } } }), '{ a: [Object] }');
        strictEqual(native.format('%s', Object.create(null)), '[Object: null prototype] {}');
        strictEqual(native.format('%s', { toString() { return 'TS'; } }), 'TS');
    }],
    ['C formatter D11/D12: spec-d, spec-i and spec-f are three behaviours (fails until rebuild)', (native) => {
        strictEqual(native.format('%d', 3.9), '3.9');
        strictEqual(native.format('%i', 3.9), '3');
        strictEqual(native.format('%i', '42px'), '42');
        strictEqual(native.format('%f', '3.5abc'), '3.5');
        strictEqual(native.format('%d', 'abc'), 'NaN');
    }],
    ['C formatter D13/D14: BigInt keeps its n suffix and -0 stays signed (fails until rebuild)', (native) => {
        strictEqual(native.format('%s', 10n), '10n');
        strictEqual(native.format('%d', 10n), '10n');
        strictEqual(native.format('%s', -0), '-0');
    }],
    ['C formatter D15: spec-o applies showHidden (fails until rebuild)', (native) => {
        strictEqual(native.format('%o', [1, 2]), '[ 1, 2, [length]: 2 ]');
    }],
];

for (const [name, check] of nativeCases) {
    Deno.test({ name, ignore: true, fn: () => check(cConsole()) });
}

// Keep the TS formatter covered independently of the native formatter above.

Deno.test('util.inspect escaping matches node (guards the correct TS formatter)', () => {
    strictEqual(util.inspect({ s: 'a\0b' }), "{ s: 'a\\x00b' }");
    strictEqual(util.inspect({ s: 'a\x7fb' }), "{ s: 'a\\x7Fb' }");
    strictEqual(util.inspect({ s: 'a\bb' }), "{ s: 'a\\bb' }");
    strictEqual(util.inspect({ s: 'a\fb' }), "{ s: 'a\\fb' }");
    strictEqual(util.inspect({ s: "it's \"hi\" ${x}" }), "{ s: 'it\\'s \"hi\" ${x}' }");
});

Deno.test('util.inspect quote selection matches node (guards the correct TS formatter)', () => {
    strictEqual(util.inspect({ s: 'abc' }), "{ s: 'abc' }");
    strictEqual(util.inspect({ s: "it's" }), '{ s: "it\'s" }');
    strictEqual(util.inspect({ s: 'say "hi"' }), "{ s: 'say \"hi\"' }");
    strictEqual(util.inspect({ s: 'it\'s "hi"' }), '{ s: `it\'s "hi"` }');
});

Deno.test('util.format specifiers match node (guards the correct TS formatter)', () => {
    strictEqual(util.format('%s', { a: 1 }), '{ a: 1 }');
    strictEqual(util.format('%s', [1, 2]), '[ 1, 2 ]');
    strictEqual(util.format('%s', 10n), '10n');
    strictEqual(util.format('%s', -0), '-0');
    strictEqual(util.format('%d', 3.9), '3.9');
    strictEqual(util.format('%i', '42px'), '42');
    strictEqual(util.format('%f', '3.5abc'), '3.5');
    strictEqual(util.format('%o', [1, 2]), '[ 1, 2, [length]: 2 ]');
});
