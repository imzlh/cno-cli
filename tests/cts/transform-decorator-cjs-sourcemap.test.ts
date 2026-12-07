import { ok, strictEqual, throws } from 'node:assert';
import { TransformError } from '../../cts/src/errors.ts';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler, tryLoadOxc } from '../../cts/src/oxc.ts';

const engine = import.meta.use('engine');
const smap = import.meta.use('sourcemap');

function throwPosition(code: string): { line: number; column: number } {
    const marker = Math.max(
        code.indexOf("'decorated-cjs-sourcemap'"),
        code.indexOf('"decorated-cjs-sourcemap"'),
    );
    ok(marker >= 0, `lowered source must retain the probe throw:\n${code}`);
    const position = code.lastIndexOf('throw', marker);
    ok(position >= 0, `probe throw must have a generated position:\n${code}`);
    const prefix = code.slice(0, position);
    const lines = prefix.split('\n');
    return { line: lines.length, column: lines[lines.length - 1]!.length };
}

for (const backend of ['oxc', 'sucrase', 'failing-oxc'] as const) {
    for (const extension of ['ts', 'cts', 'tsx'] as const) {
        Deno.test(`cts decorators: ${backend} ${extension} maps the throw through TS and JSX removal`, () => {
            const transformer = new Transformer({ sourceMaps: true });
            let nativeCalls = 0;
            if (backend === 'oxc') {
                const oxc = tryLoadOxc();
                ok(oxc, 'native OXC is required for decorator source-map coverage');
                transformer.setOxc(oxc);
            } else if (backend === 'failing-oxc') {
                transformer.setOxc(new OxcTranspiler({
                    version: 'source-map-fallback-test',
                    maxSourceKind: 4,
                    transpile(code, options) {
                        nativeCalls++;
                        strictEqual(options?.kind, extension === 'cts' ? 'cts' : extension === 'tsx' ? 'tsx' : 'ts');
                        ok(code.includes('type Removed'));
                        throw new Error('native transform failed');
                    },
                    scanImports() { return []; },
                }));
            } else {
                transformer.setOxcLoader(() => null);
            }
            const filename = `decorated-cjs-sourcemap-${backend}.${extension}`;
            const mapKey = `pack:decorator-map/${filename}`;
            const source = `
/** @jsxRuntime classic */
type Removed = { value: number };
interface RemovedInterface { value: number }
const React = { createElement() { return 1; } };
function identity(value: any) { return value; }
@identity
class Subject {
    method(input: number): never { const retained: number = input; ${extension === 'tsx' ? 'const node: unknown = <span />; ' : ''}throw new Error('decorated-cjs-sourcemap'); }
}
module.exports = Subject;
`;

            try {
                const output = transformer.transform(source, filename, extension, mapKey);
                const generated = throwPosition(output);
                const original = throwPosition(source);
                const mapping = smap.getMapping(mapKey, generated.line, generated.column);

                ok(mapping.found, `${backend} ${extension} throw must have a runtime source-map entry`);
                strictEqual(mapping.original_file, mapKey);
                strictEqual(mapping.original_line, original.line,
                    `${backend} ${extension} throw must map to the original line`);
                strictEqual(mapping.original_column, original.column,
                    `${backend} ${extension} throw must map through removed types and JSX`);

                const module = { exports: undefined as unknown };
                const compiled = new engine.Module(output, mapKey, ['module']);
                compiled.bind('module', module);
                compiled.evalSync();
                const Subject = module.exports as new () => { method(input: number): never };
                const instance = new Subject();
                let caught: unknown;
                try { instance.method(1); } catch (error) { caught = error; }
                ok(caught instanceof Error);
                strictEqual(caught.message, 'decorated-cjs-sourcemap');
                ok(transformer.takeSourceMap(mapKey), 'mapped artifacts must retain their source map');
                strictEqual(transformer.takeSourceMap(filename), void 0,
                    'runtime identity owns the captured map');
                if (backend === 'failing-oxc') strictEqual(nativeCalls, 1);
            } finally {
                smap.remove(mapKey);
                transformer.takeSourceMap(mapKey);
            }
        });
    }
}

Deno.test('cts decorators: native diagnostics retain source positions without registering maps', () => {
    for (const sourceMaps of [true, false]) {
        for (const extension of ['cts', 'tsx']) {
            const filename = `decorator-cjs-diagnostic.${extension}`;
            const mapKey = `pack:decorator-diagnostic/${filename}`;
            const source = `type Removed = number; ${extension === 'tsx' ? 'const node: unknown = <span />; ' : ''}class Subject { @decorate method(): number { return 1; } }`;
            const transformer = new Transformer({ sourceMaps });
            let nativeCalled = false;
            transformer.setOxc(new OxcTranspiler({
                version: 'diagnostic-source-test',
                maxSourceKind: 4,
                transpile(code, options) {
                    nativeCalled = true;
                    strictEqual(options?.kind, extension === 'cts' ? 'cts' : extension === 'tsx' ? 'tsx' : 'ts');
                    strictEqual(code, source);
                    const prefix = code.slice(0, code.indexOf('@decorate'));
                    const lines = prefix.split('\n');
                    throw new Error(`oxc: decorators: ${mapKey}:${lines.length}:${lines[lines.length - 1]!.length + 1}: invalid decorator target`);
                },
                scanImports() { return []; },
            }));
            throws(() => transformer.transform(source, filename, extension, mapKey), (error: unknown) => {
                ok(error instanceof TransformError);
                strictEqual(error.fileName, filename);
                strictEqual(error.line, 1);
                strictEqual(error.column, source.indexOf('@decorate') + 1);
                strictEqual(error.message, 'invalid decorator target');
                return true;
            });
            strictEqual(nativeCalled, true);
            strictEqual(smap.has(mapKey), false);
            strictEqual(transformer.takeSourceMap(mapKey), void 0);
        }
    }
});

Deno.test('cts decorators: real native diagnostics map lowering through language removal', () => {
    const oxc = tryLoadOxc();
    ok(oxc, 'native OXC is required for diagnostic composition coverage');
    for (const sourceMaps of [true, false]) {
        for (const extension of ['cts', 'tsx'] as const) {
            const filename = `decorator-native-diagnostic.${extension}`;
            const mapKey = `pack:decorator-native-diagnostic/${sourceMaps}/${filename}`;
            const source = `type Removed = number; ${extension === 'tsx' ? 'const node: unknown = <span />; ' : ''}function identity(value: any) { return value; } class Subject { @identity static value = eval('arguments'); }`;
            const transformer = new Transformer({ sourceMaps });
            transformer.setOxc(oxc);

            throws(() => transformer.transform(source, filename, extension, mapKey), (error: unknown) => {
                ok(error instanceof TransformError);
                strictEqual(error.fileName, filename);
                strictEqual(error.line, 1);
                strictEqual(error.column, source.indexOf('eval(') + 1);
                return true;
            });
            strictEqual(smap.has(mapKey), false);
            strictEqual(transformer.takeSourceMap(mapKey), void 0);
        }
    }
});
