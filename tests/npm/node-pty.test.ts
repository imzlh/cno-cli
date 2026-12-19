import { ok, strictEqual } from 'node:assert';
import { dirname } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

function apiFrom(mod: Record<string, any>): Record<string, any> {
    return mod.default && typeof mod.default.spawn === 'function' ? mod.default : mod;
}

function packageDir(spec: string): string {
    return dirname(require.resolve(`${spec}/package.json`));
}

type NodePtyLoad = { api: Record<string, any>; error?: never } | { api?: never; error: unknown };
const nodePtyLoad: NodePtyLoad = await import('npm:node-pty').then(
    mod => ({ api: apiFrom(mod) }),
    error => ({ error }),
);
const nativeAddonAvailable = nodePtyLoad.api !== undefined;

function assertExpectedMissingAddon(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const normalizedMessage = message.replaceAll('\\', '/');
    const root = packageDir('node-pty').replaceAll('\\', '/');
    ok(normalizedMessage.includes('Failed to load native module: pty.node'), message);
    ok(normalizedMessage.includes(`${root}/lib/utils.js`), message);
    ok(normalizedMessage.includes('build/Release'), message);
    ok(normalizedMessage.includes('prebuilds/'), message);
}

Deno.test({
    name: 'node-pty: reports the expected missing native addon diagnostics',
    ignore: nativeAddonAvailable,
    fn: () => {
        if (nodePtyLoad.api !== undefined) throw new Error('node-pty loaded despite the missing-addon test being enabled');
        assertExpectedMissingAddon(nodePtyLoad.error);
    },
});

Deno.test({ name: 'node-pty: runs shell with the default environment', ignore: !nativeAddonAvailable, timeout: 30000 }, async () => {
    if (!nodePtyLoad.api) throw new Error('node-pty addon should be available for this test');
    const api = nodePtyLoad.api;

    const shell = Deno.build.os === 'windows' ? 'cmd.exe' : 'sh';
    const args = Deno.build.os === 'windows'
        ? ['/d', '/s', '/c', 'echo cno-node-pty']
        : ['-lc', 'printf cno-node-pty'];

    const child = api.spawn(shell, args, {
        name: 'xterm-color',
        cols: 80,
        rows: 24,
        cwd: Deno.cwd(),
    });

    let output = '';
    child.onData((data: string) => {
        output += data;
    });

    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`node-pty timed out; output=${JSON.stringify(output)}`));
        }, 5000);
        child.onExit(() => {
            clearTimeout(timer);
            resolve();
        });
    });

    strictEqual(stripVTControlCharacters(output).replace(/\r?\n/g, ''), 'cno-node-pty');
});

Deno.test({ name: 'node-pty: writes interactive input through a shell with the default environment', ignore: !nativeAddonAvailable, timeout: 30000 }, async () => {
    if (!nodePtyLoad.api) throw new Error('node-pty addon should be available for this test');
    const api = nodePtyLoad.api;

    const shell = Deno.build.os === 'windows' ? 'cmd.exe' : 'sh';
    const args = Deno.build.os === 'windows'
        ? ['/d', '/s', '/c', 'set /p line=&call echo got:%line%']
        : ['-lc', 'IFS= read line; printf "got:%s" "$line"'];

    const child = api.spawn(shell, args, {
        name: 'xterm-color',
        cols: 80,
        rows: 24,
        cwd: Deno.cwd(),
    });

    let output = '';
    child.onData((data: string) => {
        output += data;
    });
    child.write('hello-pty\r');

    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`node-pty interactive timed out; output=${JSON.stringify(output)}`));
        }, 5000);
        child.onExit(() => {
            clearTimeout(timer);
            resolve();
        });
    });

    ok(output.includes('got:hello-pty'), output);
});
