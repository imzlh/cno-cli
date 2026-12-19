/**
 * Pack hazard gates: full-byte integrity, attribute/view identity and source
 * preservation. Drives shipped pack APIs + cno pack/run.
 */
import { ok, strictEqual, throws } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePosixTempDir } from '../_helpers/temp.ts';
import {
    decodePack,
    encodePack,
    type PackManifest,
} from '../../cts/src/pack/format.ts';
import { hasExpectedContent, safeExtractBaseName } from '../../cts/src/pack/integrity.ts';
import { attributeViewId } from '../../cts/src/pack/identity.ts';
import { sizeBucketForModule, summarizePackSizes } from '../../src/loader/pack-size.ts';
import { stripSourceMappingURL, stripSourceMappingURLBytes } from '../../src/loader/pack-sourcemap.ts';
import { moduleViewRef } from '../../cts/src/types.ts';
import { PayloadKind } from '../../cts/src/model/module';
import { schemeId } from '../../cts/src/utils/path.ts';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

async function runCno(args: string[], cwd: string, cacheDir?: string): Promise<{ code: number; output: string }> {
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    const env: Record<string, string> = {
        ALL_PROXY: '', HTTPS_PROXY: '', HTTP_PROXY: '',
        all_proxy: '', https_proxy: '', http_proxy: '',
        NO_PROXY: '*', no_proxy: '*',
    };
    if (cacheDir) env.CTS_CACHE_DIR = cacheDir;
    const output = await new Deno.Command(execPath, {
        args,
        cwd,
        env,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    return {
        code: output.code,
        output: decoder.decode(output.stdout) + decoder.decode(output.stderr),
    };
}

Deno.test('pack identity: attribute views use ctsview, not path suffixes', () => {
    const base = 'pack:/payload.ts';
    strictEqual(attributeViewId(base, 'source', { type: 'text' }), moduleViewRef(base, 'text'));
    strictEqual(attributeViewId(base, 'source', { type: 'bytes' }), moduleViewRef(base, 'binary'));
    strictEqual(attributeViewId(base, 'source', { type: 'json' }), moduleViewRef(base, 'json'));
    strictEqual(attributeViewId(base, 'source', undefined), base);
    strictEqual(schemeId('pack:/x'), 'pack');
    strictEqual(schemeId('npm:foo@1'), 'npm');
    strictEqual(schemeId('./rel'), null);
    strictEqual(schemeId('C:/win'), null);
});

Deno.test('pack size: buckets and unique-range aggregation', () => {
    strictEqual(sizeBucketForModule('pack:/src/entry.ts'), 'workspace');
    strictEqual(sizeBucketForModule('pack:/lib/util.ts?x=1'), 'workspace');
    strictEqual(sizeBucketForModule('pack:npm/lodash@4.17.21/index.js'), 'npm:lodash@4.17.21');
    strictEqual(sizeBucketForModule('pack:npm/@scope/pkg@1.0.0/dist/a.js'), 'npm:@scope/pkg@1.0.0');
    strictEqual(sizeBucketForModule('pack:jsr/@std/path@1.0.0/mod.ts'), 'jsr:@std/path@1.0.0');
    // Writer embeds https://host/path as pack:https///host/path
    strictEqual(sizeBucketForModule('pack:https///example.com/a/b.js'), 'https://example.com');
    strictEqual(sizeBucketForModule('pack:http///cdn.example/x.js?v=1'), 'http://cdn.example');
    strictEqual(sizeBucketForModule('pack:local/abc/file.ts'), 'local');

    // Shared source range must be counted once (bytecode + one source payload).
    const manifest: PackManifest = {
        entry: 'pack:/a.ts',
        edges: {},
        modules: {
            'pack:/a.ts': {
                payloadKind: PayloadKind.JavaScript,
                source: { offset: 1000, length: 50 },
                artifact: { offset: 0, length: 100, fingerprint: 'test' },
            },
            'pack:/b.ts': {
                payloadKind: PayloadKind.JavaScript,
                source: { offset: 1000, length: 50 },
                artifact: { offset: 100, length: 20, fingerprint: 'test' },
            },
            'pack:npm/foo@1.0.0/index.js': {
                payloadKind: PayloadKind.JavaScript,
                source: { offset: 2000, length: 10 },
                artifact: { offset: 200, length: 30, fingerprint: 'test' },
            },
        },
    };
    const { total, rows } = summarizePackSizes(manifest);
    // 100 + 50 + 20 + 30 + 10 = 210 (shared source 50 once)
    strictEqual(total, 210);
    strictEqual(rows[0]!.name, 'workspace');
    strictEqual(rows[0]!.bytes, 170);
    strictEqual(rows[1]!.name, 'npm:foo@1.0.0');
    strictEqual(rows[1]!.bytes, 40);
});

Deno.test('pack integrity: full-byte compare rejects same-length tamper', () => {
    const dir = makePosixTempDir('pack-integrity-unit');
    try {
        const path = join(dir, '0-payload.ts');
        const good = encoder.encode('export const m = "PACK_GOOD_MARKER";\n');
        const bad = encoder.encode('export const m = "PACK_BAD__MARKER";\n');
        strictEqual(good.byteLength, bad.byteLength);
        writeFileSync(path, good);
        ok(hasExpectedContent(path, good));
        ok(!hasExpectedContent(path, bad));
        writeFileSync(path, bad);
        ok(!hasExpectedContent(path, good));
        strictEqual(safeExtractBaseName('pack:/../../etc/passwd', 3), '3-passwd');
        strictEqual(safeExtractBaseName('pack:/mod.ts?query', 0), '0-mod.ts');
    } finally {
        Deno.removeSync(dir, { recursive: true });
    }
});

Deno.test({
    name: 'pack hazards: source annotations, attribute views, and memory-only load',
    timeout: 120000,
}, async () => {
    const projectDir = makePosixTempDir('pack-hazard-proj');
    const runDir = makePosixTempDir('pack-hazard-run');
    const cacheDir = makePosixTempDir('pack-hazard-cache');
    try {
        for (const [lang, source] of [
            ['js', 'console.log(`A\n//# sourceMappingURL=KEEP\nB`);'],
            ['js', 'console.log(`A\n/*# sourceMappingURL=KEEP\n*/\nB`);'],
            ['js', 'const x = "//# sourceMappingURL=KEEP"; const re = /[/*# sourceMappingURL=KEEP]/;'],
            ['js', '/* Documentation example:\n//# sourceMappingURL=KEEP\n*/'],
            ['js', '#! /usr/bin/env cno //# sourceMappingURL=KEEP\nconsole.log(1);'],
            ['jsx', 'const x = <div>\n//# sourceMappingURL=KEEP\n</div>;'],
            ['tsx', 'const x: unknown = <div>\n/*# sourceMappingURL=KEEP */\n</div>;'],
            ['ts', 'const x = <string>`\n//# sourceMappingURL=KEEP\n`;'],
            ['TS', 'const x: unknown = "//# sourceMappingURL=KEEP";\n'],
            ['TSX', 'const x: unknown = <div>\n/*# sourceMappingURL=KEEP */\n</div>;'],
            ['JSX', 'const x = <div>\n//# sourceMappingURL=KEEP\n</div>;'],
        ]) {
            const stripped = stripSourceMappingURL(source!, lang!);
            strictEqual(stripped.text, source);
            strictEqual(stripped.removed, 0);
        }
        const annotated = 'const x = `A${1/*# sourceMappingURL=REMOVE */}B`;\r\n'
            + '/*@ sourceMappingURL=REMOVE\r\n\u2028\u2029*/console.log(x);//# sourceMappingURL=REMOVE\n';
        const stripped = stripSourceMappingURL(annotated, 'js');
        strictEqual(stripped.text, 'const x = `A${1 }B`;\r\n \r\n\u2028\u2029console.log(x); \n');
        strictEqual(stripped.removed, 3);

        const typedAnnotation = 'const value: number = 1;\n//# sourceMappingURL=REMOVE\n';
        const typedStripped = stripSourceMappingURL(typedAnnotation, 'TS');
        strictEqual(typedStripped.text, 'const value: number = 1;\n \n');
        strictEqual(typedStripped.removed, 1);
        const typedBytesStripped = stripSourceMappingURLBytes(encoder.encode(typedAnnotation), 'TS', join(projectDir, 'upper.TS'));
        strictEqual(decoder.decode(typedBytesStripped.bytes), 'const value: number = 1;\n \n');
        strictEqual(typedBytesStripped.removed, 1);
        const tsxAnnotation = 'const value: unknown = <div />;\n/*# sourceMappingURL=REMOVE */\n';
        const tsxStripped = stripSourceMappingURL(tsxAnnotation, 'TSX');
        strictEqual(tsxStripped.text, 'const value: unknown = <div />;\n \n');
        strictEqual(tsxStripped.removed, 1);
        const jsxAnnotation = 'const value = <div />;\n//# sourceMappingURL=REMOVE\n';
        const jsxStripped = stripSourceMappingURL(jsxAnnotation, 'JSX');
        strictEqual(jsxStripped.text, 'const value = <div />;\n \n');
        strictEqual(jsxStripped.removed, 1);
        const invalidTypedBytes = new Uint8Array([0xe9, ...encoder.encode('\n//# sourceMappingURL=REMOVE\n')]);
        throws(
            () => stripSourceMappingURLBytes(invalidTypedBytes, 'TS', join(projectDir, 'upper-invalid.TS')),
            /source is not valid UTF-8/,
            'upper-case TypeScript labels must keep UTF-8 validation',
        );

        const utf8Annotated = 'const text = "中文😀";\r\n/*# sourceMappingURL=REMOVE\r\n\u2028\u2029*/console.log(text);\n';
        const utf8Encoded = encoder.encode(utf8Annotated);
        const backing = new Uint8Array(utf8Encoded.byteLength + 2).fill(0xff);
        backing.set(utf8Encoded, 1);
        const utf8Stripped = stripSourceMappingURLBytes(backing.subarray(1, -1), 'ts', join(projectDir, 'utf8.ts'));
        strictEqual(decoder.decode(utf8Stripped.bytes), 'const text = "中文😀";\r\n \r\n\u2028\u2029console.log(text);\n');
        strictEqual(utf8Stripped.removed, 1);
        const lossy = new Uint8Array([...encoder.encode('export default "'), 0xe9, ...encoder.encode('";\n//# sourceMappingURL=REMOVE\n')]);
        const lossyStripped = stripSourceMappingURLBytes(lossy, 'js', join(projectDir, 'lossy.js'));
        strictEqual(decoder.decode(lossyStripped.bytes), 'export default "\ufffd";\n \n');

        writeFileSync(join(projectDir, 'payload.ts'), `export const marker: string = 'HAZARD_SOURCE_OK_';\n`);
        writeFileSync(join(projectDir, 'upper.TS'), `const typed: number = 1;\n//# sourceMappingURL=REMOVE_UPPER\nexport { typed };\n`);
        writeFileSync(join(projectDir, 'entry.ts'), `
import text from './payload.ts' with { type: 'text' };
import { marker } from './payload.ts';
console.log('VIEW', text.includes('HAZARD_SOURCE_OK_'));
console.log('SRC', marker);
const literal = \`A
//# sourceMappingURL=KEEP_LITERAL
/*# sourceMappingURL=KEEP_BLOCK */
B\`;
console.log('LITERAL', JSON.stringify(literal));
function split() { return/*# sourceMappingURL=REMOVE_INLINE */marker; }
console.log('SPLIT', split());
/*# sourceMappingURL=REMOVE_BLOCK
*/console.log('BLOCK');
console.log('DONE');
//# sourceMappingURL=REMOVE_LINE
`.trimStart());

        const packed = await runCno(['pack', 'entry.ts', '-q', '-o', 'h.jspack', '--no-oxc'], projectDir, cacheDir);
        strictEqual(packed.code, 0, packed.output);
        const packPath = join(projectDir, 'h.jspack');
        const packBytes = new Uint8Array(readFileSync(packPath));
        const decoded = decodePack(packBytes);

        const entryEntry = decoded.manifest.modules[decoded.manifest.entry]!;
        strictEqual(entryEntry.payloadKind, PayloadKind.JavaScript);
        strictEqual(entryEntry.artifact, undefined);
        const entrySource = decoder.decode(decoded.blob.subarray(
            entryEntry.source.offset, entryEntry.source.offset + entryEntry.source.length));
        strictEqual(entrySource.includes('REMOVE_'), false, entrySource);
        strictEqual(entrySource.includes('KEEP_LITERAL'), true, entrySource);
        strictEqual(entrySource.includes('KEEP_BLOCK'), true, entrySource);
        const payloadEntries = Object.entries(decoded.manifest.modules)
            .filter(([id]) => id.includes('payload.ts'));
        ok(payloadEntries.length >= 1, 'payload module missing');

        Deno.copyFileSync(packPath, join(runDir, 'h.jspack'));
        const direct = await runCno(['--no-oxc', join(projectDir, 'entry.ts')], projectDir, cacheDir);
        strictEqual(direct.code, 0, direct.output);
        const warm = await runCno([join(runDir, 'h.jspack')], runDir, cacheDir);
        strictEqual(warm.code, 0, warm.output);
        strictEqual(warm.output, direct.output);
        strictEqual(warm.output.includes('VIEW true'), true, warm.output);
        strictEqual(warm.output.includes('SRC HAZARD_SOURCE_OK_'), true, warm.output);
        strictEqual(existsSync(join(cacheDir, 'pack-extract')), false,
            'memory pack load must not create pack-extract');

        // cno pack must not leave a project cts.lock (cache-owned side effect).
        strictEqual(existsSync(join(projectDir, 'cts.lock')), false);

        const malformed = new Uint8Array([
            ...encoder.encode('const value: string = "caf'), 0xe9,
            ...encoder.encode('";\n//# sourceMappingURL=bad.map\n'),
        ]);
        writeFileSync(join(projectDir, 'malformed.ts'), malformed);
        const malformedPack = await runCno(['pack', 'malformed.ts', '-q', '-o', 'malformed.jspack', '--no-oxc'], projectDir, cacheDir);
        strictEqual(malformedPack.code !== 0, true, malformedPack.output);
        strictEqual(malformedPack.output.includes('not valid UTF-8'), true, malformedPack.output);
        strictEqual(existsSync(join(projectDir, 'malformed.jspack')), false);

        const upperPack = await runCno(['pack', 'upper.TS', '-q', '-o', 'upper.jspack', '--no-oxc'], projectDir, cacheDir);
        strictEqual(upperPack.code, 0, upperPack.output);
        const upper = decodePack(new Uint8Array(readFileSync(join(projectDir, 'upper.jspack'))));
        const upperEntry = upper.manifest.modules[upper.manifest.entry]!;
        strictEqual(upperEntry.lang, 'ts');
        const upperSource = decoder.decode(upper.blob.subarray(
            upperEntry.source.offset, upperEntry.source.offset + upperEntry.source.length));
        strictEqual(upperSource.includes('REMOVE_UPPER'), false, upperSource);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
        Deno.removeSync(cacheDir, { recursive: true });
    }
});

Deno.test({
    name: 'pack hazards: incomplete graph fails closed with no artifact',
    timeout: 60000,
}, async () => {
    const projectDir = makePosixTempDir('pack-hazard-incomplete');
    try {
        writeFileSync(join(projectDir, 'entry.ts'), `import './missing-mod.ts';\n`);
        const out = join(projectDir, 'out.jspack');
        const result = await runCno(['pack', 'entry.ts', '-o', 'out.jspack', '--no-oxc'], projectDir);
        strictEqual(result.code !== 0, true, result.output);
        strictEqual(result.output.includes('missing-mod'), true, result.output);
        strictEqual(existsSync(out), false);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
    }
});
