import { deepStrictEqual, strictEqual, throws, ok } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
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

Deno.test('cts: fallback does not classify an escaped ordinary string as bun:bundle', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);

    const output = transformer.transform(
        'const value = "line\\\ncontinuation"; export { value };',
        'escaped-string.js',
    );
    ok(output.includes('line') && output.includes('continuation'), output);
});

Deno.test('cts: fallback rejects an escaped bun:bundle import', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => null);

    throws(() => transformer.transform(
        "import { feature } from 'bun:\\x62undle'; feature('FLAG');",
        'escaped-bundle.ts',
    ), /bun:bundle requires native OXC transformation/);
});

Deno.test('cts: JS passthrough reuses parsed requests without lowering annotations or strings', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxcLoader(() => { throw new Error('passthrough must not load OXC'); });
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
    deepStrictEqual(shebang.requests?.map(request => (
        String(shebang.code).slice(request.specifierStart, request.specifierEnd)
    )), ["'./static.js'", "'./type-binding.js'", "'./required.js'", "'./dynamic.js'"]);
});
