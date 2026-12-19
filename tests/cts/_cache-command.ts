import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';

function copyPolyfillSource(src: string, dst: string): void {
    mkdirSync(dst, { recursive: true });
    for (const entry of Deno.readDirSync(src)) {
        const srcPath = join(src, entry.name);
        const dstPath = join(dst, entry.name);
        if (entry.isDirectory) copyPolyfillSource(srcPath, dstPath);
        else if (entry.isFile && entry.name.endsWith('.ts')) writeFileSync(dstPath, readFileSync(srcPath));
    }
}

export function prepareLocalSetupSource(root: string): void {
    const sourceRoot = join(root, 'cno', 'src');
    // A test may invoke `cno cache` several times in one project. Its local
    // setup sources are immutable for that test, so copy them only once. Check
    // stable files as well as directories so a partially failed copy retries.
    const markers = ['node/index.ts', 'bun/index.ts', 'utils/env.ts'];
    if (markers.every(marker => existsSync(join(sourceRoot, marker)))) return;
    for (const name of ['node', 'bun', 'utils']) {
        copyPolyfillSource(join(Deno.cwd(), 'cno', 'src', name), join(sourceRoot, name));
    }
}

export function seedCachedPackage(cacheDir: string, name: string, version: string, main = 'index.js'): Promise<string> {
    return writeCachedNpmPackage(cacheDir, name, version, { main }, { [main]: 'module.exports = 1;\n' });
}

export async function runCacheCommand(
    root: string,
    cacheDir: string,
    entries: string[] = [],
    lockDir = root,
    env: Record<string, string> = {},
    flags: string[] = [],
): Promise<{ code: number; output: string }> {
    prepareLocalSetupSource(root);
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    const output = await new Deno.Command(execPath, {
        args: [
            'cache',
            '--silent',
            '--no-oxc',
            `--cache-dir=${cacheDir}`,
            `--lock-dir=${lockDir}`,
            ...flags,
            ...entries,
        ],
        cwd: root,
        env: {
            ALL_PROXY: '',
            HTTPS_PROXY: '',
            HTTP_PROXY: '',
            all_proxy: '',
            https_proxy: '',
            http_proxy: '',
            NO_PROXY: '*',
            no_proxy: '*',
            ...env,
        },
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const decoder = new TextDecoder();
    return {
        code: output.code,
        output: decoder.decode(output.stdout) + decoder.decode(output.stderr),
    };
}
