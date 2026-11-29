import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler, tryLoadOxc, type OxcModule } from '../../cts/src/oxc.ts';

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

Deno.test('cts: ESM decorators retry through Sucrase after an OXC failure', () => {
    const transformer = new Transformer({ sourceMaps: false });
    let oxcCalls = 0;
    transformer.setOxc(new OxcTranspiler({
        version: 'decorator-fallback-test',
        transpile() {
            oxcCalls++;
            throw new Error('native transform failed');
        },
        scanImports() { return []; },
    }));
    const source = `
        function decorate(value) { return value; }
        @decorate class Subject { method(value: number): number { return value; } }
        export { Subject };
    `;

    transformer.transform(source, 'decorated-subject.ts');

    strictEqual(oxcCalls, 1);
});

Deno.test('cts: CJS TSX preprocessing preserves decorators for OXC', () => {
    const transformer = new Transformer({ sourceMaps: false });
    let receivedCode = '';
    let receivedKind: string | undefined;
    let receivedIsCjs: boolean | undefined;
    transformer.setOxc(new OxcTranspiler({
        version: 'cjs-tsx-prepass-test',
        transpile(code, options) {
            receivedCode = code;
            receivedKind = options?.kind;
            receivedIsCjs = options?.isCjs;
            return { code: 'module.exports = 42;', deps: [] };
        },
        scanImports() { return []; },
    }));
    const source = `
        const React = { createElement(type: string, props: unknown) { return { type, props }; } };
        function decorate(value: any) { return value; }
        @decorate
        class Subject {
            render(): unknown { return <span />; }
        }
    `;

    const code = transformer.transformForCjs(source, 'decorated-subject.tsx');
    strictEqual(receivedKind, 'js');
    strictEqual(receivedIsCjs, true);
    ok(receivedCode.includes('@decorate'), receivedCode);
    ok(!receivedCode.includes('<span'), receivedCode);
    ok(!receivedCode.includes(': any') && !receivedCode.includes(': unknown'), receivedCode);
    const module = { exports: undefined as unknown };
    new Function('module', 'exports', code)(module, module.exports);
    strictEqual(module.exports, 42);
});

Deno.test('cts: OXC receives the resolved format through every transform API', () => {
    const source = '@decorate class Subject {}';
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

Deno.test('cts: decorated JavaScript in a CommonJS package loads through the CJS path', async () => {
    const oxc = tryLoadOxc();
    ok(oxc, 'native OXC is required');
    const source = 'function decorate(value) { return value; }\n@decorate class Subject {}\nmodule.exports = Subject;';

    const directory = Deno.makeTempDirSync({ prefix: 'cno-oxc-decorators-cjs-' });
    try {
        Deno.writeTextFileSync(join(directory, 'package.json'), '{"type":"commonjs"}');
        Deno.writeTextFileSync(join(directory, 'subject.js'), source);
        const entry = join(directory, 'entry.mjs');
        Deno.writeTextFileSync(entry, `
            import result from './subject.js';
            if (typeof result !== 'function') throw new Error('unexpected decorated CJS export');
        `);
        const result = await new Deno.Command(Deno.execPath(), {
            args: ['run', '--no-lock', '--disable-cache', entry],
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        strictEqual(result.code, 0, engine.decodeString(result.stderr));
    } finally {
        Deno.removeSync(directory, { recursive: true });
    }
});
