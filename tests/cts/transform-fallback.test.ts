import { deepStrictEqual, strictEqual, throws, ok } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
import { ImportScanner } from '../../cts/src/import-scanner.ts';
import { OxcSourceFeature, OxcTranspiler, type OxcModule } from '../../cts/src/oxc.ts';
import { ModuleOperation } from '../../cts/src/types.ts';

const engine = import.meta.use('engine');

Deno.test('cts: fallback still rejects bun:bundle imports', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);

    for (const source of [
        "import { feature } from 'bun:bundle';",
        "import type { feature } from 'bun:bundle';",
        "import type Feature from 'bun:bundle';",
        "import type * as Bundle from 'bun:bundle';",
        "import { type feature } from 'bun:bundle';",
        "import type { feature } from 'bun:\\x62undle';",
        "import type Feature = require('bun:bundle');",
        "type Feature = import('bun:bundle').feature;",
        "export type { Feature } from 'bun:bundle';",
        "export { type Feature } from 'bun:bundle';",
        "export type * from 'bun:\\x62undle';",
    ]) {
        for (const extension of ['ts', 'tsx', 'cts']) {
            const filename = `bundle.${extension}`;
            const diagnostic = /bun:bundle requires native OXC transformation/;
            throws(() => transformer.transform(source, filename), diagnostic, `${filename}: ${source}`);
            throws(() => transformer.transformCapture(source, filename), diagnostic, `${filename}: ${source}`);
            throws(() => transformer.transformBytes(engine.encodeString(source), filename),
                diagnostic, `${filename}: ${source}`);
        }
    }
});

Deno.test('cts: configured JSX selects Sucrase only when OXC cannot express it', () => {
    const source = 'export const node = <div id="foo" />;';
    let nativeCalls = 0;
    const native: OxcModule = {
        version: 'jsx-runtime-config-test',
        transpile(code) { nativeCalls++; return { code: `native:${code}`, deps: [] }; },
        transpileBytes(bytes) { nativeCalls++; return { code: engine.decodeString(bytes) }; },
        scanImports() { return []; },
    };

    const development = new Transformer({ jsx: 'react-jsxdev', jsxImportSource: 'preact' });
    development.setOxc(new OxcTranspiler(native));
    const devOutput = development.transform(source, 'automatic-dev.tsx');
    ok(devOutput.includes('from "preact/jsx-dev-runtime"'), devOutput);
    ok(devOutput.includes('jsxDEV('), devOutput);
    strictEqual(nativeCalls, 0, 'OXC cannot select the configured development runtime');

    const production = new Transformer({ jsx: 'react-jsx', jsxImportSource: 'preact' });
    production.setOxc(new OxcTranspiler(native));
    const prodCapture = production.transformCaptureBytes(engine.encodeString(source), 'automatic-prod.tsx');
    ok(prodCapture);
    ok(prodCapture.code.includes('from "preact/jsx-runtime"'), String(prodCapture.code));
    ok(String(prodCapture.code).includes('jsx('), String(prodCapture.code));
    strictEqual(nativeCalls, 0, 'OXC cannot select a custom JSX import source');

    const sourceOnly = new Transformer({ jsxImportSource: 'preact' });
    sourceOnly.setOxc(new OxcTranspiler(native));
    const sourceOnlyOutput = sourceOnly.transform(source, 'automatic-source-only.tsx');
    ok(sourceOnlyOutput.includes('from "preact/jsx-runtime"'), sourceOnlyOutput);
    strictEqual(nativeCalls, 0, 'a custom JSX import source also selects Sucrase');

    const classic = new Transformer({
        jsx: 'react', jsxPragma: 'ui.h', jsxFragmentPragma: 'ui.Fragment', jsxImportSource: 'unused',
    });
    classic.setOxc(new OxcTranspiler(native));
    const fragment = 'export const tree = <><div /></>;';
    for (const output of [
        classic.transformCapture(fragment, 'fragment.jsx').code,
        classic.transformBytes(engine.encodeString(fragment), 'fragment.tsx'),
    ]) {
        ok(String(output).includes('ui.h(ui.Fragment'), String(output));
        ok(!String(output).includes('unused/jsx-'), String(output));
    }
    strictEqual(nativeCalls, 0, 'explicit classic JSX honors the configured factory and fragment');

    const nativeDefault = new Transformer({ jsx: 'react-jsx' });
    nativeDefault.setOxc(new OxcTranspiler(native));
    strictEqual(nativeDefault.transform(source, 'automatic-default.tsx'), `native:${source}`);
    strictEqual(nativeCalls, 1, 'the default production runtime retains the OXC fast path');
});

Deno.test('cts: fallback does not classify an escaped ordinary string as bun:bundle', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);

    const output = transformer.transform(
        'const value = "line\\\ncontinuation"; export { value };',
        'escaped-string.js',
    );
    ok(output.includes('line') && output.includes('continuation'), output);
});

Deno.test('cts: fallback detects escaped bun:bundle uses in JavaScript strings and bytes', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);

    const diagnostic = /bun:bundle requires native OXC transformation/;
    for (const source of [
        "import { feature } from 'bun:\\x62undle'; feature('FLAG');",
        "const unrelated = 'begin\\t'; import '\\u0062un:bundle';",
        "/* @__PURE__ */ import 'bun:bundl\\u{65}';",
        "import 'bun:\\\nbundle';",
        "import(('bun:\\x62undle'));",
        "(require)((`bun:\\x62undle`));",
    ]) {
        throws(() => transformer.transform(source, 'escaped.js'), diagnostic, source);
        throws(() => transformer.transformBytes(engine.encodeString(source), 'escaped.js'), diagnostic, source);
    }
});

