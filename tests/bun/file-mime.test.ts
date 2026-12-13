import { strictEqual } from 'node:assert';
import { file } from 'bun';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withDescriptor } from '../_helpers/bun-file';
import { withTempDir } from '../_helpers/temp.ts';

function assertMimeInheritance(source: ReturnType<typeof file>, expected: string, label: string): void {
    strictEqual(source.slice().type, expected, `${label}: default slice`);
    strictEqual(source.slice(0, 4, '').type, expected, `${label}: empty type`);
    strictEqual(source.slice(0, 4, '\u0000').type, expected, `${label}: invalid type`);
    strictEqual(source.slice(0, 4).slice(1, 2).type, expected, `${label}: nested slice`);
}

Deno.test('bun: equal file MIME strings retain distinct source provenance when sliced', () => {
    for (const type of [
        'application/pdf',
        'application/wasm',
        'image/vnd.microsoft.icon',
        'application/json;charset=utf-8',
    ]) {
        const exact = file('mime-provenance.json', { type });
        const owned = file('mime-provenance.json', { type: type.toUpperCase() });
        strictEqual(exact.type, type, `${type}: exact type`);
        strictEqual(owned.type, exact.type, `${type}: owned spelling normalizes equally`);
        assertMimeInheritance(exact, type, `${type}: exact`);
        assertMimeInheritance(owned, '', `${type}: owned`);
        strictEqual(owned.type, type, `${type}: slicing preserves the source type`);
    }

    const inferred = file('mime-provenance.js');
    let reads = 0;
    const explicit = file('mime-provenance.js', {
        get type() { return ++reads === 1 ? 'text/javascript;charset=utf-8' : 'text/plain'; },
    });
    strictEqual(reads, 1);
    strictEqual(inferred.type, explicit.type);
    assertMimeInheritance(inferred, 'text/javascript;charset=utf-8', 'inferred JavaScript');
    assertMimeInheritance(explicit, '', 'explicit non-interned JavaScript');
});

Deno.test('bun: exact file MIME aliases canonicalize before slice inheritance', () => {
    const aliases: ReadonlyArray<readonly [string, string]> = [
        ['application/javascript', 'text/javascript;charset=utf-8'],
        ['text/javascript', 'text/javascript;charset=utf-8'],
        ['text/jsx', 'text/javascript;charset=utf-8'],
        ['application/webassembly', 'application/wasm'],
        ['application/x-www-form-urlencoded', 'application/x-www-form-urlencoded;charset=UTF-8'],
        ['application/json', 'application/json;charset=utf-8'],
        ['text/css', 'text/css;charset=utf-8'],
        ['text/html', 'text/html;charset=utf-8'],
        ['text/plain', 'text/plain;charset=utf-8'],
    ];
    for (const [input, expected] of aliases) {
        const exact = file('mime-alias.unknown', { type: input });
        const owned = file('mime-alias.unknown', { type: input.toUpperCase() });
        strictEqual(exact.type, expected, `${input}: exact alias`);
        strictEqual(owned.type, input, `${input}: differently cased input is not an alias`);
        assertMimeInheritance(exact, expected, `${input}: exact`);
        assertMimeInheritance(owned, '', `${input}: owned`);
    }
});

Deno.test('bun: file MIME interning includes uncommon registered names and exact parameters', () => {
    for (const type of [
        'text/n3',
        'audio/cn',
        'chemical/x-cdx',
        'model/3mf',
        'message/sip',
        'x-shader/x-fragment',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.revisionheaders+xml',
        'application/json;charset=utf-8',
        'application/json; charset=utf-8',
        'application/x-www-form-urlencoded;charset=UTF-8',
        "text/javascript;charset=utf-8'",
    ]) {
        const source = file('mime-interned.unknown', { type });
        strictEqual(source.type, type, type);
        assertMimeInheritance(source, type, type);
        const owned = file('mime-interned.unknown', { type: `${type};cno=1` });
        strictEqual(owned.type, `${type.toLowerCase()};cno=1`, `${type}: added parameter`);
        assertMimeInheritance(owned, '', `${type}: added parameter`);
    }

    for (const [input, expected] of [
        ['application/json; charset=UTF-8', 'application/json; charset=utf-8'],
        ['application/x-www-form-urlencoded;charset=utf-8', 'application/x-www-form-urlencoded;charset=utf-8'],
        ['text/javascript;charset=utf-8', 'text/javascript;charset=utf-8'],
        [' text/plain', ' text/plain'],
        ['text/plain ', 'text/plain '],
        ['TEXT/CUSTOM', 'text/custom'],
    ]) {
        const source = file('mime-owned.json', { type: input });
        strictEqual(source.type, expected, input);
        assertMimeInheritance(source, '', input);
    }
});

