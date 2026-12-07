import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';

Deno.test({ name: 'bun module: static, dynamic, and CJS views share API identity', timeout: 110000 }, async () => {
    await withTempDir('bun-module-identity', async (root) => {
        const cjs = join(root, 'bun-view.cjs');
        const entry = join(root, 'identity.ts');
        await Deno.writeTextFile(cjs, `
            const bun = require('bun');
            module.exports = {
                first: bun,
                repeat: require('bun'),
            };
        `);
        await Deno.writeTextFile(entry, `
            import Bun, {
                argv, env, main, sleep, file, write, serve, spawn, spawnSync,
                gzipSync, gunzipSync, deflateSync, inflateSync, CryptoHasher,
                SHA1, MD5, MD4, SHA224, SHA256, SHA384, SHA512, SHA512_256, sha,
                Glob, hash, semver,
                randomUUIDv7, escapeHTML, pathToFileURL, fileURLToPath, concatArrayBuffers,
                readableStreamToArrayBuffer, readableStreamToBytes, readableStreamToText,
                readableStreamToJSON,
                sleepSync, ArrayBufferSink, Cookie, CookieMap, readableStreamToArray, readableStreamToBlob, readableStreamToFormData,
                deepEquals, deepMatch, JSONC, JSON5, JSONL, TOML, color, stripANSI, sliceAnsi, stringWidth, wrapAnsi,
                which, nanoseconds, allocUnsafe, indexOfLine, inspect, randomUUIDv5, resolve, resolveSync,
                peek,
            } from 'bun';
            import * as staticNamespace from 'bun';

            const dynamicNamespace = await import('bun');
            const dynamicAgain = await import('bun');
            const cjs = require('./bun-view.cjs');
            console.log('BUN_IDENTITY:' + JSON.stringify({
                global: Bun === globalThis.Bun,
                staticDefaultAbsent: !Object.hasOwn(staticNamespace, 'default'),
                staticNamed: Object.entries({
                    argv, env, main, sleep, file, write, serve, spawn, spawnSync,
                    gzipSync, gunzipSync, deflateSync, inflateSync, CryptoHasher, Glob, hash,
                    SHA1, MD5, MD4, SHA224, SHA256, SHA384, SHA512, SHA512_256, sha,
                    semver, randomUUIDv7, escapeHTML, pathToFileURL, fileURLToPath, concatArrayBuffers,
                    readableStreamToArrayBuffer, readableStreamToBytes, readableStreamToText, readableStreamToJSON,
                    sleepSync, ArrayBufferSink, Cookie, CookieMap,
                    readableStreamToArray, readableStreamToBlob, readableStreamToFormData,
                    deepEquals, deepMatch, JSONC, JSON5, JSONL, TOML,
                    color, stripANSI, sliceAnsi, stringWidth, wrapAnsi,
                    which, nanoseconds, peek, allocUnsafe, indexOfLine, inspect, randomUUIDv5, resolve, resolveSync,
                }).every(([key, value]) => value === Bun[key]),
                inspectCustom: Bun.inspect.custom === Symbol.for('nodejs.util.inspect.custom')
                    && inspect.custom === Bun.inspect.custom
                    && inspect.table === Bun.inspect.table,
                dynamicDefaultAbsent: !Object.hasOwn(dynamicNamespace, 'default'),
                dynamicRepeat: dynamicAgain === dynamicNamespace,
                cjsRepeat: cjs.first === cjs.repeat && cjs.repeat === require('bun'),
                cjsDefaultAbsent: !Object.hasOwn(cjs.repeat, 'default'),
                allExportIdentities: Object.keys(Bun).every((key) =>
                    staticNamespace[key] === Bun[key] && dynamicNamespace[key] === Bun[key]
                    && cjs.repeat[key] === Bun[key]),
                globalKeys: Object.keys(Bun).sort(),
                staticKeys: Object.keys(staticNamespace).sort(),
                dynamicKeys: Object.keys(dynamicNamespace).sort(),
                cjsKeys: Object.keys(cjs.repeat).sort(),
            }));
        `);

        const cacheDir = join(root, 'cache');
        prepareCache(cacheDir);
        const result = await runCno([
            'run',
            '--cached-only',
            '--no-http',
            '--no-jsr',
            `--cache-dir=${cacheDir}`,
            '--no-lock',
            '--no-node',
            '--no-oxc',
            entry,
        ], root, cacheDir);
        strictEqual(result.code, 0, outputOf(result));
        const probe = jsonLine(result, 'BUN_IDENTITY:');
        for (const key of [
            'global', 'staticDefaultAbsent', 'staticNamed', 'dynamicDefaultAbsent',
            'dynamicRepeat', 'inspectCustom', 'cjsRepeat', 'cjsDefaultAbsent', 'allExportIdentities',
        ]) strictEqual(probe[key], true, key);

        const keys = [
            'ArrayBufferSink', 'Cookie', 'CookieMap', 'CryptoHasher', 'SHA1', 'MD5', 'MD4', 'SHA224', 'SHA256', 'SHA384', 'SHA512', 'SHA512_256', 'sha',
            'Glob', 'argv', 'concatArrayBuffers', 'deflateSync', 'env', 'escapeHTML',
            'file', 'fileURLToPath', 'gunzipSync', 'gzipSync', 'hash', 'inflateSync', 'main',
            'pathToFileURL', 'randomUUIDv5', 'randomUUIDv7', 'readableStreamToArray', 'readableStreamToArrayBuffer', 'readableStreamToBlob', 'readableStreamToBytes',
            'readableStreamToFormData', 'readableStreamToJSON', 'readableStreamToText', 'semver', 'serve', 'sleep', 'spawn',
            'spawnSync', 'write', 'sleepSync', 'deepEquals', 'deepMatch', 'JSONC', 'JSON5', 'JSONL', 'TOML', 'color', 'stripANSI', 'sliceAnsi', 'stringWidth', 'wrapAnsi',
            'which', 'nanoseconds', 'allocUnsafe', 'indexOfLine', 'inspect', 'resolve', 'resolveSync',
            'peek',
        ];
        const globalKeys = probe.globalKeys as string[];
        for (const key of keys) ok(globalKeys.includes(key), `missing Bun.${key}`);
        deepStrictEqual(probe.cjsKeys, globalKeys);
        deepStrictEqual(probe.staticKeys, globalKeys);
        deepStrictEqual(probe.dynamicKeys, globalKeys);

        let npmCacheExists = false;
        try {
            npmCacheExists = Deno.statSync(join(cacheDir, 'npm')).isDirectory;
        } catch {
            // An offline bare builtin should not create an npm fallback cache.
        }
        strictEqual(npmCacheExists, false);
    });
});
