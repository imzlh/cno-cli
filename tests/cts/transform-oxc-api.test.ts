import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler, type OxcModule } from '../../cts/src/oxc.ts';
import { ImportScanner } from '../../cts/src/import-scanner.ts';
import { ModuleOperation } from '../../cts/src/types.ts';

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
        transformer.transformCaptureBytes(bytes, 'subject.ts')?.code,
        transformer.transform(source, 'subject.cts'),
    ];
    for (const result of outputs) {
        ok(result !== undefined);
        const output = typeof result === 'string' ? result : engine.decodeString(result);
        ok(output.includes('identity'), output);
        ok(!output.includes(': number'), output);
    }
    const uppercase = transformer.transform('export const value: number = 42;', 'subject.TS');
    ok(!uppercase.includes(': number'), uppercase);
    let unsupportedCalls = 0;
    const oldOxc = new OxcTranspiler({
        version: 'old-language-kinds',
        transpile(code) { unsupportedCalls++; return { code, deps: [] }; },
        transpileBytes(input) { unsupportedCalls++; return { code: engine.decodeString(input) }; },
        scanImports() { unsupportedCalls++; return []; },
    });
    const importEquals = 'import unused = require("effects");';
    strictEqual(oldOxc.transpileCapture(importEquals, 'subject.cts'), null);
    strictEqual(oldOxc.transpileBytes(engine.encodeString(importEquals), 'subject.cts'), null);
    strictEqual(oldOxc.scanImports(importEquals, 'subject.cts'), null);
    transformer.setOxc(oldOxc);
    ok(transformer.transform(importEquals, 'subject.cts').includes('require("effects")'));
    strictEqual(unsupportedCalls, 0);
});

Deno.test('cts: OXC transform APIs receive one execution mode and source language', () => {
    const source = "import { feature } from 'bun:bundle';\nclass Subject {}";
    const bytes = engine.encodeString(source);
    for (const api of ['compat', 'fast', 'bytes', 'shared'] as const) {
        const modes: Array<boolean | undefined> = [];
        const kinds: Array<number | string | undefined> = [];
        const native: OxcModule = {
            version: 'format-test',
            maxSourceKind: 4,
            transpile(code, options) {
                modes.push(options?.isCjs);
                kinds.push(options?.kind);
                return { code, deps: [] };
            },
            scanImports() { return []; },
        };
        if (api === 'fast') {
            native.transpileFast = (code, kind, _filename, isCjs) => {
                modes.push(isCjs);
                kinds.push(kind);
                return { code };
            };
        } else if (api === 'bytes') {
            native.transpileBytes = (input, kind, _filename, isCjs) => {
                modes.push(isCjs);
                kinds.push(kind);
                return { code: engine.decodeString(input) };
            };
        } else if (api === 'shared') {
            native.transpileSharedBytes = (input, kind, _filename, isCjs) => {
                modes.push(isCjs);
                kinds.push(kind);
                return { code: input };
            };
        }
        const oxc = new OxcTranspiler(native);
        const transformer = new Transformer({ sourceMaps: false });
        transformer.setOxc(oxc);
        if (api === 'bytes' || api === 'shared') {
            ok(oxc.transpileBytes(bytes, 'package.js', undefined, 'js'));
            ok(transformer.transformCaptureBytes(bytes, 'package.js'));
            transformer.transformBytes(bytes, 'package.js');
            deepStrictEqual(modes, [undefined, undefined, undefined], api);
        } else {
            transformer.transform(source, 'package.js');
            transformer.transform(source, 'explicit.cjs');
            transformer.transformCapture(source, 'explicit.cjs');
            deepStrictEqual(modes, [undefined, undefined, undefined], api);
        }
        deepStrictEqual(kinds, Array(3).fill(api === 'compat' ? 'js' : 0), api);
        modes.length = 0;
        kinds.length = 0;
        const ctsSource = 'import unused = require("effects");';
        if (api === 'bytes' || api === 'shared') {
            const ctsBytes = engine.encodeString(ctsSource);
            ok(oxc.transpileBytes(ctsBytes, 'subject.ts', 'inline:entry', 'cts'));
            ok(transformer.transformCaptureBytes(ctsBytes, 'subject.cts', undefined, 'inline:entry'));
        } else {
            transformer.transform(ctsSource, 'subject.cts', undefined, 'inline:entry');
            transformer.transform(ctsSource, 'subject.ts', 'cts', 'inline:entry');
        }
        deepStrictEqual(modes, [undefined, undefined], `${api}: CTS keeps one execution pipeline`);
        deepStrictEqual(kinds, Array(2).fill(api === 'compat' ? 'cts' : 4), api);
        kinds.length = 0;
        if (api === 'bytes' || api === 'shared') {
            ok(oxc.transpileBytes(engine.encodeString(ctsSource), 'subject.cts', 'inline:entry', 'ts'));
        } else {
            ok(oxc.transpileCapture(ctsSource, 'subject.cts', 'inline:entry', 'ts'));
        }
        deepStrictEqual(kinds, [api === 'compat' ? 'ts' : 2], api);
        kinds.length = 0;
        if (api === 'bytes' || api === 'shared') {
            ok(oxc.transpileBytes(engine.encodeString(ctsSource), 'subject.TS'));
        } else {
            ok(oxc.transpileCapture(ctsSource, 'subject.TS'));
        }
        deepStrictEqual(kinds, [api === 'compat' ? 'ts' : 2], `${api}: uppercase suffix selects TypeScript`);
    }
});