Deno.test('bun: absent, empty, and invalid file MIME options keep path or descriptor defaults', async () => {
    await withTempDir('bun-file-mime-defaults', async root => {
        const path = join(root, 'source.json');
        writeFileSync(path, 'abcdef');
        await withDescriptor(path, 'r', fd => {
            const targets: ReadonlyArray<readonly [string | number, string]> = [
                [path, 'application/json;charset=utf-8'],
                [join(root, 'missing.txt'), 'text/plain;charset=utf-8'],
                [join(root, 'missing.unknown'), 'application/octet-stream'],
                [fd, 'application/octet-stream'],
            ];
            for (const [target, expected] of targets) {
                strictEqual(file(target).type, expected, `${target}: absent options`);
                for (const type of [undefined, '', '\u0000', 'text/plain\n', 'text/İ', 'é']) {
                    const label = `${target}: ${JSON.stringify(type)}`;
                    const source = file(target, { type });
                    strictEqual(source.type, expected, label);
                    assertMimeInheritance(source, expected, label);
                }
            }
        });
    });
});

Deno.test('bun: slice MIME candidates carry their own provenance through nested slices', () => {
    for (const source of [
        file('mime-slice.json'),
        file('mime-slice.json', { type: 'APPLICATION/PDF' }),
    ]) {
        for (const [input, expected, inherited] of [
            ['application/pdf', 'application/pdf', 'application/pdf'],
            ['APPLICATION/PDF', 'application/pdf', ''],
            ['text/jsx', 'text/javascript;charset=utf-8', 'text/javascript;charset=utf-8'],
            ['text/javascript;charset=utf-8', 'text/javascript;charset=utf-8', ''],
            ['TEXT/CUSTOM', 'text/custom', ''],
        ]) {
            const candidate = source.slice(0, 4, input);
            strictEqual(candidate.type, expected, input);
            assertMimeInheritance(candidate, inherited, input);
            const restored = candidate.slice(0, 3, 'image/png');
            strictEqual(restored.type, 'image/png', `${input}: explicit replacement`);
            assertMimeInheritance(restored, 'image/png', `${input}: replacement provenance`);
        }
    }
});

Deno.test('bun: explicitly empty file slices discard MIME candidates only on subsequent slicing', async () => {
    await withTempDir('bun-file-mime-empty-slice', root => {
        const path = join(root, 'source.json');
        writeFileSync(path, 'abcdef');
        const source = file(path, { type: 'application/pdf' });
        const empty = source.slice(0, 0);
        strictEqual(empty.type, 'application/pdf', 'first empty slice inherits its static type');
        strictEqual(empty.slice().type, '', 'a known-empty slice has no inherited type');
        strictEqual(empty.slice(0, 1, 'image/png').type, '', 'a known-empty slice ignores a new candidate');
        strictEqual(source.slice(0, 0, 'image/png').type, 'image/png', 'first empty slice accepts its candidate');
        for (const [label, window] of [
            ['reversed positive bounds', source.slice(5, 2)],
            ['exhausted positive window', source.slice(0, 5).slice(7)],
            ['exhausted negative window', source.slice(-4, -2).slice(3)],
        ] as const) {
            strictEqual(window.type, 'application/pdf', `${label}: initial inheritance`);
            strictEqual(window.slice().type, '', `${label}: subsequent inheritance`);
            strictEqual(window.slice(0, 1, 'image/png').type, '', `${label}: subsequent candidate`);
        }
        const nonempty = source.slice(-2).slice(-4, -1);
        strictEqual(nonempty.slice().type, 'application/pdf', 'a nonempty negative window keeps inheritance');
        strictEqual(nonempty.slice(0, 1, 'image/png').type, 'image/png', 'a nonempty negative window accepts a candidate');
        strictEqual(source.type, 'application/pdf', 'slicing keeps the original type');
    });
});