Deno.test('cts: JS passthrough reuses parsed requests without lowering annotations or strings', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);
    const source = `/* @__PURE__ */
const feature = '@ bun:bundle';
import './static.js' with { type: 'json' };
import type, { value } from './type-binding.js';
const loaded = require('./required.js');
function local(require) { return require('./shadowed.js'); }
const pending = import('./dynamic.js');`;
    const bytes = engine.encodeString(source);
    const result = transformer.transformCaptureBytes(bytes, 'annotations.js');
    ok(result);
    strictEqual(result.code, bytes);
    deepStrictEqual(result.requests?.map(request => [
        request.specifier,
        request.operation,
        Object.entries(request.attributes ?? {}),
        source.slice(request.specifierStart, request.specifierEnd),
    ]), [
        ['./static.js', ModuleOperation.StaticImport, [['type', 'json']], "'./static.js'"],
        ['./type-binding.js', ModuleOperation.StaticImport, [], "'./type-binding.js'"],
        ['./required.js', ModuleOperation.Require, [], "'./required.js'"],
        ['./dynamic.js', ModuleOperation.DynamicImport, [], "'./dynamic.js'"],
    ]);

    const shebang = transformer.transformCaptureBytes(
        engine.encodeString(`#!/usr/bin/env cno\n${source}`), 'annotations.js',
    );
    ok(shebang);
    strictEqual(shebang.code, `\n${source}`);
    strictEqual(shebang.requests, undefined);
    const scanned = new ImportScanner(null).scanRequests(String(shebang.code), 'annotations.js', 'js', true);
    deepStrictEqual(scanned.map(request => (
        String(shebang.code).slice(request.specifierStart, request.specifierEnd)
    )), ["'./static.js'", "'./type-binding.js'", "'./required.js'", "'./dynamic.js'"]);
});

Deno.test('cts: native analysis preserves JS passthrough and falls back without analysis support', () => {
    const plain = 'export const value = 42;';
    const plainBytes = engine.encodeString(plain);
    const lazy = new Transformer({ sourceMaps: false });
    lazy.setOxcLoader(() => { throw new Error('ordinary JS must not load OXC'); });
    strictEqual(lazy.transform(plain, 'plain.js'), plain);
    strictEqual(lazy.transformCaptureBytes(plainBytes, 'plain.js')?.code, plainBytes);

    const source = "/* @__PURE__ */\nexport const value = '@ bun:bundle';";
    const bytes = engine.encodeString(source);
    const lowered = 'export const value = 42;';
    const loweredBytes = engine.encodeString(lowered);
    let featureFlags = 0;
    let transforms = 0;
    const analyzed: string[] = [];
    const native: OxcModule = {
        version: 'source-analysis-test',
        analyzeSource(_source, kind) {
            strictEqual(kind, 0);
            analyzed.push('string');
            return { featureFlags, requests: [] };
        },
        analyzeSourceBytes(_bytes, kind) {
            strictEqual(kind, 0);
            analyzed.push('bytes');
            return { featureFlags, requests: [] };
        },
        transpile() {
            transforms++;
            return { code: lowered, deps: [] };
        },
        transpileSharedBytes() {
            transforms++;
            return { code: loweredBytes };
        },
        scanImports() { return []; },
    };
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(new OxcTranspiler(native));
    strictEqual(transformer.transformCapture(source, 'annotations.js').code, source);
    strictEqual(transformer.transformCaptureBytes(bytes, 'annotations.js')?.code, bytes);
    strictEqual(transforms, 0);

    featureFlags = OxcSourceFeature.Decorators;
    const decorated = 'function identity(value) { return value; }\n@identity class Subject {}';
    strictEqual(transformer.transform(decorated, 'decorated.js'), lowered);
    strictEqual(transformer.transformCaptureBytes(engine.encodeString(decorated), 'decorated.js')?.code, loweredBytes);
    strictEqual(transforms, 2);
    deepStrictEqual(analyzed, ['string', 'bytes', 'string', 'bytes']);

    for (const mode of ['missing', 'throwing'] as const) {
        const fallback = new Transformer({ sourceMaps: false });
        const unavailable: OxcModule = {
            version: `source-analysis-${mode}`,
            transpile() { throw new Error('native transform unavailable'); },
            transpileBytes() { throw new Error('native byte transform unavailable'); },
            scanImports() { return []; },
        };
        if (mode === 'throwing') {
            unavailable.analyzeSource = unavailable.analyzeSourceBytes = () => {
                throw new Error('native analysis unavailable');
            };
        }
        fallback.setOxc(new OxcTranspiler(unavailable));
        const input = `${decorated}\nexport const value = 42;`;
        const outputs = [
            fallback.transform(input, `${mode}.js`),
            fallback.transformBytes(engine.encodeString(input), `${mode}.js`),
        ];
        for (const [index, output] of outputs.entries()) {
            const compiled = new engine.Module(output, `${mode}-analysis-fallback-${index}.js`);
            compiled.evalSync();
            strictEqual(compiled.namespace.value, 42);
        }
    }
});
