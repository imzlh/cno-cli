import { strictEqual, ok } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

interface ReplSession {
    send(input: string): Promise<void>;
    waitFor(condition: (stdout: string) => boolean): Promise<void>;
    interrupt(): void;
    output(): string;
}

async function withRepl(root: string, run: (session: ReplSession) => Promise<void>, entry?: string): Promise<void> {
    const executable = Deno.execPath().replace(/ \(deleted\)$/, '');
    const args = entry === undefined ? ['repl'] : ['run', '--no-lock', entry];
    const usePty = Deno.build.os === 'windows';
    const pty = usePty
        ? await CNO.openpty({
            argv: [executable, ...args],
            cwd: root,
            cols: 100,
            rows: 30,
            env: { CTS_SILENT: 'true', HOME: root, USERPROFILE: root },
        })
        : undefined;
    const child = pty ? undefined : new Deno.Command(executable, {
        args,
        cwd: root,
        stdin: 'piped',
        stdout: 'piped',
        stderr: 'piped',
        env: { CTS_SILENT: 'true', HOME: root, USERPROFILE: root },
    }).spawn();
    let stdout = '';
    let stderr = '';
    let exited = false;
    const status = (pty
        ? pty.wait().then(result => ({ code: result.exitStatus }))
        : child!.status).finally(() => { exited = true; });
    void status.catch(() => {});
    const drain = async (stream: ReadableStream<Uint8Array>, append: (text: string) => void) => {
        const reader = stream.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            const text = decodeUtf8(value);
            append(usePty ? text.replaceAll('\r\n', '\n') : text);
        }
    };
    const collectStdout = drain(pty?.readable ?? child!.stdout, (text) => stdout += text);
    const collectStderr = child ? drain(child.stderr, (text) => stderr += text) : Promise.resolve();
    const writer = (pty?.writable ?? child!.stdin).getWriter();
    const send = (input: string) => writer.write(new TextEncoder().encode(usePty ? input.replaceAll('\n', '\r') : input));
    const waitFor = async (condition: (stdout: string) => boolean) => {
        const deadline = Date.now() + 5000;
        while (!condition(stdout)) {
            if (exited) throw new Error(`REPL exited early; stdout=${stdout}; stderr=${stderr}`);
            if (Date.now() >= deadline) throw new Error(`timed out; stdout=${stdout}; stderr=${stderr}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };
    try {
        await waitFor((output) => output.includes('cno > '));
        await run({
            send,
            waitFor,
            // uv_kill(SIGINT) terminates a Windows child process. A real Ctrl+C
            // is the ETX character delivered through the console input path.
            interrupt: () => {
                if (pty) void writer.write(Uint8Array.of(3));
                else child!.kill('SIGINT');
            },
            output: () => stdout,
        });
        await send('.q\n');
        await waitFor(() => exited);
        await writer.close().catch(() => {});
        const result = await status;
        await Promise.all([collectStdout, collectStderr]);
        strictEqual(result.code, 0, stderr);
    } finally {
        if (pty && !exited) {
            try { pty.kill('SIGKILL'); } catch {}
        } else if (child && child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
        }
        await writer.abort().catch(() => {});
        await Promise.allSettled([status, collectStdout, collectStderr]);
    }
}

Deno.test({ name: 'cli stage: REPL Ctrl+C cancels a busy evaluation and continues', timeout: 15000 }, async () => {
    await withTempDir('cli-repl-sigint', async (root) => {
        await withRepl(root, async ({ send, waitFor, interrupt }) => {
            await send("console.log('__CTS_REPL_BUSY__'); while (true) {}\n");
            await waitFor((output) => output.includes('__CTS_REPL_BUSY__'));
            interrupt();
            await waitFor((output) => output.includes('\n^C\n') && output.split('cno > ').length >= 3);
            await send('6 * 7\n');
            await waitFor((output) => output.includes('\n42\n'));
        });
    });
});

Deno.test({ name: 'cli stage: REPL Ctrl+C cancels source preparation and keeps transforming', timeout: 15000 }, async () => {
    await withTempDir('cli-repl-prepare-sigint', async (root) => {
        const entry = join(root, 'repl.ts');
        const runner = new URL('../../src/commands/repl/runner.ts', import.meta.url).href;
        const transform = new URL('../../cts/src/source/transform.ts', import.meta.url).href;
        await Deno.writeTextFile(entry, `
import { CnoRepl } from ${JSON.stringify(runner)};
import { Transformer } from ${JSON.stringify(transform)};
const console = import.meta.use('console');
const transformer = new Transformer({ sourceMaps: false });
const repl = new CnoRepl({
    transform(code) {
        if (code === '__ctsPrepareBlocked') {
            console.log('__CTS_REPL_PREPARING__');
            while (true) {}
        }
        return transformer.transform(code, '<prepared>.ts');
    },
});
try { await repl.start(); } finally { repl.cleanup(); }
`);
        await withRepl(root, async ({ send, waitFor, interrupt }) => {
            await send('__ctsPrepareBlocked\n');
            await waitFor((output) => output.includes('__CTS_REPL_PREPARING__'));
            interrupt();
            await waitFor((output) => output.includes('\n^C\n') && output.split('cno > ').length >= 3);
            await send('const __ctsPreparedValue: number = 42; __ctsPreparedValue\n');
            await waitFor((output) => output.includes('\n42\n'));
            await send('const __ctsPreparedInvalid: number = ;\n' +
                "console.log('__CTS_REPL_PREPARE_RECOVERED__:' + __ctsPreparedValue)\n");
            await waitFor((output) => output.includes('TransformError') &&
                output.includes('__CTS_REPL_PREPARE_RECOVERED__:42'));
        }, entry);
    });
});

Deno.test({ name: 'cli stage: REPL .load preserves results and cancels suspended modules', timeout: 20000 }, async () => {
    await withTempDir('cli-repl-load-sigint', async (root) => {
        await Deno.mkdir(join(root, 'modules'));
        await Deno.writeTextFile(join(root, 'modules', 'value.ts'), 'export const value: number = 17;\n');
        await Deno.writeTextFile(join(root, 'modules', "loaded's.ts"),
            "import { value } from './value.ts';\n" +
            'globalThis.__ctsLoadValue = value;\nexport const __ctsLoadNamespace = 99;\n');
        await Deno.writeTextFile(join(root, 'blocked.ts'),
            "console.log('__CTS_REPL_LOAD_BUSY__');\n" +
            'await globalThis.__ctsLoadGate;\nglobalThis.__ctsLoadStale++;\n');
        await withRepl(root, async ({ send, waitFor, interrupt, output }) => {
            await send('globalThis.__ctsLoadStale = 0; ' +
                'globalThis.__ctsLoadGate = new Promise(resolve => globalThis.__ctsLoadRelease = resolve); 37\n' +
                ".load modules/loaded's.ts\n" +
                "console.log('__CTS_REPL_LOAD_STATE__:' + _ + ':' + globalThis.__ctsLoadValue)\n");
            await waitFor((text) => text.includes('__CTS_REPL_LOAD_STATE__:37:17'));
            ok(!output().includes('__ctsLoadNamespace'), output());
            const promptCount = output().split('cno > ').length;
            await send('.load blocked.ts\n');
            await waitFor((text) => text.includes('__CTS_REPL_LOAD_BUSY__'));
            interrupt();
            await waitFor((text) => text.includes('\n^C\n') && text.split('cno > ').length > promptCount);
            await send('const __ctsLoadInvalid: number = ;\n' +
                '__ctsLoadRelease(); await new Promise(resolve => setTimeout(resolve, 20)); ' +
                "console.log('__CTS_REPL_LOAD_RECOVERED__:' + __ctsLoadStale + ':' + (6 * 7))\n");
            await waitFor((text) => text.includes('__CTS_REPL_LOAD_RECOVERED__:0:42'));
            ok(output().includes('TransformError'), output());
        });
    });
});
