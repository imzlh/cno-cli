import { deepStrictEqual, notDeepStrictEqual, strictEqual, throws } from 'node:assert';
import { mkdirSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makePosixTempDir } from '../../_helpers/temp.ts';
import { LockStore } from '../../../cts/src/lock.ts';
import { PayloadKind } from '../../../cts/src/model/module.ts';
import { ModuleOperation } from '../../../cts/src/types.ts';
import {
    decodePack,
    encodePack,
    readBlob,
    readSourceBlob,
    type PackManifest,
} from '../../../cts/src/pack/format.ts';

const decoder = new TextDecoder();
const crypto = import.meta.use('crypto');

/** Recompute the header's manifest digest over the manifest bytes as they now
 *  stand, in place. Models a tamperer who knows the format: the digest is stored
 *  inside the container it protects, so anyone who edits the manifest can also
 *  refresh the digest. Used to drive containers PAST the digest gate and onto the
 *  structural checks behind it. */
function refreshManifestDigest(bytes: Uint8Array): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const manifestLength = view.getUint32(6, true);
    const manifestBytes = bytes.subarray(42, 42 + manifestLength);
    bytes.set(new Uint8Array(crypto.sha256(manifestBytes)), 10);
}

function replaceAsciiOnce(bytes: Uint8Array, from: string, to: string): void {
    const needle = new TextEncoder().encode(from);
    const replacement = new TextEncoder().encode(to);
    strictEqual(replacement.byteLength, needle.byteLength);
    outer: for (let i = 0; i <= bytes.byteLength - needle.byteLength; i++) {
        for (let j = 0; j < needle.byteLength; j++) {
            if (bytes[i + j] !== needle[j]) continue outer;
        }
        bytes.set(replacement, i);
        return;
    }
    throw new Error(`Could not find ${from} in encoded pack`);
}

function containsAscii(bytes: Uint8Array, value: string): boolean {
    const needle = new TextEncoder().encode(value);
    outer: for (let i = 0; i <= bytes.byteLength - needle.byteLength; i++) {
        for (let j = 0; j < needle.byteLength; j++) {
            if (bytes[i + j] !== needle[j]) continue outer;
        }
        return true;
    }
    return false;
}

function assertNoPackExtract(cacheDir: string, label: string): void {
    const root = join(cacheDir, 'pack-extract');
    strictEqual(existsSync(root), false, `${label}: pack-extract must not exist under ${cacheDir}`);
}

