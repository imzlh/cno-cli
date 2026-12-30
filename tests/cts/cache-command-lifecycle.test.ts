import { strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { runCacheCommand } from './_cache-command.ts';

Deno.test({ name: 'cache command: retries missing build outputs after lifecycle scripts', timeout: 30000 }, () =>
    withPosixTempDir('cache-lifecycle-native-output', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-output-fixture@1.0.0');
        const buildDir = joinPaths(pkgDir, 'build', 'Release');
        const addon = joinPaths(buildDir, 'native_output.node');
        const generated = joinPaths(buildDir, 'generated.js');
        mkdirSync(buildDir, { recursive: true });
        writeFileSync(join(pkgDir, 'index.js'), `import './build/Release/generated.js';\nmodule.exports = require('./build/Release/native_output.node');\n`);
        writeFileSync(join(pkgDir, 'install.js'), `
            const fs = import.meta.use('fs');
            const engine = import.meta.use('engine');
            fs.writeFile(${JSON.stringify(addon)}, engine.encodeString('node'));
            fs.writeFile(${JSON.stringify(generated)}, engine.encodeString('export const built = true;'));
        `);
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'native-output-fixture',
            version: '1.0.0',
            main: 'index.js',
            scripts: {
                install: 'node install.js',
            },
        }));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'native-output-fixture': '1.0.0' },
        }));

        const result = await runCacheCommand(root, cacheDir);

        strictEqual(result.code, 0, result.output);
        strictEqual(existsSync(addon), true);
        strictEqual(readFileSync(generated, 'utf8'), 'export const built = true;');
    }));

Deno.test({ name: 'cache command: fails when a lifecycle script exits non-zero', timeout: 30000 }, () =>
    withPosixTempDir('cache-lifecycle-fail', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const pkgDir = joinPaths(cacheDir, 'npm', 'native-failure@1.0.0');
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'native-failure',
            version: '1.0.0',
            main: 'index.js',
            scripts: {
                install: `node -e "import.meta.use('os').exit(7)"`,
            },
        }));
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: { 'native-failure': '1.0.0' },
        }));

        const result = await runCacheCommand(root, cacheDir);

        strictEqual(result.code, 1, result.output);
        strictEqual(/install native-failure@1\.0\.0 exited with code 7/.test(result.output), true, result.output);
    }));

Deno.test({ name: 'cache command: runs remaining lifecycle scripts after a failure', timeout: 30000 }, () =>
    withPosixTempDir('cache-lifecycle-multi-fail', async root => {
        const cacheDir = joinPaths(root, 'cache');
        const okDir = joinPaths(cacheDir, 'npm', 'ok-pkg@1.0.0');
        const okMarker = joinPaths(okDir, 'lifecycle-ok.txt');
        for (const [name, code] of [['fail-a', 3], ['ok-pkg', 0], ['fail-b', 9]] as const) {
            const pkgDir = joinPaths(cacheDir, 'npm', `${name}@1.0.0`);
            mkdirSync(pkgDir, { recursive: true });
            writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(pkgDir, 'install.js'), `
                const fs = import.meta.use('fs');
                const engine = import.meta.use('engine');
                ${code === 3 ? `
                    function writeAll(descriptor, bytes) {
                        let written = 0;
                        while (written < bytes.length) {
                            const length = fs.write(descriptor, bytes.subarray(written));
                            if (length <= 0) throw new Error('lifecycle output stopped accepting bytes');
                            written += length;
                        }
                    }
                    const output = engine.encodeString('lifecycle-stdout-discarded' + 'x'.repeat(65536));
                    for (let index = 0; index < 64; index++) writeAll(1, output);
                    const retained = 'x'.repeat(7000) + 'lifecycle-stderr-kept';
                    const stderr = engine.encodeString(retained + 'y'.repeat(8191 - retained.length)
                        + 'é' + 'y'.repeat(131072) + 'lifecycle-stderr-truncated');
                    for (let offset = 0; offset < stderr.length; offset += 127) {
                        writeAll(2, stderr.subarray(offset, offset + 127));
                    }
                ` : ''}
                ${code === 0
                    ? `fs.writeFile(${JSON.stringify(okMarker)}, engine.encodeString('ran'));`
                    : `import.meta.use('os').exit(${code});`}
            `);
            writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
                name,
                version: '1.0.0',
                main: 'index.js',
                scripts: {
                    install: 'node install.js',
                },
            }));
        }
        writeFileSync(join(root, 'package.json'), JSON.stringify({
            dependencies: {
                'fail-a': '1.0.0',
                'ok-pkg': '1.0.0',
                'fail-b': '1.0.0',
            },
        }));

        const result = await runCacheCommand(root, cacheDir);

        strictEqual(result.code, 1, result.output);
        strictEqual(/2 lifecycle script\(s\) failed/.test(result.output), true, result.output);
        strictEqual(/install fail-a@1\.0\.0 exited with code 3/.test(result.output), true, result.output);
        strictEqual(/install fail-b@1\.0\.0 exited with code 9/.test(result.output), true, result.output);
        strictEqual(result.output.includes('lifecycle-stdout-discarded'), false, result.output);
        strictEqual(result.output.includes('lifecycle-stderr-kept'), true, result.output);
        strictEqual(result.output.includes('y'.repeat(64) + '\ufffd'), true, result.output);
        strictEqual(result.output.includes('lifecycle-stderr-truncated'), false, result.output);
        strictEqual(result.output.length < 8192, true, result.output);
        strictEqual(existsSync(okMarker), true, result.output);
        strictEqual(readFileSync(okMarker, 'utf8'), 'ran');
    }));
