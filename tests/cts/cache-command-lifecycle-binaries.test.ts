import { strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { joinPaths } from '../../cts/src/utils/path.ts';
import { prepareLocalSetupSource, runCacheCommand } from './_cache-command.ts';

const decoder = new TextDecoder();

// A PATH containing only the platform shell must still run `node` through cno's shim.
Deno.test({
    name: 'cache command: lifecycle node scripts work without host node on PATH',
    timeout: 30000,
    async fn() {
        return withPosixTempDir('cache-lifecycle-no-host-node', async root => {
            const cacheDir = joinPaths(root, 'cache');
            const pkgDir = joinPaths(cacheDir, 'npm', 'needs-node@1.0.0');
            const marker = joinPaths(pkgDir, 'ran.txt');
            mkdirSync(pkgDir, { recursive: true });
            // Exercise Node builtins from an actual install.js script.
            writeFileSync(join(pkgDir, 'install.js'), [
                "const fs = require('fs');",
                "const path = require('path');",
                `fs.writeFileSync(path.join(__dirname, 'ran.txt'), 'ok');`,
                '',
            ].join('\n'));
            writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
                name: 'needs-node',
                version: '1.0.0',
                main: 'index.js',
                scripts: { postinstall: 'node install.js' },
            }));
            // es5-ext style: failure then || exit 0 must not bare-spawn exit → 127.
            const softDir = joinPaths(cacheDir, 'npm', 'soft-exit@1.0.0');
            mkdirSync(softDir, { recursive: true });
            writeFileSync(join(softDir, 'index.js'), 'module.exports = 1;\n');
            const softMarker = join(softDir, 'soft-exit-ran.txt');
            writeFileSync(join(softDir, 'record-success.js'), [
                "const fs = require('fs');",
                `fs.writeFileSync(${JSON.stringify(softMarker)}, 'ran');`,
                '',
            ].join('\n'));
            writeFileSync(join(softDir, 'package.json'), JSON.stringify({
                name: 'soft-exit',
                version: '1.0.0',
                main: 'index.js',
                scripts: {
                    postinstall: `node -e "process.exit(1)" || node record-success.js`,
                },
            }));
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                dependencies: { 'needs-node': '1.0.0', 'soft-exit': '1.0.0' },
            }));

            prepareLocalSetupSource(root);
            const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
            const hostBinDir = join(root, 'host-bin');
            mkdirSync(hostBinDir);
            const hostPath = Deno.build.os === 'windows'
                ? join(Deno.env.get('SystemRoot') ?? Deno.env.get('SYSTEMROOT') ?? 'C:\\Windows', 'System32')
                : hostBinDir;
            if (Deno.build.os !== 'windows') symlinkSync('/bin/sh', join(hostBinDir, 'sh'));

            const output = await new Deno.Command(execPath, {
                args: [
                    'cache',
                    '--silent',
                    '--no-oxc',
                    `--cache-dir=${cacheDir}`,
                    `--lock-dir=${root}`,
                ],
                cwd: root,
                env: {
                    CTS_SILENT: 'true',
                    // Keep the platform shell on PATH but omit host node.
                    PATH: hostPath,
                    HOME: root,
                },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);
            strictEqual(output.code, 0, text);
            strictEqual(existsSync(marker), true, text);
            strictEqual(readFileSync(marker, 'utf8'), 'ok');
            strictEqual(existsSync(softMarker), true, text);
            strictEqual(readFileSync(softMarker, 'utf8'), 'ran');
        });
    },
});

// Missing binary: fail closed with argv/ENOENT diagnostic (not a silent bare 127).
Deno.test({
    name: 'cache command: missing lifecycle binary reports diagnostic',
    timeout: 30000,
    async fn() {
        return withPosixTempDir('cache-lifecycle-missing-bin', async root => {
            const cacheDir = joinPaths(root, 'cache');
            const pkgDir = joinPaths(cacheDir, 'npm', 'missing-bin@1.0.0');
            mkdirSync(pkgDir, { recursive: true });
            writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
            writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
                name: 'missing-bin',
                version: '1.0.0',
                main: 'index.js',
                scripts: {
                    install: 'cno-lifecycle-bin-that-does-not-exist-xyz',
                },
            }));
            writeFileSync(join(root, 'package.json'), JSON.stringify({
                dependencies: { 'missing-bin': '1.0.0' },
            }));

            const result = await runCacheCommand(root, cacheDir);
            strictEqual(result.code, 1, result.output);
            // "command not found" is 127 from a POSIX shell; cmd.exe reports 1 for
            // the same condition (measured: cmd.exe /c <missing> => exit 1). The
            // behaviour under test is that the failure is reported with the failing
            // argv rather than swallowed, so accept either platform's code.
            const notFoundCode = Deno.build.os === 'windows' ? '(?:127|1)' : '127';
            strictEqual(
                new RegExp(`command: .*cno-lifecycle-bin-that-does-not-exist-xyz .*\\(exit ${notFoundCode}\\)`, 'i').test(result.output),
                true,
                result.output,
            );
            strictEqual(
                /not found|not recognized as an internal or external command|ENOENT/i.test(result.output),
                true,
                result.output,
            );
        });
    },
});