async function runCno(
    args: string[],
    cwd: string,
    cacheDir?: string,
    extraEnv: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    const env: Record<string, string> = {
        ALL_PROXY: '', HTTPS_PROXY: '', HTTP_PROXY: '',
        all_proxy: '', https_proxy: '', http_proxy: '',
        NO_PROXY: '*', no_proxy: '*',
        ...extraEnv,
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

function writeMixedProject(root: string): void {
    mkdirSync(join(root, 'lib'), { recursive: true });

    writeFileSync(join(root, 'data.json'), JSON.stringify({ greeting: 'hello from json' }));

    writeFileSync(join(root, 'lib', 'inner.cjs'), `module.exports = { prefix: () => 'CJS-Hello' };\n`);

    writeFileSync(join(root, 'lib', 'escaped-require.cjs'), `
const inner = requ\\u0069re('./inner.cjs');
module.exports = { value: inner.prefix() };
`.trimStart());

    writeFileSync(join(root, 'lib', 'greet.cjs'), `
const inner = require('./inner.cjs');
module.exports = { cjsGreet: (name) => \`\${inner.prefix()}, \${name} (via cjs)\` };
`.trimStart());

    writeFileSync(join(root, 'lib', 'esm-helper.ts'), `
import data from '../data.json' with { type: 'json' };
export function esmGreet(name: string): string {
    return \`\${data.greeting}, \${name} (via esm)\`;
}
`.trimStart());

    writeFileSync(join(root, 'lib', 'dynamic-mod.ts'), `export const dynamicMessage = 'hello from dynamic import';\n`);
    writeFileSync(join(root, 'entry.ts'), `
import { esmGreet } from './lib/esm-helper.ts';
import * as greetMod from './lib/greet.cjs';
import dataValue from 'data:text/javascript,export default "DATA_OK"';
import { basename as pathBasename } from 'node:path';
const escapedRequire = require('./lib/escaped-require.cjs');

async function main() {
    console.log(esmGreet('world'));
    console.log(dataValue, pathBasename('/pack/node/path.txt'));
    console.log(escapedRequire.value, 'ESCAPED_REQUIRE_OK');

    const cjsGreet = (greetMod as any).cjsGreet ?? (greetMod as any).default?.cjsGreet;
    console.log(cjsGreet('world'));

    const dyn = await import('./lib/dynamic-mod.ts');
    console.log(dyn.dynamicMessage);

    console.log('DONE');
}

main();
`.trimStart());
}

Deno.test({ name: 'pack command: packs a mixed ESM/CJS/JSON project and runs from a different directory', timeout: 120000 }, async () => {
    const projectDir = makePosixTempDir('pack-project');
    const runDir = makePosixTempDir('pack-rundir');
    try {
        writeMixedProject(projectDir);

        const packResult = await runCno(['pack', 'entry.ts', '-o', 'app.jspack', '--no-oxc'], projectDir);
        strictEqual(packResult.code, 0, packResult.output);
        // pack prints `resolvePath(outPath)`, which is POSIX-form throughout cts.
        // node:path join() emits '\' on win32, so comparing it directly could
        // never match here.
        strictEqual(
            packResult.output.includes(join(projectDir, 'app.jspack').replaceAll('\\', '/')),
            true,
            packResult.output,
        );
        strictEqual(/Packed \d+ modules \([\d.]+[KMG]?B\)/.test(packResult.output), true, packResult.output);
        strictEqual(packResult.output.includes('Size:'), true, packResult.output);
        strictEqual(/workspace\s+[\d.]+[KMG]?B\s+[\d.]+%/.test(packResult.output), true, packResult.output);
        strictEqual(packResult.output.includes('✅'), false, 'pack should print one final module summary');
        strictEqual(existsSync(join(projectDir, 'cts.lock')), false, 'pack must not persist project lock state');

        const secondPack = await runCno(['pack', 'entry.ts', '-q', '-o', 'app-repeat.jspack', '--no-oxc'], projectDir);
        strictEqual(secondPack.code, 0, secondPack.output);
        const firstBytes = new Uint8Array(readFileSync(join(projectDir, 'app.jspack')));
        const secondBytes = new Uint8Array(readFileSync(join(projectDir, 'app-repeat.jspack')));
        deepStrictEqual(secondBytes, firstBytes, 'identical inputs must produce byte-for-byte reproducible packs');
        strictEqual(containsAscii(firstBytes, projectDir), false,
            'the complete artifact must not leak the pack-time project path');

        // Move the .jspack container to a directory with none of the original
        // source files, proving it carries no dependency on the pack-time paths.
        const packedPath = join(projectDir, 'app.jspack');
        const relocatedPath = join(runDir, 'app #container.jspack');
        Deno.copyFileSync(packedPath, relocatedPath);

        const relocatedUrl = pathToFileURL(relocatedPath).href;
        for (const target of [relocatedPath, relocatedUrl, `${relocatedUrl}?view=1#entry`]) {
            const runResult = await runCno([target], runDir);
            strictEqual(runResult.code, 0, runResult.output);
            strictEqual(runResult.output.includes('hello from json, world (via esm)'), true, runResult.output);
            strictEqual(runResult.output.includes('DATA_OK path.txt'), true, runResult.output);
            strictEqual(runResult.output.includes('CJS-Hello ESCAPED_REQUIRE_OK'), true, runResult.output);
            strictEqual(runResult.output.includes('CJS-Hello, world (via cjs)'), true, runResult.output);
            strictEqual(runResult.output.includes('hello from dynamic import'), true, runResult.output);
            strictEqual(runResult.output.includes('DONE'), true, runResult.output);
            strictEqual(runResult.output.includes('ERROR:'), false, runResult.output);
        }

        const decoded = decodePack(new Uint8Array(readFileSync(packedPath)));
        strictEqual(Object.keys(decoded.manifest.modules).some(id => id.startsWith('pack:node/')), false,
            'runtime-provided node modules must not enter the container');
        for (const [id, module] of Object.entries(decoded.manifest.modules)) {
            strictEqual(module.artifact, undefined, `${id}: pack writer must retain source without compiler artifacts`);
            strictEqual(readSourceBlob(decoded, module, id).byteLength, module.source.length);
        }
        const entryId = decoded.manifest.entry;
        const entryModule = decoded.manifest.modules[entryId]!;
        throws(() => readBlob(decoded, entryModule, decoded.manifest.entry), /has no compiler artifact/);
        const incompatibleArtifact = new TextEncoder().encode('incompatible compiler artifact');
        const fallbackBlob = new Uint8Array(decoded.blob.byteLength + incompatibleArtifact.byteLength);
        fallbackBlob.set(decoded.blob);
        fallbackBlob.set(incompatibleArtifact, decoded.blob.byteLength);
        const fallbackManifest = {
            ...decoded.manifest,
            modules: {
                ...decoded.manifest.modules,
                [entryId]: {
                    ...entryModule,
                    artifact: {
                        offset: decoded.blob.byteLength,
                        length: incompatibleArtifact.byteLength,
                        fingerprint: 'incompatible-review-abi',
                    },
                },
            },
            blobLength: fallbackBlob.byteLength,
        };
        const sourceFallbackPath = join(runDir, 'source-fallback.jspack');
        writeFileSync(sourceFallbackPath, encodePack(fallbackManifest, fallbackBlob));
        const fallbackResult = await runCno([sourceFallbackPath], runDir);
        strictEqual(fallbackResult.code, 0, fallbackResult.output);
        strictEqual(fallbackResult.output.includes('hello from json, world (via esm)'), true, fallbackResult.output);
        strictEqual(fallbackResult.output.includes('CJS-Hello, world (via cjs)'), true, fallbackResult.output);
        strictEqual(fallbackResult.output.includes('hello from dynamic import'), true, fallbackResult.output);
        strictEqual(fallbackResult.output.includes('DONE'), true, fallbackResult.output);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: preserves query/hash identities and source import-attribute views', timeout: 120000 }, async () => {
    const projectDir = makePosixTempDir('pack-identities');
    const runDir = makePosixTempDir('pack-identities-run');
    const cacheDir = makePosixTempDir('pack-identities-cache');
    try {
        writeFileSync(join(projectDir, 'counter.ts'), `
const next: number = Number(Reflect.get(globalThis, '__packQueryCount') ?? 0) + 1;
Reflect.set(globalThis, '__packQueryCount', next);
export const value = next;
`.trimStart());
        const counterUrl = pathToFileURL(join(projectDir, 'counter.ts')).href;
        const literalPath = join(projectDir, 'counter.ts#hash.ts');
        const percentPath = join(projectDir, 'percent%20name.ts');
        const spacedPath = join(projectDir, 'percent name.ts');
        writeFileSync(literalPath, 'export const marker = "literal";\n');
        writeFileSync(percentPath, 'export const marker = "percent";\n');
        writeFileSync(spacedPath, 'export const marker = "space";\n');
        writeFileSync(join(projectDir, 'payload.ts'), `export const payloadMarker: string = 'PACK_ATTRIBUTE_SOURCE';\n`);
        writeFileSync(join(projectDir, 'attribute.cjs'), `
module.exports = async function () {
    const { default: text } = await import('./payload.ts', { with: { type: 'text' } });
    return text.includes('PACK_ATTRIBUTE_SOURCE');
};
`.trimStart());
        writeFileSync(join(projectDir, 'entry.ts'), `
import * as query from './counter.ts?query';
import * as queryUrl from ${JSON.stringify(counterUrl + '?query')};
import * as hash from './counter.ts#hash.ts';
import * as hashUrl from ${JSON.stringify(counterUrl + '#hash.ts')};
import * as literal from ${JSON.stringify(literalPath)};
import * as literalUrl from ${JSON.stringify(pathToFileURL(literalPath).href)};
import * as percent from ${JSON.stringify(percentPath)};
import * as percentUrl from ${JSON.stringify(pathToFileURL(percentPath).href)};
import * as spaced from ${JSON.stringify(pathToFileURL(spacedPath).href)};
import { payloadMarker as queryCollision } from './payload.ts#cts-view=text';
import text from './payload.ts' with { type: 'text' };
import bytes from './payload.ts' with { type: 'bytes' };
import cjsAttribute from './attribute.cjs';

console.log('IDENTITIES', query.value, hash.value);
console.log('ALIASES', query === queryUrl && hash === hashUrl &&
    query === await import(${JSON.stringify(counterUrl + '?query')}) &&
    hash === require(${JSON.stringify(counterUrl + '#hash.ts')}));
console.log('LITERAL', literal === literalUrl && literal !== hash && literal.marker === 'literal');
console.log('PERCENT', percent === percentUrl && percent !== spaced && percent.marker === 'percent' && spaced.marker === 'space');
console.log('QUERY_COLLISION', queryCollision);
console.log('ATTR_TEXT', text.includes('PACK_ATTRIBUTE_SOURCE'));
console.log('ATTR_BYTES', new TextDecoder().decode(bytes).includes('PACK_ATTRIBUTE_SOURCE'));
console.log('ATTR_CJS', await cjsAttribute());
`.trimStart());

        const packed = await runCno(['pack', 'entry.ts', '-o', 'nested/out.jspack', '--no-oxc'], projectDir);
        strictEqual(packed.code, 0, packed.output);
        strictEqual(existsSync(join(projectDir, 'nested', 'out.jspack')), true);
        const decoded = decodePack(new Uint8Array(readFileSync(join(projectDir, 'nested', 'out.jspack'))));
        // The pack root is the nearest ancestor project marker, not the entry's
        // directory (the nested-config case below depends on that: it packs
        // ../shared.ts from outside the project dir). So ids carry a leading
        // path segment whenever any marker sits above the temp project — a
        // stray package.json in the OS temp dir is enough. Match on the module
        // basename so this identity assertion does not depend on where the
        // temp dir happens to live.
        const counterEntries = Object.entries(decoded.manifest.modules)
            .filter(([id]) => /(^|\/)counter\.ts([?#]|$)/.test(id))
            .map(([, entry]) => entry);
        strictEqual(counterEntries.length, 2, Object.keys(decoded.manifest.modules).join(','));
        strictEqual(counterEntries[0]!.source.offset, counterEntries[1]!.source.offset,
            'query/hash variants should share original source bytes');
        strictEqual(Object.keys(decoded.manifest.modules).filter(id => /(^|\/)counter\.ts%23hash\.ts$/.test(id)).length, 1);
        Deno.copyFileSync(join(projectDir, 'nested', 'out.jspack'), join(runDir, 'out.jspack'));
        for (const filename of [
            'counter.ts', 'counter.ts#hash.ts', 'percent%20name.ts', 'percent name.ts', 'payload.ts', 'attribute.cjs', 'entry.ts',
        ]) Deno.removeSync(join(projectDir, filename));

        // Run twice from the same container file. Import-attribute modules must
        // stay source-only; load stays memory-only (no pack-extract).
        for (let run = 0; run < 2; run++) {
            const result = await runCno(
                [join(runDir, 'out.jspack')],
                runDir,
                cacheDir,
                run === 1 ? { CTS_DISABLE_CACHE: 'true' } : {},
            );
            strictEqual(result.code, 0, result.output);
            strictEqual(result.output.includes('IDENTITIES 1 2'), true, result.output);
            strictEqual(result.output.includes('ALIASES true'), true, result.output);
            strictEqual(result.output.includes('LITERAL true'), true, result.output);
            strictEqual(result.output.includes('PERCENT true'), true, result.output);
            strictEqual(result.output.includes('QUERY_COLLISION PACK_ATTRIBUTE_SOURCE'), true, result.output);
            strictEqual(result.output.includes('ATTR_TEXT true'), true, result.output);
            strictEqual(result.output.includes('ATTR_BYTES true'), true, result.output);
            strictEqual(result.output.includes('ATTR_CJS true'), true, result.output);
            assertNoPackExtract(cacheDir, `identities run ${run}`);
        }
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
        Deno.removeSync(cacheDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: help and quiet mode are useful and side-effect free', timeout: 60000 }, async () => {
    const projectDir = makePosixTempDir('pack-help-quiet');
    try {
        const help = await runCno(['pack', '--help'], projectDir);
        strictEqual(help.code, 0, help.output);
        strictEqual(help.output.includes('cno pack <entry>'), true, help.output);
        strictEqual(help.output.includes('--cached-only'), true, help.output);

        writeFileSync(join(projectDir, 'entry.ts'), `console.log('quiet pack');\n`);
        const quiet = await runCno(['pack', 'entry.ts', '-q', '-o', 'quiet.jspack', '--no-oxc'], projectDir);
        strictEqual(quiet.code, 0, quiet.output);
        strictEqual(quiet.output, '');
        strictEqual(existsSync(join(projectDir, 'quiet.jspack')), true);
        strictEqual(existsSync(join(projectDir, 'cts.lock')), false);

        writeFileSync(join(projectDir, '--dash.ts'), `console.log('dash entry');\n`);
        const dashEntry = await runCno(['pack', '-q', '-o', 'dash.jspack', '--', '--dash.ts'], projectDir);
        strictEqual(dashEntry.code, 0, dashEntry.output);
        strictEqual(existsSync(join(projectDir, 'dash.jspack')), true);

        const remoteEntry = await runCno([
            'pack', 'data:text/javascript,export%20default%20%22REMOTE_PACK%22', '-q', '--no-oxc',
        ], projectDir);
        strictEqual(remoteEntry.code, 0, remoteEntry.output);
        strictEqual(existsSync(join(projectDir, 'data-module.jspack')), true);

        const lockDir = join(projectDir, 'locks');
        const lockPath = join(lockDir, 'cts.lock');
        const lockedEntry = join(projectDir, 'locked.ts');
        writeFileSync(lockedEntry, `console.log('LOCKED_SOURCE');\n`);
        const lock = new LockStore(lockDir, false);
        try {
            lock.setModule({
                specPath: pathToFileURL(join(projectDir, 'entry.ts')).href,
                localPath: lockedEntry.replaceAll('\\', '/'),
                fileKind: 'source',
            });
        } finally {
            lock.close();
        }
        const original = readFileSync(lockPath);
        const sourceFromPack = (path: string): string => {
            const decoded = decodePack(new Uint8Array(readFileSync(join(projectDir, path))));
            const entry = decoded.manifest.modules[decoded.manifest.entry]!;
            return decoder.decode(readSourceBlob(decoded, entry, decoded.manifest.entry));
        };
        const authoritative = await runCno([
            'pack', 'entry.ts', '-q', '--no-oxc', `--lock-dir=${lockDir}`, '-o', 'locked.jspack',
        ], projectDir);
        strictEqual(authoritative.code, 0, authoritative.output);
        strictEqual(sourceFromPack('locked.jspack').includes('LOCKED_SOURCE'), true);

        const unlocked = await runCno([
            'pack', 'entry.ts', '-q', '--no-oxc', '--no-lock', `--lock-dir=${lockDir}`, '-o', 'unlocked.jspack',
        ], projectDir);
        strictEqual(unlocked.code, 0, unlocked.output);
        strictEqual(unlocked.output, '');
        strictEqual(sourceFromPack('unlocked.jspack').includes('quiet pack'), true);
        deepStrictEqual(readFileSync(lockPath), original);

        const legacy = Buffer.from(original);
        legacy.writeUInt32BE(0, 60);
        writeFileSync(lockPath, legacy);
        const legacyIgnored = await runCno([
            '--no-lock', 'pack', 'entry.ts', '-q', '--no-oxc', `--lock-dir=${lockDir}`, '-o', 'legacy-ignored.jspack',
        ], projectDir);
        strictEqual(legacyIgnored.code, 0, legacyIgnored.output);
        strictEqual(legacyIgnored.output, '');
        strictEqual(sourceFromPack('legacy-ignored.jspack').includes('quiet pack'), true);
        deepStrictEqual(readFileSync(lockPath), legacy);
        strictEqual(existsSync(lockPath + '.bak'), false);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
    }
});

Deno.test({ name: 'pack runtime: concurrent memory loads share no extract dir', timeout: 60000 }, async () => {
    const projectDir = makePosixTempDir('pack-concurrent-project');
    const runDir = makePosixTempDir('pack-concurrent-run');
    try {
        writeFileSync(join(projectDir, 'entry.ts'), `console.log('CONCURRENT_PACK_OK');\n`);
        const packed = await runCno(['pack', 'entry.ts', '-q', '-o', 'app.jspack', '--no-oxc'], projectDir);
        strictEqual(packed.code, 0, packed.output);
        const artifact = join(projectDir, 'app.jspack');
        const cacheDir = join(runDir, 'fresh-cache');
        const results = await Promise.all(Array.from({ length: 4 }, () =>
            runCno([`--cache-dir=${cacheDir}`, artifact], runDir)));
        for (const result of results) {
            strictEqual(result.code, 0, result.output);
            strictEqual(result.output.includes('CONCURRENT_PACK_OK'), true, result.output);
        }
        strictEqual(existsSync(join(cacheDir, 'pack-extract')), false,
            'memory pack load must not create pack-extract');
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: extensionless entries match run language defaults', timeout: 60000 }, async () => {
    const projectDir = makePosixTempDir('pack-extensionless');
    const runDir = makePosixTempDir('pack-extensionless-run');
    try {
        writeFileSync(join(projectDir, 'dep.ts'), `export const value: string = 'EXTENSIONLESS_TS';\n`);
        writeFileSync(join(projectDir, 'script'), `#!/usr/bin/env cno\nimport { value } from './dep.ts';\nconst typed: string = value;\nconsole.log(typed);\n`);

        const packed = await runCno(['pack', 'script', '-o', 'script.jspack', '--no-oxc'], projectDir);
        strictEqual(packed.code, 0, packed.output);
        Deno.copyFileSync(join(projectDir, 'script.jspack'), join(runDir, 'script.jspack'));
        const result = await runCno([join(runDir, 'script.jspack')], runDir);
        strictEqual(result.code, 0, result.output);
        strictEqual(result.output.includes('EXTENSIONLESS_TS'), true, result.output);

        const fallback = decodePack(new Uint8Array(readFileSync(join(projectDir, 'script.jspack'))));
        const scriptEntry = fallback.manifest.modules[fallback.manifest.entry]!;
        strictEqual(scriptEntry.payloadKind, PayloadKind.JavaScript);
        strictEqual(scriptEntry.lang, 'ts');
        strictEqual(scriptEntry.artifact, undefined);
        strictEqual(decoder.decode(readSourceBlob(fallback, scriptEntry)).includes('const typed: string'), true);
        writeFileSync(join(runDir, 'script-fallback.jspack'), encodePack(fallback.manifest, fallback.blob));
        const fallbackResult = await runCno([join(runDir, 'script-fallback.jspack')], runDir);
        strictEqual(fallbackResult.code, 0, fallbackResult.output);
        strictEqual(fallbackResult.output.includes('EXTENSIONLESS_TS'), true, fallbackResult.output);

        writeFileSync(join(projectDir, 'plain'), `console.log('EXTENSIONLESS_JS');\n`);
        const jsPacked = await runCno(['pack', 'plain', '--ext=js', '-o', 'plain.jspack', '--no-oxc'], projectDir);
        strictEqual(jsPacked.code, 0, jsPacked.output);
        const jsContainer = decodePack(new Uint8Array(readFileSync(join(projectDir, 'plain.jspack'))));
        strictEqual(jsContainer.manifest.modules[jsContainer.manifest.entry]!.lang, 'js');
        Deno.copyFileSync(join(projectDir, 'plain.jspack'), join(runDir, 'plain.jspack'));
        const jsResult = await runCno([join(runDir, 'plain.jspack')], runDir);
        strictEqual(jsResult.code, 0, jsResult.output);
        strictEqual(jsResult.output.includes('EXTENSIONLESS_JS'), true, jsResult.output);

        writeFileSync(join(projectDir, 'language.cts'), `
import './language.cts?copy';
import { type Imported } from './effects.js';
export { type Forwarded } from './forwarded.js';
import type { Missing } from './missing-type.js';
export type { Hidden } from './missing-export-type.js';
console.log('CTS_DONE');
//# sourceMappingURL=language.cts.map
`.trimStart());
        writeFileSync(join(projectDir, 'effects.js'), `console.log('CTS_IMPORT');\n`);
        writeFileSync(join(projectDir, 'forwarded.js'), `console.log('CTS_EXPORT');\n`);
        for (const backend of ['oxc', 'sucrase']) {
            const flags = backend === 'sucrase' ? ['--no-oxc'] : [];
            const packed = await runCno(['pack', 'language.cts', '--ext=ts', '-o', `${backend}.jspack`, ...flags], projectDir);
            strictEqual(packed.code, 0, packed.output);
            const container = decodePack(new Uint8Array(readFileSync(join(projectDir, `${backend}.jspack`))));
            const entryModule = container.manifest.modules[container.manifest.entry]!;
            strictEqual(entryModule.lang, 'ts');
            deepStrictEqual(container.manifest.edges[container.manifest.entry]!.map(edge => edge.specifier), [
                './language.cts?copy',
            ]);
            const copyId = container.manifest.edges[container.manifest.entry]![0]!.target;
            const copyModule = container.manifest.modules[copyId]!;
            strictEqual(copyModule.lang, 'cts');
            deepStrictEqual(container.manifest.edges[copyId]!.map(edge => edge.specifier), [
                './language.cts?copy', './effects.js', './forwarded.js',
            ]);
            for (const module of [entryModule, copyModule]) {
                strictEqual(decoder.decode(readSourceBlob(container, module)).includes('sourceMappingURL'), false);
            }
            Deno.copyFileSync(join(projectDir, `${backend}.jspack`), join(runDir, `${backend}.jspack`));
        }
        for (const filename of ['language.cts', 'effects.js', 'forwarded.js']) Deno.removeSync(join(projectDir, filename));
        for (const backend of ['oxc', 'sucrase']) {
            const flags = backend === 'sucrase' ? ['--no-oxc'] : [];
            const result = await runCno(['run', ...flags, join(runDir, `${backend}.jspack`)], runDir);
            strictEqual(result.code, 0, result.output);
            deepStrictEqual(result.output.trim().split(/\r?\n/).filter(line => line.startsWith('CTS_')), [
                'CTS_IMPORT', 'CTS_EXPORT', 'CTS_DONE', 'CTS_DONE',
            ]);
        }
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: preserves source kind and edges for extensionless npm exports', timeout: 120000 }, async () => {
    const projectDir = makePosixTempDir('pack-extensionless-npm');
    const runDir = makePosixTempDir('pack-extensionless-npm-run');
    try {
        const packageDir = join(projectDir, 'node_modules', 'pack-extensionless-npm');
        mkdirSync(packageDir, { recursive: true });
        writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
            name: 'pack-extensionless-npm',
            version: '1.0.0',
            type: 'module',
            exports: './index',
        }));
        writeFileSync(join(packageDir, 'index'), `/*# sourceMappingURL=REMOVE */import { value } from './dep.js'; export { value };\n`);
        writeFileSync(join(packageDir, 'dep.js'), `export const value = 'EXTENSIONLESS_NPM_OK';\n`);
        writeFileSync(join(projectDir, 'entry.ts'), `import { value } from 'pack-extensionless-npm'; console.log(value);\n`);

        const packed = await runCno(['pack', 'entry.ts', '-q', '-o', 'app.jspack', '--no-oxc'], projectDir);
        strictEqual(packed.code, 0, packed.output);

        const decoded = decodePack(new Uint8Array(readFileSync(join(projectDir, 'app.jspack'))));
        const indexId = Object.keys(decoded.manifest.modules).find(
            id => id.includes('pack-extensionless-npm') && id.endsWith('/index'),
        );
        const depId = Object.keys(decoded.manifest.modules).find(
            id => id.includes('pack-extensionless-npm') && id.endsWith('/dep.js'),
        );
        strictEqual(!!indexId, true, `extensionless module missing: ${Object.keys(decoded.manifest.modules).join(',')}`);
        strictEqual(!!depId, true, `extensionless dependency missing: ${Object.keys(decoded.manifest.modules).join(',')}`);
        strictEqual(decoded.manifest.modules[indexId!]?.payloadKind, PayloadKind.JavaScript);
        deepStrictEqual(decoded.manifest.edges[indexId!], [{
            occurrence: 0,
            operation: ModuleOperation.StaticImport,
            specifier: './dep.js',
            attributes: {},
            conditions: ['default', 'import', 'module-sync', 'node', 'node-addons'],
            policyVersion: 1,
            target: depId,
            specifierStart: 23,
            specifierEnd: 33,
        }]);
        const packedSource = decoder.decode(readSourceBlob(decoded, decoded.manifest.modules[indexId!]!, indexId));
        strictEqual(packedSource.startsWith(' import '), true, packedSource);
        strictEqual(packedSource.includes('REMOVE'), false, packedSource);

        Deno.copyFileSync(join(projectDir, 'app.jspack'), join(runDir, 'app.jspack'));
        const result = await runCno([join(runDir, 'app.jspack')], runDir);
        strictEqual(result.code, 0, result.output);
        strictEqual(result.output.includes('EXTENSIONLESS_NPM_OK'), true, result.output);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: loads configuration from a nested entry project', timeout: 60000 }, async () => {
    const outerDir = makePosixTempDir('pack-config-outer');
    const projectDir = join(outerDir, 'project space');
    const runDir = makePosixTempDir('pack-config-run');
    try {
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(join(outerDir, 'deno.json'), JSON.stringify({ imports: { 'configured-dep': './wrong-dep.ts' } }));
        writeFileSync(join(outerDir, 'wrong-dep.ts'), `export const configured = 'CALLER_CONFIG';\n`);
        writeFileSync(join(projectDir, 'deno.json'), JSON.stringify({ imports: { 'configured-dep': './dep.ts' } }));
        writeFileSync(join(projectDir, 'dep.ts'), `export const configured = 'CONFIG_OK';\n`);
        writeFileSync(join(outerDir, 'shared.ts'), `export const shared = 'OUTSIDE_ROOT_OK';\n`);
        writeFileSync(join(projectDir, 'entry.ts'), `
import { configured } from 'configured-dep';
import { shared } from '../shared.ts';
console.log(configured, shared);
`.trimStart());

        const entryPath = join(projectDir, 'entry.ts');
        const entryUrl = pathToFileURL(entryPath).href;
        const targets = ['project space/entry.ts', entryUrl, `${entryUrl}?view=1#entry`];
        const linkedEntry = join(outerDir, 'linked #entry.ts');
        try {
            symlinkSync(entryPath, linkedEntry, 'file');
            targets.push(linkedEntry, `${pathToFileURL(linkedEntry).href}?view=1#entry`);
        } catch (error) {
            if (Deno.build.os !== 'windows') throw error;
        }
        for (const target of targets) {
            const direct = await runCno(['run', '--no-oxc', target], outerDir);
            strictEqual(direct.code, 0, direct.output);
            strictEqual(direct.output.trim(), 'CONFIG_OK OUTSIDE_ROOT_OK');
            const packed = await runCno(['pack', target, '-o', 'configured.jspack', '--no-oxc'], outerDir);
            strictEqual(packed.code, 0, packed.output);
            const decoded = decodePack(new Uint8Array(readFileSync(join(outerDir, 'configured.jspack'))));
            strictEqual(decoded.manifest.entry.endsWith('?view=1#entry'), target.endsWith('?view=1#entry'));
            strictEqual(JSON.stringify(decoded.manifest).includes(outerDir), false, 'manifest leaked the pack-time absolute path');
            Deno.copyFileSync(join(outerDir, 'configured.jspack'), join(runDir, 'configured.jspack'));
            const result = await runCno([join(runDir, 'configured.jspack')], runDir);
            strictEqual(result.code, 0, result.output);
            strictEqual(result.output.trim(), direct.output.trim());
            strictEqual(result.output.includes('CONFIG_OK'), true, result.output);
            strictEqual(result.output.includes('OUTSIDE_ROOT_OK'), true, result.output);
            strictEqual(result.output.includes('CALLER_CONFIG'), false, result.output);
        }
    } finally {
        Deno.removeSync(outerDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: includes local npm CJS packages and nested dependencies', timeout: 120000 }, async () => {
    const projectDir = makePosixTempDir('pack-local-npm');
    const runDir = makePosixTempDir('pack-local-npm-run');
    try {
        const pkgDir = join(projectDir, 'node_modules', 'pack-parent');
        const childDir = join(pkgDir, 'node_modules', 'pack-child');
        mkdirSync(childDir, { recursive: true });
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'pack-parent', version: '1.0.0', main: 'index.cjs',
            dependencies: { 'pack-child': '1.0.0' },
        }));
        writeFileSync(join(pkgDir, 'index.cjs'), `module.exports = require('pack-child') + ':parent';\n`);
        writeFileSync(join(childDir, 'package.json'), JSON.stringify({
            name: 'pack-child', version: '1.0.0', main: 'index.cjs',
        }));
        writeFileSync(join(childDir, 'index.cjs'), `module.exports = 'child';\n`);
        writeFileSync(join(projectDir, 'entry.ts'), `import value from 'pack-parent'; console.log('LOCAL_NPM', value);\n`);

        const packed = await runCno(['pack', 'entry.ts', '-o', 'npm.jspack', '--no-oxc'], projectDir);
        strictEqual(packed.code, 0, packed.output);
        Deno.copyFileSync(join(projectDir, 'npm.jspack'), join(runDir, 'npm.jspack'));
        const result = await runCno([join(runDir, 'npm.jspack')], runDir);
        strictEqual(result.code, 0, result.output);
        strictEqual(result.output.includes('LOCAL_NPM child:parent'), true, result.output);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});

Deno.test({ name: 'pack command: rejects incomplete graphs and invalid CLI output arguments', timeout: 60000 }, async () => {
    const projectDir = makePosixTempDir('pack-invalid-cli');
    try {
        const entry = join(projectDir, 'entry.cjs');
        writeFileSync(entry, `require('./missing.cjs');\n`);

        const missingDep = await runCno(['pack', 'entry.cjs', '-o', 'out.jspack', '--no-oxc'], projectDir);
        strictEqual(missingDep.code !== 0, true, missingDep.output);
        strictEqual(missingDep.output.includes('missing.cjs'), true, missingDep.output);
        strictEqual(existsSync(join(projectDir, 'out.jspack')), false);

        writeFileSync(join(projectDir, 'hidden.ts'), `export const hidden = true;\n`);
        for (const operation of ['import', 'require']) {
            writeFileSync(join(projectDir, 'computed.ts'), `
const name = ['hidden'].join('');
try { ${operation}('./' + name + '.ts'); } catch {}
`.trimStart());
            const computed = await runCno(['pack', 'computed.ts', '-o', 'computed.jspack', '--no-oxc'], projectDir);
            strictEqual(computed.code !== 0, true, computed.output);
            strictEqual(computed.output.includes('cannot include non-literal runtime module request'), true, computed.output);
            strictEqual(existsSync(join(projectDir, 'computed.jspack')), false);
        }

        const missingOut = await runCno(['pack', 'entry.cjs', '-o', '--no-oxc'], projectDir);
        strictEqual(missingOut.code !== 0, true, missingOut.output);
        strictEqual(missingOut.output.includes('requires a file path'), true, missingOut.output);

        const multiple = await runCno(['pack', 'entry.cjs', 'other.cjs'], projectDir);
        strictEqual(multiple.code !== 0, true, multiple.output);
        strictEqual(multiple.output.includes('exactly one entry'), true, multiple.output);

        const overwrite = await runCno(['pack', 'entry.cjs', '-o', 'entry.cjs'], projectDir);
        strictEqual(overwrite.code !== 0, true, overwrite.output);
        strictEqual(overwrite.output.includes('must not overwrite'), true, overwrite.output);
        strictEqual(new TextDecoder().decode(readFileSync(entry)).includes('missing.cjs'), true);

        const protectedEntry = join(projectDir, 'source #1.jspack');
        const protectedSource = 'export const value = 1;\n';
        writeFileSync(protectedEntry, protectedSource);
        const protectedBytes = readFileSync(protectedEntry);
        const fileEntry = pathToFileURL(protectedEntry).href + '?identity=source#entry';
        for (const target of [protectedEntry, fileEntry]) {
            const overwrite = await runCno(['pack', target, '--ext=js', '-o', protectedEntry, '--no-oxc'], projectDir);
            strictEqual(overwrite.code !== 0, true, overwrite.output);
            strictEqual(overwrite.output.includes('must not overwrite'), true, overwrite.output);
            strictEqual(decoder.decode(readFileSync(protectedEntry)), protectedSource);
        }
        const filePacked = await runCno(['pack', fileEntry, '--ext=js', '-o', 'source-copy.jspack', '--no-oxc'], projectDir);
        strictEqual(filePacked.code, 0, filePacked.output);
        strictEqual(existsSync(join(projectDir, 'source-copy.jspack')), true);
        strictEqual(decoder.decode(readFileSync(protectedEntry)), protectedSource);

        const linkedEntry = join(projectDir, 'linked #1.ts');
        let linked = false;
        try {
            symlinkSync(protectedEntry, linkedEntry, 'file');
            linked = true;
        } catch (error) {
            if (Deno.build.os !== 'windows') throw error;
        }
        if (linked) {
            for (const target of [linkedEntry, pathToFileURL(linkedEntry).href + '?identity=linked#entry']) {
                const overwrite = await runCno(['pack', target, '--ext=js', '-o', protectedEntry, '--no-oxc'], projectDir);
                strictEqual(overwrite.code !== 0, true, overwrite.output);
                strictEqual(overwrite.output.includes('must not overwrite'), true, overwrite.output);
                deepStrictEqual(readFileSync(protectedEntry), protectedBytes);
            }
        }

        for (const { directory, importName, outputName } of [
            { directory: 'dependency-output', importName: 'payload.jspack', outputName: 'payload.jspack' },
            { directory: 'linked-dependency', importName: 'linked.jspack', outputName: 'payload.jspack' },
            { directory: 'linked-output', importName: 'payload.jspack', outputName: 'linked.jspack' },
        ]) {
            const dependencyDir = join(projectDir, directory);
            mkdirSync(dependencyDir);
            const payloadPath = join(dependencyDir, 'payload.jspack');
            writeFileSync(payloadPath, 'DEPENDENCY MUST SURVIVE\n');
            const originalBytes = readFileSync(payloadPath);
            if (importName !== 'payload.jspack' || outputName !== 'payload.jspack') {
                try {
                    symlinkSync(payloadPath, join(dependencyDir, 'linked.jspack'), 'file');
                } catch (error) {
                    if (Deno.build.os !== 'windows') throw error;
                    continue;
                }
            }
            writeFileSync(join(dependencyDir, 'entry.ts'),
                `import text from './${importName}' with { type: 'text' };\nconsole.log(text);\n`);
            const overwriteDependency = await runCno(['pack', 'entry.ts', '-o', outputName, '--no-oxc'], dependencyDir);
            strictEqual(overwriteDependency.code !== 0, true, overwriteDependency.output);
            strictEqual(overwriteDependency.output.includes('must not overwrite'), true, overwriteDependency.output);
            for (const name of new Set(['payload.jspack', importName, outputName])) {
                deepStrictEqual(readFileSync(join(dependencyDir, name)), originalBytes, name);
            }
        }

        const wrongExtension = await runCno(['pack', 'entry.cjs', '-o', 'entry.bin'], projectDir);
        strictEqual(wrongExtension.code !== 0, true, wrongExtension.output);
        strictEqual(wrongExtension.output.includes('must end with .jspack'), true, wrongExtension.output);

        // The atomic writer parks an existing destination as `<out>.old-N`. For a
        // directory that park succeeds and the cleanup unlink silently fails, so
        // pack used to report success while displacing the tree and leaving litter.
        const outDir = join(projectDir, 'as-dir.jspack');
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, 'keep.txt'), 'PRECIOUS\n');
        const dirOut = await runCno(['pack', 'entry.cjs', '-o', 'as-dir.jspack'], projectDir);
        strictEqual(dirOut.code !== 0, true, dirOut.output);
        strictEqual(dirOut.output.includes('output path is a directory'), true, dirOut.output);
        strictEqual(existsSync(join(outDir, 'keep.txt')), true, 'directory contents must survive');
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
    }
});

Deno.test({ name: 'pack runtime: validates blob bounds and contains hostile module ids', timeout: 60000 }, async () => {
    const root = makePosixTempDir('pack-hostile');
    const target = join(root, '..', `pack-path-traversal-${Date.now()}.json`);
    try {
        const payload = new TextEncoder().encode('{"safe":true}');
        const hostileId = `pack:/../../../../../../${target.replaceAll('\\', '/').replace(/^\//, '')}`;
        const manifest: PackManifest = {
            entry: hostileId,
            modules: {
                [hostileId]: {
                    payloadKind: PayloadKind.Json,
                    source: { offset: 0, length: payload.byteLength },
                },
            },
            edges: {},
        };
        const hostilePack = join(root, 'hostile.jspack');
        writeFileSync(hostilePack, encodePack(manifest, payload));
        // A container id is an opaque key, never a path, so a traversal id is
        // simply a module name: the entry loads from the blob (exit 0) and
        // nothing is written outside the container. The module id uses forward
        // slashes on both host platforms. The missing target proves traversal did not escape —
        // do not relax it, and do not "fix" the exit code to expect a refusal.
        const hostileResult = await runCno([hostilePack], root);
        strictEqual(hostileResult.code, 0, hostileResult.output);
        strictEqual(existsSync(target), false, 'hostile module id escaped the extraction directory');

        const invalidManifest = structuredClone(manifest);
        invalidManifest.modules[hostileId]!.source.offset = payload.byteLength + 1;
        throws(() => encodePack(invalidManifest, payload), /out of bounds/);

        const invalidMetadata = structuredClone(manifest);
        invalidMetadata.modules[hostileId]!.lang = 'ts';
        throws(() => encodePack(invalidMetadata, payload), /invalid source language/);

        const invalidSpecifier = structuredClone(manifest);
        invalidSpecifier.edges[hostileId] = [{
            occurrence: 0,
            operation: ModuleOperation.StaticImport,
            specifier: 'bad\0specifier',
            attributes: {},
            conditions: ['default', 'import', 'module-sync', 'node', 'node-addons'],
            policyVersion: 1,
            target: hostileId,
        }];
        throws(() => encodePack(invalidSpecifier, payload), /invalid typed edge/);

        // Two containers, because the manifest digest and the bounds check are
        // now separate layers and each must be shown to work on its own.
        //
        // (a) A same-length ASCII edit inside the manifest JSON, digest left
        // stale — the hex-editor case. decodePack must reject it on the digest
        // before it ever parses or bounds-checks.
        const corruptBytes = encodePack(manifest, payload);
        replaceAsciiOnce(corruptBytes, '"offset":0', '"offset":9');
        const corruptPack = join(root, 'corrupt.jspack');
        writeFileSync(corruptPack, corruptBytes);
        const corruptResult = await runCno([corruptPack], root);
        strictEqual(corruptResult.code !== 0, true, corruptResult.output);
        strictEqual(corruptResult.output.includes('manifest digest mismatch'), true, corruptResult.output);

        // (b) The same edit, but with the header digest recomputed the way a
        // tamperer who understands the format would. The digest now agrees, so
        // this reaches the bounds check — which must still refuse it. Without
        // this case, adding the digest would have silently retired the
        // out-of-bounds gate rather than layering on top of it.
        const reDigested = encodePack(manifest, payload);
        replaceAsciiOnce(reDigested, '"offset":0', '"offset":9');
        refreshManifestDigest(reDigested);
        const boundsPack = join(root, 'bounds.jspack');
        writeFileSync(boundsPack, reDigested);
        const boundsResult = await runCno([boundsPack], root);
        strictEqual(boundsResult.code !== 0, true, boundsResult.output);
        strictEqual(boundsResult.output.includes('out of bounds'), true, boundsResult.output);
    } finally {
        try { Deno.removeSync(target); } catch {}
        Deno.removeSync(root, { recursive: true });
    }
});

Deno.test({ name: 'pack command: surfaces workspace compile failures and writes no artifact', timeout: 60000 }, async () => {
    const projectDir = makePosixTempDir('pack-badproject');
    try {
        // A reachable workspace file that cannot be transpiled — the pack must
        // fail loudly instead of silently dropping the module.
        writeFileSync(join(projectDir, 'broken.ts'), `export const x: = ;\n`);
        writeFileSync(join(projectDir, 'entry.ts'), `import { x } from './broken.ts';\nconsole.log(x);\n`);

        const out = join(projectDir, 'app.jspack');
        const packResult = await runCno(['pack', 'entry.ts', '-o', 'app.jspack', '--no-oxc'], projectDir);

        strictEqual(packResult.code !== 0, true, packResult.output);
        strictEqual(packResult.output.includes('broken.ts'), true, packResult.output);
        strictEqual(existsSync(out), false, 'no artifact should be written on compile failure');
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
    }
});

Deno.test({ name: 'pack runtime: memory asset load and atomic pack overwrite', timeout: 120000 }, async () => {
    const projectDir = makePosixTempDir('pack-asset-integrity');
    const runDir = makePosixTempDir('pack-asset-integrity-run');
    const cacheDir = makePosixTempDir('pack-asset-integrity-cache');
    try {
        writeFileSync(join(projectDir, 'marker.json'), JSON.stringify({ tag: 'ASSET_MARKER_OLD_' }));
        writeFileSync(join(projectDir, 'entry.ts'), `
import data from './marker.json' with { type: 'json' };
console.log('ASSET_JSON', data.tag);
`.trimStart());

        const packed = await runCno(['pack', 'entry.ts', '-q', '-o', 'asset.jspack', '--no-oxc'], projectDir);
        strictEqual(packed.code, 0, packed.output);
        const first = new Uint8Array(readFileSync(join(projectDir, 'asset.jspack')));
        writeFileSync(join(projectDir, 'marker.json'), JSON.stringify({ tag: 'ASSET_MARKER_OK__' }));
        const repacked = await runCno(['pack', 'entry.ts', '-q', '-o', 'asset.jspack', '--no-oxc'], projectDir);
        strictEqual(repacked.code, 0, repacked.output);
        const second = new Uint8Array(readFileSync(join(projectDir, 'asset.jspack')));
        notDeepStrictEqual(second, first);

        Deno.copyFileSync(join(projectDir, 'asset.jspack'), join(runDir, 'asset.jspack'));
        const packBytes = new Uint8Array(readFileSync(join(runDir, 'asset.jspack')));
        const decoded = decodePack(packBytes);
        const entry = decoded.manifest.modules[decoded.manifest.entry];
        strictEqual(entry?.payloadKind, PayloadKind.JavaScript);
        const markerId = Object.keys(decoded.manifest.modules).find(id => id.includes('marker.json'));
        strictEqual(!!markerId, true, 'marker module missing from manifest');
        const marker = decoded.manifest.modules[markerId!]!;
        strictEqual(marker.payloadKind, PayloadKind.Json);
        const markerBytes = readSourceBlob(decoded, marker, markerId);
        strictEqual(decoder.decode(markerBytes).includes('ASSET_MARKER_OK__'), true);

        const warm = await runCno([join(runDir, 'asset.jspack')], runDir, cacheDir);
        strictEqual(warm.code, 0, warm.output);
        strictEqual(warm.output.includes('ASSET_JSON ASSET_MARKER_OK__'), true, warm.output);
        assertNoPackExtract(cacheDir, 'asset warm');

        // Tamper the container itself (no extract dir to heal): bad bytes must fail.
        const bad = packBytes.slice();
        replaceAsciiOnce(bad, 'ASSET_MARKER_OK__', 'ASSET_MARKER_BAD_');
        const badPath = join(runDir, 'asset-bad.jspack');
        writeFileSync(badPath, bad);
        const badRun = await runCno([badPath], runDir, cacheDir);
        strictEqual(badRun.code !== 0, true, badRun.output);
        strictEqual(badRun.output.includes('source digest mismatch'), true, badRun.output);
        strictEqual(badRun.output.includes('ASSET_JSON ASSET_MARKER_BAD_'), false, badRun.output);
        strictEqual(badRun.output.includes('ASSET_JSON ASSET_MARKER_OK__'), false, badRun.output);
        assertNoPackExtract(cacheDir, 'asset after container tamper');
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
        Deno.removeSync(cacheDir, { recursive: true });
    }
});

// Minimal WASM: import "./glue.js"."answer" ():i32, export "run" that calls it.
// Any path-like WASM import module must become a pack edge — no library-specific names.
const WASM_GLUE_IMPORT = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x09, 0x02, 0x60, 0x00, 0x01, 0x7f, 0x60,
    0x00, 0x01, 0x7f, 0x02, 0x14, 0x01, 0x09, 0x2e, 0x2f, 0x67, 0x6c, 0x75, 0x65, 0x2e, 0x6a, 0x73,
    0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00, 0x00, 0x03, 0x02, 0x01, 0x01, 0x07, 0x07, 0x01,
    0x03, 0x72, 0x75, 0x6e, 0x00, 0x01, 0x0a, 0x06, 0x01, 0x04, 0x00, 0x10, 0x00, 0x0b,
]);

Deno.test({
    name: 'pack command: records WASM import-module edges for any glue module',
    timeout: 120000,
}, async () => {
    const projectDir = makePosixTempDir('pack-wasm-glue');
    const runDir = makePosixTempDir('pack-wasm-glue-run');
    try {
        writeFileSync(join(projectDir, 'mod.wasm'), WASM_GLUE_IMPORT);
        writeFileSync(join(projectDir, 'glue.js'), `
export function answer() { return 42; }
`.trimStart());
        writeFileSync(join(projectDir, 'entry.ts'), `
import { run } from './mod.wasm';
console.log('WASM_GLUE', run());
`.trimStart());

        const packResult = await runCno(['pack', 'entry.ts', '-o', 'app.jspack', '--no-oxc'], projectDir);
        strictEqual(packResult.code, 0, packResult.output);

        const decoded = decodePack(new Uint8Array(readFileSync(join(projectDir, 'app.jspack'))));
        const wasmId = Object.keys(decoded.manifest.modules).find(id => id.includes('mod.wasm'));
        const glueId = Object.keys(decoded.manifest.modules).find(id => id.includes('glue.js'));
        strictEqual(!!wasmId, true, `wasm module missing: ${Object.keys(decoded.manifest.modules).join(',')}`);
        strictEqual(!!glueId, true, `glue module missing: ${Object.keys(decoded.manifest.modules).join(',')}`);
        strictEqual(decoded.manifest.modules[wasmId!]?.payloadKind, PayloadKind.Wasm);
        deepStrictEqual(decoded.manifest.edges[wasmId!], [{
            occurrence: 0,
            operation: ModuleOperation.StaticImport,
            specifier: './glue.js',
            attributes: {},
            conditions: ['default', 'import', 'module-sync', 'node', 'node-addons'],
            policyVersion: 1,
            target: glueId,
        }]);

        Deno.copyFileSync(join(projectDir, 'app.jspack'), join(runDir, 'app.jspack'));
        const runResult = await runCno([join(runDir, 'app.jspack')], runDir);
        strictEqual(runResult.code, 0, runResult.output);
        strictEqual(runResult.output.includes('WASM_GLUE 42'), true, runResult.output);
    } finally {
        Deno.removeSync(projectDir, { recursive: true });
        Deno.removeSync(runDir, { recursive: true });
    }
});
