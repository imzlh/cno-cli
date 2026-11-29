import { ok, strictEqual } from 'node:assert';
import { ErrorKind, TransformError } from '../../cts/src/errors.ts';
import { OxcTranspiler, type OxcModule } from '../../cts/src/oxc.ts';
import { Transformer } from '../../cts/src/source/transform.ts';

function throwingOxc(message: string): OxcTranspiler {
    const native: OxcModule = {
        version: 'decorator-diagnostics-test',
        transpile() { throw new Error(message); },
        scanImports() { return []; },
    };
    return new OxcTranspiler(native);
}

function assertLocatedDecoratorError(
    oxcMessage: string,
    expected: { fileName: string; line: number; column: number; message: string },
): void {
    let caught: unknown;
    try {
        throwingOxc(oxcMessage).transpileCapture('', expected.fileName);
    } catch (error) {
        caught = error;
    }

    ok(caught instanceof TransformError, `expected TransformError, received ${String(caught)}`);
    const error = caught as TransformError;
    strictEqual(error.kind, ErrorKind.TransformError);
    strictEqual(error.fileName, expected.fileName);
    strictEqual(error.line, expected.line);
    strictEqual(error.column, expected.column);
    strictEqual(error.message, expected.message);
}

Deno.test('cts OXC: decorator diagnostics become located CTS transform errors', () => {
    assertLocatedDecoratorError(
        'oxc: decorators: /workspace/subject.ts:2:3: invalid decorator placement',
        {
            fileName: '/workspace/subject.ts',
            line: 2,
            column: 3,
            message: 'invalid decorator placement',
        },
    );
});

Deno.test('cts OXC: ESM decorator diagnostics use the source filename, not the map key', () => {
    const filename = '/workspace/subject.ts';
    const mapKey = 'pack:modules/subject.ts';
    const transformer = new Transformer();
    transformer.setOxc(throwingOxc(`oxc: decorators: ${mapKey}:4:7: invalid decorator placement`));

    let caught: unknown;
    try {
        transformer.transform('@decorate class Subject {}', filename, 'ts', mapKey);
    } catch (error) {
        caught = error;
    }

    ok(caught instanceof TransformError, `expected TransformError, received ${String(caught)}`);
    strictEqual(caught.fileName, filename);
    strictEqual(caught.line, 4);
    strictEqual(caught.column, 7);
    strictEqual(caught.message, 'invalid decorator placement');
});

Deno.test('cts OXC: plain CJS decorator diagnostics use the source filename, not the map key', () => {
    const filename = '/workspace/subject.js';
    const mapKey = 'pack:modules/subject.js';
    const transformer = new Transformer();
    transformer.setOxc(throwingOxc(`oxc: decorators: ${mapKey}:2:3: invalid decorator placement`));

    let caught: unknown;
    try {
        transformer.transformForCjs('@decorate class Subject {}', filename, undefined, mapKey);
    } catch (error) {
        caught = error;
    }

    ok(caught instanceof TransformError, `expected TransformError, received ${String(caught)}`);
    strictEqual(caught.fileName, filename);
    strictEqual(caught.line, 2);
    strictEqual(caught.column, 3);
    strictEqual(caught.message, 'invalid decorator placement');
});
