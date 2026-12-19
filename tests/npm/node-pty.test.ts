import { ok, strictEqual } from 'node:assert';
import { dirname } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

function apiFrom(mod: Record<string, any>): Record<string, any> {
    return mod.default && typeof mod.default.spawn === 'function' ? mod.default : mod;
}

function packageDir(spec: string): string {
    return dirname(require.resolve(`${spec}/package.json`));
}

interface PtyChild {
    onExit(listener: () => void): { dispose(): void };
    kill(): void;
}

function waitForPtyExit(child: PtyChild, timeoutDiagnostic: () => string): Promise<void> {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        let exitListener: { dispose(): void } | undefined;
        let resolveExited!: () => void;
        const exited = new Promise<void>(resolve => { resolveExited = resolve; });

        const finish = (complete: () => void) => {
            if (settled) return;
            settled = true;
            if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
            if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
            exitListener?.dispose();
            complete();
        };

        exitListener = child.onExit(() => {
            resolveExited();
            if (!timedOut) finish(resolve);
        });

        timeoutTimer = setTimeout(() => {
            timedOut = true;
            const timeout = new Error(timeoutDiagnostic());
            try { child.kill(); } catch { /* the PTY may have exited at the deadline */ }
            cleanupTimer = setTimeout(() => finish(() => reject(timeout)), 1000);
            void exited.then(() => finish(() => reject(timeout)));
        }, 5000);
    });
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

    const shell = Deno.build.os === 'windows' ? 'cmd.exe' : '/bin/sh';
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

    await waitForPtyExit(child, () => `node-pty timed out; output=${JSON.stringify(output)}`);

    strictEqual(stripVTControlCharacters(output).replace(/\r?\n/g, ''), 'cno-node-pty');
});

Deno.test({ name: 'node-pty: writes interactive input through a shell with the default environment', ignore: !nativeAddonAvailable, timeout: 30000 }, async () => {
    if (!nodePtyLoad.api) throw new Error('node-pty addon should be available for this test');
    const api = nodePtyLoad.api;

    const shell = Deno.build.os === 'windows' ? 'cmd.exe' : '/bin/sh';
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

    await waitForPtyExit(child, () => `node-pty interactive timed out; output=${JSON.stringify(output)}`);

    ok(output.includes('got:hello-pty'), output);
});
