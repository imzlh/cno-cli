import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler, type OxcModule } from '../../cts/src/oxc.ts';

const engine = import.meta.use('engine');

Deno.test('cts: OXC string and byte failures retry through Sucrase', () => {
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(new OxcTranspiler({
        version: 'byte-fallback-test',
        transpile() { throw new Error('native transform failed'); },
        transpileBytes() { throw new Error('native byte transform failed'); },
        scanImports() { return []; },
    }));
    const source = 'function identity(value: number) { return value; }\nexport const value = identity(1);';
    const bytes = engine.encodeString(source);
    const outputs = [
        transformer.transform(source, 'subject.ts'),
        transformer.transformCapture(source, 'subject.ts').code,
        transformer.transformBytes(bytes, 'subject.ts'),
        transformer.transformForCjs(source, 'subject.cts'),
    ];
    for (const result of outputs) {
        const output = typeof result === 'string' ? result : engine.decodeString(result);
        ok(output.includes('identity'), output);
        ok(!output.includes(': number'), output);
    }
    strictEqual(
        transformer.transformCaptureBytes(bytes, 'subject.ts'),
        null,
        'byte capture must let its caller retry with a string transform',
    );
});

Deno.test('cts: OXC receives the resolved format through every transform API', () => {
    const source = "import { feature } from 'bun:bundle';\nclass Subject {}";
    const bytes = engine.encodeString(source);
    for (const api of ['compat', 'fast', 'bytes', 'shared'] as const) {
        const formats: Array<boolean | undefined> = [];
        const native: OxcModule = {
            version: 'format-test',
            transpile(code, options) {
                formats.push(options?.isCjs);
                strictEqual(options?.kind, 'js');
                return { code, deps: [] };
            },
            scanImports() { return []; },
        };
        if (api === 'fast') {
            native.transpileFast = (code, kind, _filename, isCjs) => {
                formats.push(isCjs);
                strictEqual(kind, 0);
                return { code };
            };
        } else if (api === 'bytes') {
            native.transpileBytes = (input, kind, _filename, isCjs) => {
                formats.push(isCjs);
                strictEqual(kind, 0);
                return { code: engine.decodeString(input) };
            };
        } else if (api === 'shared') {
            native.transpileSharedBytes = (input, kind, _filename, isCjs) => {
                formats.push(isCjs);
                strictEqual(kind, 0);
                return { code: input };
            };
        }
        const oxc = new OxcTranspiler(native);
        const transformer = new Transformer({ sourceMaps: false });
        transformer.setOxc(oxc);
        if (api === 'bytes' || api === 'shared') {
            ok(oxc.transpileBytes(bytes, 'package.js', undefined, 'js', true));
            ok(transformer.transformCaptureBytes(bytes, 'package.js'));
            transformer.transformBytes(bytes, 'package.js');
            deepStrictEqual(formats, [true, false, false], api);
        } else {
            transformer.transformForCjs(source, 'package.js');
            transformer.transform(source, 'package.js');
            transformer.transformForCjs(source, 'explicit.cts');
            transformer.transformCapture(source, 'explicit.cjs');
            deepStrictEqual(formats, [true, false, true, false], api);
        }
    }
});
