import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { Transformer } from '../../cts/src/source/transform.ts';
import { OxcTranspiler, tryLoadOxc } from '../../cts/src/oxc.ts';

const engine = import.meta.use('engine');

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

    const output = transformer.transform(source, 'decorated-subject.ts');
    strictEqual(oxcCalls, 1);
    ok(!output.includes('@decorate'), output);
    ok(!output.includes(': number'), output);
    ok(output.includes('Subject'), output);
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
