import { ok, strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withPosixTempDir } from '../_helpers/temp.ts';

function runSetup(cacheDir: string, cwd: string): Promise<Deno.CommandOutput> {
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    return new Deno.Command(execPath, {
        args: ['setup', `--cache-dir=${cacheDir}`],
        cwd,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
}

function assertOnlyTypeScriptSources(root: string, allowMarker = false): void {
    const visit = (dir: string): void => {
        for (const name of readdirSync(dir)) {
            const file = join(dir, name);
            if (statSync(file).isDirectory()) {
                visit(file);
                continue;
            }
            if (allowMarker && name === '.cno-setup-ready' && file === join(root, name)) continue;
            ok(name.endsWith('.ts'), `setup destination contains non-source payload: ${file}`);
        }
    };
    visit(root);
}

Deno.test('setup: staged command installs local Node and Bun sources without transaction artifacts', () => withPosixTempDir('setup-command', async root => {
    const cacheDir = join(root, 'cache');

    // A staged binary must find the checkout beside its executable even
    // when invoked from an unrelated project directory.
    const output = await runSetup(cacheDir, root);
    const stdout = decodeUtf8(output.stdout);
    const stderr = decodeUtf8(output.stderr);

    strictEqual(output.code, 0, stderr);
    ok(stdout.includes('Node polyfills ready at:'), stdout);
    ok(stdout.includes('Bun polyfills ready at:'), stdout);
    ok(existsSync(join(cacheDir, 'node', 'fs', 'index.ts')));
    ok(existsSync(join(cacheDir, 'bun', 'index.ts')));
    ok(existsSync(join(cacheDir, 'bun', 'sqlite', 'index.ts')));
    ok(existsSync(join(cacheDir, 'utils', 'path.ts')));
    ok(existsSync(join(cacheDir, 'utils', 'websocket-backpressure.ts')));
    const bunWebSocket = readFileSync(join(cacheDir, 'bun', 'serve-websocket.ts'), 'utf8');
    ok(bunWebSocket.includes('../utils/websocket-backpressure'));
    ok(!bunWebSocket.includes('../webapi/websocket'));
    assertOnlyTypeScriptSources(join(cacheDir, 'node'), true);
    assertOnlyTypeScriptSources(join(cacheDir, 'bun'));
    assertOnlyTypeScriptSources(join(cacheDir, 'utils'));
    strictEqual(
        readdirSync(join(cacheDir, 'node')).some(name => name.includes('.tmp-') || name.includes('.old-')),
        false,
    );
}));

Deno.test('setup: staged command does not replace a destination directory', () => withPosixTempDir('setup-directory-target', async root => {
    const cacheDir = join(root, 'cache');
    const destination = join(cacheDir, 'node', 'fs', 'index.ts');

    const initial = await runSetup(cacheDir, Deno.cwd());
    strictEqual(initial.code, 0, decodeUtf8(initial.stderr));

    rmSync(destination);
    mkdirSync(destination);

    const result = await runSetup(cacheDir, Deno.cwd());

    ok(result.code !== 0);
    ok(statSync(destination).isDirectory());
    strictEqual(
        readdirSync(join(cacheDir, 'node', 'fs')).some(name => name.includes('index.ts.old-')),
        false,
    );
}));

Deno.test('setup: rejects junctions in managed cache destinations', () => withPosixTempDir('setup-destination-junction', async root => {
    const outside = join(root, 'outside');

    mkdirSync(outside, { recursive: true });
    for (const [name, prepare] of [
        ['root', (cache: string) => symlinkSync(outside, join(cache, 'node'), 'junction')],
        ['nested', (cache: string) => {
            mkdirSync(join(cache, 'node'), { recursive: true });
            symlinkSync(outside, join(cache, 'node', 'fs'), 'junction');
        }],
    ] as const) {
        const cache = join(root, `cache-${name}`);
        mkdirSync(cache, { recursive: true });
        prepare(cache);
        const result = await runSetup(cache, Deno.cwd());
        ok(result.code !== 0, `${name} junction must be rejected`);
        strictEqual(existsSync(join(outside, 'index.ts')), false);
    }
}));

function fileSymlinkUnavailableReason(): string | undefined {
    const root = Deno.makeTempDirSync({ prefix: 'cno-setup-file-link-probe-' });
    const target = join(root, 'target.txt');
    const link = join(root, 'link.txt');
    try {
        writeFileSync(target, 'target');
        try {
            symlinkSync(target, link, 'file');
            return undefined;
        } catch (error) {
            const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
            if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
                return `file symlink creation is unavailable (${String(code)})`;
            }
            throw error;
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const fileSymlinkUnavailable = fileSymlinkUnavailableReason();
const fileSymlinkTestName = fileSymlinkUnavailable === undefined
    ? 'setup: rejects a file symlink in managed cache destinations'
    : `setup: rejects a file symlink in managed cache destinations (ignored: ${fileSymlinkUnavailable})`;

Deno.test({
    name: fileSymlinkTestName,
    ignore: fileSymlinkUnavailable !== undefined,
    fn: () => withPosixTempDir('setup-file-destination-symlink', async root => {
        const outside = join(root, 'outside');
        const cache = join(root, 'cache');
        mkdirSync(outside, { recursive: true });
        mkdirSync(join(cache, 'node', 'fs'), { recursive: true });
        symlinkSync(join(outside, 'index.ts'), join(cache, 'node', 'fs', 'index.ts'), 'file');

        const result = await runSetup(cache, Deno.cwd());
        ok(result.code !== 0, 'file symlink must be rejected');
        strictEqual(existsSync(join(outside, 'index.ts')), false);
    }),
});

Deno.test('setup: refresh prunes stale managed files and bytecode', () => withPosixTempDir('setup-refresh', async root => {
    const cacheDir = join(root, 'cache');

    const initial = await runSetup(cacheDir, Deno.cwd());
    strictEqual(initial.code, 0, decodeUtf8(initial.stderr));

    const nodeDir = join(cacheDir, 'node');
    const staleNode = join(nodeDir, '__setup_stale__.ts');
    const keptNodeFile = join(nodeDir, '__setup_kept__.txt');
    const retainedBytecode = join(nodeDir, 'fs', 'index.ts.jsc');
    writeFileSync(staleNode, 'stale source');
    writeFileSync(staleNode + '.jsc', 'stale bytecode');
    writeFileSync(staleNode + '.jsc.mt', 'stale metadata');
    writeFileSync(keptNodeFile, 'not managed by setup');
    writeFileSync(retainedBytecode, 'bytecode for unchanged source');

    const httpStore = readdirSync(join(cacheDir, 'npm', '@cnojs')).find(name => name.startsWith('http@'));
    ok(httpStore, 'setup must install the workspace HTTP package');
    const staleHttp = join(cacheDir, 'npm', '@cnojs', httpStore, '__setup_stale__.ts');
    writeFileSync(staleHttp, 'stale source');
    writeFileSync(staleHttp + '.jsc', 'stale bytecode');
    writeFileSync(staleHttp + '.jsc.mt', 'stale metadata');

    const refreshed = await runSetup(cacheDir, Deno.cwd());
    strictEqual(refreshed.code, 0, decodeUtf8(refreshed.stderr));

    for (const path of [staleNode, staleNode + '.jsc', staleNode + '.jsc.mt', staleHttp, staleHttp + '.jsc', staleHttp + '.jsc.mt']) {
        strictEqual(existsSync(path), false, path);
    }
    strictEqual(existsSync(keptNodeFile), true);
    strictEqual(existsSync(retainedBytecode), true, 'unchanged source bytecode should remain cached');
}));

Deno.test('setup: a failed refresh clears completion state so a later setup retries it', () => withPosixTempDir('setup-retry', async root => {
    const cacheDir = join(root, 'cache');
    const nodeSrc = join(root, 'cno', 'src', 'node');
    const bunSrc = join(root, 'cno', 'src', 'bun');
    const utilsSrc = join(root, 'cno', 'src', 'utils');
    const entry = join(root, 'entry.ts');

    mkdirSync(join(nodeSrc, 'fs'), { recursive: true });
    mkdirSync(join(nodeSrc, 'z'), { recursive: true });
    writeFileSync(join(nodeSrc, 'fs', 'index.ts'), 'export const fsReady = true;\n');
    writeFileSync(join(nodeSrc, 'z', 'index.ts'), 'export const zReady = true;\n');
    mkdirSync(join(bunSrc, 'sqlite'), { recursive: true });
    writeFileSync(join(bunSrc, 'index.ts'), 'export default {};\n');
    writeFileSync(join(bunSrc, 'sqlite', 'index.ts'), 'export default class Database {}\n');
    mkdirSync(utilsSrc, { recursive: true });
    writeFileSync(join(utilsSrc, 'path.ts'), 'export {};\n');
    writeFileSync(entry, 'export {};\n');

    const initial = await runSetup(cacheDir, root);
    strictEqual(initial.code, 0, decodeUtf8(initial.stderr));

    const marker = join(cacheDir, 'node', '.cno-setup-ready');
    const blocked = join(cacheDir, 'node', 'z', 'index.ts');
    ok(existsSync(marker));
    rmSync(blocked);
    mkdirSync(blocked);

    const failed = await runSetup(cacheDir, root);
    ok(failed.code !== 0, decodeUtf8(failed.stderr));
    strictEqual(existsSync(marker), false, 'failed setup must not retain a ready marker');
    strictEqual(statSync(join(cacheDir, 'node', 'fs', 'index.ts')).isFile(), true);

    rmSync(blocked, { recursive: true });
    const recovered = await runSetup(cacheDir, root);
    strictEqual(recovered.code, 0, decodeUtf8(recovered.stderr));
    strictEqual(statSync(blocked).isFile(), true, 'ensureNodePolyfills must repair the interrupted setup');
    ok(existsSync(marker));
}));

Deno.test('setup: skips directory symlink loops in a local source tree', () => withPosixTempDir('setup-symlink-loop', async root => {
    const cacheDir = join(root, 'cache');
    const nodeSrc = join(root, 'cno', 'src', 'node');
    const bunSrc = join(root, 'cno', 'src', 'bun');
    const utilsSrc = join(root, 'cno', 'src', 'utils');

    mkdirSync(join(nodeSrc, 'fs'), { recursive: true });
    writeFileSync(join(nodeSrc, 'fs', 'index.ts'), 'export const fsReady = true;\n');
    mkdirSync(join(bunSrc, 'sqlite'), { recursive: true });
    writeFileSync(join(bunSrc, 'index.ts'), 'export default {};\n');
    writeFileSync(join(bunSrc, 'sqlite', 'index.ts'), 'export default class Database {}\n');
    mkdirSync(utilsSrc, { recursive: true });
    writeFileSync(join(utilsSrc, 'path.ts'), 'export {};\n');
    symlinkSync(nodeSrc, join(nodeSrc, 'loop'), 'junction');

    const result = await runSetup(cacheDir, root);
    strictEqual(result.code, 0, decodeUtf8(result.stderr));
    strictEqual(statSync(join(cacheDir, 'node', 'fs', 'index.ts')).isFile(), true);
    strictEqual(existsSync(join(cacheDir, 'node', 'loop')), false);
}));
