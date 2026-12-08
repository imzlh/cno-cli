import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { bundleTest } from '../_helpers/bundle.mjs';
import { assertIndexOfLineCases } from './index-of-line-cases.ts';

const bundled = await bundleTest('cno/src/bun/utils/index-of-line.ts', {
    format: 'esm',
});
const { indexOfLine } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

test('indexOfLine handles shared buffer and view contracts', () => {
    assertIndexOfLineCases(indexOfLine, assert, runInNewContext);
});

test('indexOfLine refreshes length-tracking views after offset coercion', () => {
    if (typeof ArrayBuffer.prototype.resize !== 'function') return;
    const buffer = new ArrayBuffer(6, { maxByteLength: 8 });
    new Uint8Array(buffer).set([97, 10, 98, 99, 10, 100]);
    const view = new Uint8Array(buffer, 1);
    assert.equal(indexOfLine(view, {
        valueOf() {
            buffer.resize(4);
            return 0;
        },
    }), 0);
});
