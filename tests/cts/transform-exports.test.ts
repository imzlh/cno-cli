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

Deno.test('cts: transformer strips shebang before transform', () => {
    const t = new Transformer();
    const code = '#!/usr/bin/env node\nconst a: number = 1;';
    const out = t.transform(code, 'she.ts');
    ok(!out.startsWith('#!'), 'shebang must be stripped');
    ok(out.includes('const a = 1') || out.includes('const a: number = 1') || out.includes('number = 1'),
        'transformed body must remain');
});

Deno.test('cts: passthrough byte sources strip shebangs', () => {
    const t = new Transformer({ sourceMaps: false });
    const source = '#!/usr/bin/env node\nexport const value = 1;\n';
    const output = t.transformBytes(engine.encodeString(source), 'plain.js');
    const code = typeof output === 'string' ? output : engine.decodeString(output);
    ok(!code.startsWith('#!'), 'passthrough bytes must not expose a shebang to QuickJS');
    ok(code.includes('export const value = 1;'), code);

    const extensionless = t.transformBytes(engine.encodeString(source), 'entry');
    const extensionlessCode = typeof extensionless === 'string'
        ? extensionless
        : engine.decodeString(extensionless);
    ok(!extensionlessCode.startsWith('#!'), extensionlessCode);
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

Deno.test('cts: CJS transform preserves import-equals require side effects', () => {
    const t = new Transformer();
    const out = t.transformForCjs('import test = require("./side-effect.js");', '<eval>.cts', 'cts');
    ok(out.includes('const test = require("./side-effect.js")'), out);
});

Deno.test('cts: CJS decorator prepass preserves decorators and import-equals side effects', () => {
    const source = 'import unused = require("./side-effect.js"); @dec class Subject {}';
    for (const filename of ['decorated.cts', 'decorated.ts', 'decorated.tsx']) {
        let received: string | undefined;
        let kind: string | undefined;
        const transformer = new Transformer({ sourceMaps: false });
        transformer.setOxc(new OxcTranspiler({
            version: 'test',
            transpile(code, options) {
                received = code;
                kind = options?.kind;
                return { code, deps: [] };
            },
            scanImports() { return []; },
        }));
        const output = transformer.transformForCjs(source, filename);
        strictEqual(output, received);
        ok(output.includes('@dec class Subject {}'), output);
        ok(output.includes('const unused = require("./side-effect.js")'), output);
        strictEqual(kind, 'js');
    }
});

// --- 21. resolveExports: "exports" "." maps to declared file ---------------

// cts is POSIX-internally: resolver entry points strip a file-URL's leading
// slash-drive ("/D:/x" -> "D:/x") before createCtx/readPkg ever see a dir.
// `new URL(...).pathname` yields that unnormalized "/D:/..." form, which is not
// a filesystem path on Windows (node: existsSync('/D:/...') === false), so it
// must be converted here rather than handed to the resolver raw.
const fixtureDir = join(import.meta.dirname!, 'fixtures', 'cts-pkg-exports').replaceAll('\\', '/');

Deno.test('cts: resolveExports maps "." to package exports', () => {
    const dir = fixtureDir;
    clearPkgCache();
    const ctx = createCtx(dir);
    ok(ctx, 'createCtx must return a context for a dir with package.json');
    const r = resolveExports(ctx!, '.');
    ok(r, 'resolveExports(".") must resolve');
    ok(r!.path.endsWith('entry.js'), `expected entry.js, got ${r!.path}`);
    strictEqual(r!.format, 'esm');
});

// --- 22. resolveExports: subpath "./utils" resolves under exports -----------

Deno.test('cts: resolveExports maps "./utils" to subpath target', () => {
    const dir = fixtureDir;
    clearPkgCache();
    const ctx = createCtx(dir);
    ok(ctx, 'createCtx must return a context for a dir with package.json');
    const r = resolveExports(ctx!, './utils');
    ok(r, 'resolveExports("./utils") must resolve');
    ok(r!.path.endsWith('utils.js'), `expected utils.js, got ${r!.path}`);
});

// --- 23. resolveExports: unknown subpath returns null ---------------------

Deno.test('cts: resolveExports returns null for an unmapped subpath', () => {
    const dir = fixtureDir;
    clearPkgCache();
    const ctx = createCtx(dir);
    // Guard before the assertion below: a null ctx would make `resolveExports`
    // throw, and asserting `=== null` on a non-existent package would pass for
    // the wrong reason.
    ok(ctx, 'createCtx must return a context for a dir with package.json');
    const r = resolveExports(ctx!, './nope');
    strictEqual(r, null, 'unmapped subpath must resolve to null');
});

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
