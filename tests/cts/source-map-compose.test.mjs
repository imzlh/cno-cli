// @cno-host: false
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const require = createRequire(new URL('../../cts/package.json', import.meta.url));
const { GenMapping, addSegment, fromMap, setSourceContent, toDecodedMap, toEncodedMap } =
  require('@jridgewell/gen-mapping');
const result = await build({
  entryPoints: [fileURLToPath(new URL('../../cts/src/source/source-map.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2024',
  write: false,
  define: { 'import.meta.use': '__sourceMapUse' },
  banner: { js: 'const __sourceMapUse = () => ({ decodeString: value => new TextDecoder().decode(value) });' },
});
const { composeSourceMaps, traceSourceMap } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`,
);

function encodedMap(file, source, lines) {
  const map = new GenMapping({ file });
  setSourceContent(map, source, `${source} content`);
  for (let line = 0; line < lines.length; line++) {
    for (const segment of lines[line]) {
      addSegment(map, line, segment[0], segment.length === 1 ? undefined : source,
        segment[1], segment[2], segment[3]);
    }
  }
  return toEncodedMap(map);
}

test('composition traces changed lines and columns with the source-map greatest lower bound rule', () => {
  const inner = encodedMap('stripped.js', 'original.ts', [
    [[0, 0, 0]],
    [],
    [[4, 6, 8, 'originalName'], [15, 6, 33], [30]],
  ]);
  inner.sourceRoot = '/sources';
  const outer = encodedMap('lowered.js', 'stripped.js', [
    [[0]],
    [[2, 2, 4, 'temporaryName'], [5, 2, 17], [9, 2, 31]],
    [[0, 1, 0]],
  ]);
  const composed = composeSourceMaps(JSON.stringify(outer), new TextEncoder().encode(JSON.stringify(inner)));
  const decoded = toDecodedMap(fromMap(composed));
  assert.deepEqual(decoded.mappings, [
    [[0]],
    [[2, 0, 6, 8, 0], [5, 0, 6, 33], [9]],
    [[0]],
  ]);
  assert.deepEqual(composed.names, ['originalName']);
  assert.deepEqual(composed.sources, ['original.ts']);
  assert.deepEqual(composed.sourcesContent, ['original.ts content']);
  assert.equal(composed.sourceRoot, '/sources');
  assert.equal(composed.file, 'lowered.js');
});

test('composition preserves outer names when the prepass has no name and follows backward original positions', () => {
  const inner = encodedMap('stripped.js', 'original.ts', [
    [[0, 4, 30], [10, 1, 2]],
  ]);
  const outer = encodedMap('lowered.js', 'stripped.js', [
    [[0, 0, 0, 'first'], [3, 0, 12, 'second']],
  ]);
  const composed = composeSourceMaps(outer, inner);
  assert.deepEqual(toDecodedMap(fromMap(composed)).mappings, [
    [[0, 0, 4, 30, 0], [3, 0, 1, 2, 1]],
  ]);
  assert.deepEqual(composed.names, ['first', 'second']);
});

test('composition retains repeated source positions and unmapped regions between generated copies', () => {
  const inner = encodedMap('stripped.js', 'original.ts', [
    [[0, 7, 12, 'computedName']],
    [],
    [[3, 2, 4]],
  ]);
  const outer = encodedMap('lowered.js', 'stripped.js', [
    [[0], [4, 0, 0], [12]],
    [[0, 2, 3], [5]],
    [[1, 0, 0], [9]],
  ]);
  const composed = composeSourceMaps(outer, inner);
  assert.deepEqual(toDecodedMap(fromMap(composed)).mappings, [
    [[0], [4, 0, 7, 12, 0], [12]],
    [[0, 0, 2, 4], [5]],
    [[1, 0, 7, 12, 0], [9]],
  ]);
  assert.deepEqual(traceSourceMap(composed, 0, 4), {line: 7, column: 12});
  assert.deepEqual(traceSourceMap(composed, 2, 1), {line: 7, column: 12});
  for (const [line, column] of [[0, 0], [0, 12], [1, 5], [2, 9]]) {
    assert.equal(traceSourceMap(composed, line, column), null);
  }
});

test('composition accepts each native map representation and retains unmapped helper boundaries', () => {
  const inner = encodedMap('stripped.js', 'original.ts', [[[0, 0, 5], [10]]]);
  const outer = encodedMap('lowered.js', 'stripped.js', [[[0], [5, 0, 0], [12, 0, 10]]]);
  const representations = value => [value, JSON.stringify(value), new TextEncoder().encode(JSON.stringify(value))];
  for (const outerInput of representations(outer)) {
    for (const innerInput of representations(inner)) {
      const composed = composeSourceMaps(outerInput, innerInput);
      assert.deepEqual(toDecodedMap(fromMap(composed)).mappings, [[[0], [5, 0, 0, 5], [12]]]);
    }
  }
});

test('composition rejects unsupported map shapes and malformed VLQ segments', () => {
  const valid = encodedMap('stripped.js', 'original.ts', [[[0, 0, 0]]]);
  for (const invalid of [
    { ...valid, version: 2 },
    { ...valid, sources: [] },
    { ...valid, sources: [1] },
    { ...valid, sections: [] },
    { ...valid, names: [1] },
    { ...valid, mappings: 'g' },
    { ...valid, mappings: '?' },
    { ...valid, mappings: 'AA' },
    { ...valid, mappings: 'AACA,D' },
    { ...valid, mappings: 'ACAA' },
    { ...valid, mappings: 'AADAA' },
    { ...valid, mappings: 'AAAAA' },
  ]) {
    assert.throws(() => composeSourceMaps(invalid, valid));
    assert.throws(() => composeSourceMaps(valid, invalid));
  }
  assert.throws(() => composeSourceMaps({ ...valid, sources: ['one', 'two'] }, valid));
});

test('position tracing uses zero-based coordinates and respects unmapped boundaries', () => {
  const map = encodedMap('stripped.js', 'original.ts', [
    [[3, 5, 10], [8], [12, 1, 20]],
    [],
  ]);
  assert.deepEqual(traceSourceMap(map, 0, 4), { line: 5, column: 10 });
  assert.deepEqual(traceSourceMap(map, 0, 12), { line: 1, column: 20 });
  for (const [line, column] of [[0, 0], [0, 10], [1, 0], [2, 0]]) {
    assert.equal(traceSourceMap(map, line, column), null);
  }
});
