import { ok, strictEqual } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
import { tryLoadOxc } from '../../cts/src/oxc.ts';

const oxc = tryLoadOxc();
const engine = import.meta.use('engine');
const smap = import.meta.use('sourcemap');

Deno.test('cts decorator transform returns source maps for string and byte inputs', () => {
    ok(oxc, 'native OXC is required for source-map integration');
    const source = `function dec(value, context) { return value; }\n@dec\nclass Subject {\n    method() { return 42; }\n}\n`;
    const transformer = new Transformer({ sourceMaps: true });
    transformer.setOxc(oxc);
    const captured = transformer.transformCapture(source, 'decorator-map.ts', 'ts', 'decorator-map.ts');
    const stringMap = JSON.parse(typeof captured.sourceMap === 'string'
        ? captured.sourceMap
        : JSON.stringify(captured.sourceMap)) as { version: number; sources: string[]; mappings: string };
    strictEqual(stringMap.version, 3);
    ok(stringMap.sources.length > 0);
    ok(stringMap.mappings.length > 0);

    const bytes = transformer.transformCaptureBytes(
        engine.encodeString(source), 'decorator-map.ts', 'ts', 'decorator-map.ts',
    );
    ok(bytes, 'byte transform must return a result');
    const byteMap = bytes!.sourceMap;
    ok(byteMap, 'byte transform must return a source map');
    const byteMapText = typeof byteMap === 'string'
        ? byteMap
        : byteMap instanceof Uint8Array ? engine.decodeString(byteMap) : JSON.stringify(byteMap);
    const parsedByteMap = JSON.parse(byteMapText) as { version: number; mappings: string };
    strictEqual(parsedByteMap.version, 3);
    ok(parsedByteMap.mappings.length > 0);
});

Deno.test('cts decorator transform registers a map that traces runtime errors to source', () => {
    ok(oxc, 'native OXC is required for stack-map integration');
    const source = [
        'function dec(value, context) { return value; }',
        '@dec',
        'class Subject {',
        '    method(): never {',
        "        throw new Error('decorator-stack');",
        '    }',
        '}',
        'new Subject().method();',
        '',
    ].join('\n');
    const filename = 'decorator-stack.ts';
    const transformer = new Transformer({ sourceMaps: true });
    transformer.setOxc(oxc);
    const code = transformer.transform(source, filename, 'ts', filename);
    let error: Error | undefined;
    try {
        engine.eval(code, filename, engine.EVAL_GLOBAL);
    } catch (caught) {
        error = caught as Error;
    }
    ok(error, 'decorated method must throw');
    ok(error!.stack?.includes('decorator-stack.ts:5'), error!.stack ?? error!.message);
    ok(smap.has(filename), 'transform must register the runtime map under its identity');
    smap.remove(filename);
});
