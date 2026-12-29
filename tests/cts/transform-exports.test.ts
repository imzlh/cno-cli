import { strictEqual, ok } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler } from '../../cts/src/oxc.ts';
import { normalizeBinField, getBinMap } from '../../cts/src/resolve/pkg.ts';

const engine = import.meta.use('engine');

Deno.test('cts: TransformError carries fileName/line/column on syntax error', () => {
    const t = new Transformer();
    const bad = 'const x: number = ;';
    let caught: Error | null = null;
    try {
        t.transform(bad, 'bad.ts');
    } catch (e) {
        caught = e as Error;
    }
    ok(caught, 'transform of illegal syntax must throw');
    const anyErr = caught as unknown as { fileName?: string; line?: number; column?: number };
    ok('fileName' in anyErr, 'error must carry fileName');
    strictEqual(anyErr.fileName, 'bad.ts');
    ok(typeof anyErr.line === 'number' && anyErr.line >= 1, 'error must carry a positive line');
    ok(typeof anyErr.column === 'number' && anyErr.column >= 0, 'error must carry a column');
});

const shebangLineBreaks = ['\n', '\r\n', '\r', '\u2028', '\u2029'];

Deno.test('cts: transformer strips shebang before transform', () => {
    const t = new Transformer();
    for (const lineBreak of shebangLineBreaks) {
        const out = t.transform(`#!/usr/bin/env node${lineBreak}const a: number = 1;`, 'she.ts');
        strictEqual(out, `${lineBreak}const a = 1;`);
        strictEqual(t.transform(`#!/usr/bin/env node${lineBreak}`, 'she.ts'), lineBreak);
    }
    strictEqual(t.transform('#!/usr/bin/env node', 'she.ts'), '');
});

Deno.test('cts: passthrough byte sources strip shebangs', () => {
    const t = new Transformer({ sourceMaps: false });
    for (const lineBreak of ['', ...shebangLineBreaks]) {
        for (const body of lineBreak === '' ? [''] : ['', 'export const value = 1;\n']) {
            const source = engine.encodeString(`#!/usr/bin/env node${lineBreak}${body}`);
            const expected = `${lineBreak}${body}`;
            for (const filename of ['plain.js', 'entry']) {
                strictEqual(t.transformBytes(source, filename), expected);
                strictEqual(t.transformCaptureBytes(source, filename)?.code, expected);
            }
        }
    }
});

Deno.test('cts: transformer loads OXC lazily only for transformable source', () => {
    const t = new Transformer();
    let loads = 0;
    t.setOxcLoader(() => {
        loads++;
        return null;
    });
    strictEqual(t.transform('export const value = 1;', 'plain.js'), 'export const value = 1;');
    strictEqual(loads, 0);
    t.transform('export const value: number = 1;', 'typed.ts');
    t.transform('export const other: number = 2;', 'other.ts');
    strictEqual(loads, 1);
});

Deno.test('cts: OXC uses explicit language for extensionless source entries', () => {
    let kind: string | undefined;
    const oxc = new OxcTranspiler({
        version: 'test',
        transpile(_source, opts) {
            kind = opts?.kind;
            return { code: 'export const ok = true;' };
        },
        scanImports() { return []; },
    });
    const t = new Transformer();
    t.setOxc(oxc);
    strictEqual(t.transform('import { type FileSystem } from "pkg";', '/tmp/git', 'ts'), 'export const ok = true;');
    strictEqual(kind, 'ts');
});

Deno.test('cts: CTS source preserves import-equals require side effects', () => {
    const t = new Transformer();
    const out = t.transform('import test = require("./side-effect.js");', '<eval>.cts', 'cts');
    ok(out.includes('const test = require("./side-effect.js")'), out);
});

Deno.test('cts: decorator transforms pass their source language directly to OXC', () => {
    const source = 'import unused = require("./side-effect.js"); @dec class Subject {}';
    for (const filename of ['decorated.cts', 'decorated.ts', 'decorated.tsx']) {
        let received: string | undefined;
        let kind: string | undefined;
        const transformer = new Transformer({ sourceMaps: false });
        transformer.setOxc(new OxcTranspiler({
            version: 'test',
            maxSourceKind: 4,
            transpile(code, options) {
                received = code;
                kind = options?.kind;
                return { code, deps: [] };
            },
            scanImports() { return []; },
        }));
        const output = transformer.transform(source, filename);
        strictEqual(output, received);
        ok(output.includes('@dec class Subject {}'), output);
        ok(output.includes('import unused = require("./side-effect.js")'), output);
        strictEqual(kind, filename.endsWith('.cts') ? 'cts' : filename.endsWith('.tsx') ? 'tsx' : 'ts');
    }
});

Deno.test('cts: normalizeBinField accepts string bin', () => {
    const m = normalizeBinField('mypkg', './bin/cli.js');
    strictEqual(m['mypkg'], './bin/cli.js');
});

Deno.test('cts: normalizeBinField string bin uses unscoped command name', () => {
    const m = normalizeBinField('@babel/parser', './bin/babel-parser.js');
    strictEqual(m['parser'], './bin/babel-parser.js');
    strictEqual(m['@babel/parser'], undefined);
});

Deno.test('cts: getBinMap reads bin field from package.json', () => {
    const pkg = { name: 'p', bin: { cli: './c.js', srv: './s.js' } } as Parameters<typeof getBinMap>[0];
    const m = getBinMap(pkg);
    strictEqual(m['cli'], './c.js');
    strictEqual(m['srv'], './s.js');
});
