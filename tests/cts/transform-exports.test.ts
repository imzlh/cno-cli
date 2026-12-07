import { strictEqual, ok } from 'node:assert';
import { join } from 'node:path';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler } from '../../cts/src/oxc.ts';
import { resolveExports, createCtx, clearPkgCache } from '../../cts/src/resolve/pkg.ts';
import { normalizeBinField, getBinMap } from '../../cts/src/resolve/pkg.ts';

const engine = import.meta.use('engine');

// --- 1. Transformer: illegal TS syntax throws a structured error -----------
//
// TransformError must carry fileName/line/column so REPL/CLI can render a
// code frame without parsing human text. Asserting the structured fields,
// not just that *some* error was thrown.

Deno.test('cts: TransformError carries fileName/line/column on syntax error', () => {
    const t = new Transformer();
    const bad = 'const x: number = ;'; // TS parse error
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

// --- 2. Transformer: strips a shebang line before parsing ------------------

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

// --- 3. OXC uses the runtime language for extensionless source entries -----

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

// cts is POSIX-internally: resolver entry points strip a file-URL's leading
// slash-drive ("/D:/x" -> "D:/x") before createCtx/readPkg ever see a dir.
// `new URL(...).pathname` yields that unnormalized "/D:/..." form, which is not
// a filesystem path on Windows (node: existsSync('/D:/...') === false), so it
// must be converted here rather than handed to the resolver raw.
const fixtureDir = join(import.meta.dirname!, 'fixtures', 'cts-pkg-exports').replaceAll('\\', '/');

for (const [name, subpath, target] of [
    ['cts: resolveExports maps "." to package exports', '.', 'entry.js'],
    ['cts: resolveExports maps "./utils" to subpath target', './utils', 'utils.js'],
    ['cts: resolveExports returns null for an unmapped subpath', './nope', null],
] as const) {
    Deno.test(name, () => {
        clearPkgCache();
        const ctx = createCtx(fixtureDir);
        ok(ctx, 'createCtx must return a context for a dir with package.json');
        const result = resolveExports(ctx, subpath);
        if (target === null) strictEqual(result, null, 'unmapped subpath must resolve to null');
        else {
            ok(result, `resolveExports("${subpath}") must resolve`);
            ok(result.path.endsWith(target), `expected ${target}, got ${result.path}`);
        }
    });
}

// --- 24. normalizeBinField: string and object forms ------------------------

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