Deno.test('cts: structured OXC requests preserve order and ranges', () => {
    const source = `import './static.ts';\nconst value = require('./required.ts');`;
    const requests = [
        { specifier: './static.ts', operation: ModuleOperation.StaticImport, specifierStart: 7, specifierEnd: 20 },
        { specifier: './required.ts', operation: ModuleOperation.Require, specifierStart: 44, specifierEnd: 59 },
    ] as const;
    const fallbackRequests = Object.freeze([{ ...requests[0], specifier: './fallback.ts' }]);
    let rejectBytes = false;
    let rejectStrings = false;
    const native: OxcModule = {
        version: 'structured-scan-test',
        transpile(code) { return { code, deps: [] }; },
        scanImports() { return requests.map(request => request.specifier); },
        scanRequests(code, kind) {
            strictEqual(code, source);
            strictEqual(kind, 0);
            if (rejectStrings) throw new Error('native string scan unavailable');
            return requests.map(request => ({ ...request, runtimeUnknown: false }));
        },
        scanRequestsBytes(input, kind) {
            strictEqual(engine.decodeString(input), source);
            strictEqual(kind, 0);
            if (rejectBytes) throw new Error('native byte scan unavailable');
            return requests.map(request => ({ ...request, runtimeUnknown: false }));
        },
    };
    const scanner = new ImportScanner(new OxcTranspiler(native));
    deepStrictEqual(scanner.scanRequests(source, 'subject.js'), requests);
    deepStrictEqual(scanner.scanSource(source, 'subject.js'), requests.map(request => request.specifier));
    deepStrictEqual(scanner.scanRequests(source, 'subject.js', 'js', true, fallbackRequests), requests);
    const bytes = engine.encodeString(source);
    deepStrictEqual(scanner.scanRequestsBytes(bytes, 'subject.js', 'js', true, fallbackRequests), requests);

    rejectBytes = true;
    deepStrictEqual(scanner.scanRequestsBytes(bytes, 'subject.js', 'js', true, fallbackRequests), requests);
    deepStrictEqual(scanner.analyzeRequestsBytes(bytes, 'subject.js', 'js', true), { requests });
    rejectStrings = true;
    strictEqual(scanner.scanRequests(source, 'subject.js', 'js', true, fallbackRequests), fallbackRequests);
    strictEqual(scanner.scanRequestsBytes(bytes, 'subject.js', 'js', true, fallbackRequests), fallbackRequests);

    const fallbackScanner = new ImportScanner(null);
    strictEqual(fallbackScanner.scanRequests(source, 'subject.js', 'js', true, fallbackRequests), fallbackRequests);
    strictEqual(fallbackScanner.scanRequestsBytes(bytes, 'subject.js', 'js', true, fallbackRequests), fallbackRequests);
});
