import { strictEqual, ok } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

const os = import.meta.use('os');

function stripTerminalEscapes(text: string): string {
    return text
        .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '');
}

interface ReplSession {
    send(input: string): Promise<void>;
    waitFor(condition: (stdout: string) => boolean, phase: string): Promise<void>;
    interrupt(): Promise<void>;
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
            // Keep diagnostic and runtime flags from the parent test process.
            // The explicit env object otherwise hides CNO_DEBUG_SIGNAL_INGRESS
            // from the REPL child on Windows.
            env: { ...os.environ(), CTS_SILENT: 'true', HOME: root, USERPROFILE: root },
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
    let phase = 'starting REPL';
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
    const waitFor = async (condition: (stdout: string) => boolean, nextPhase: string, timeoutMs = 5000) => {
        phase = nextPhase;
        const deadline = Date.now() + timeoutMs;
        while (!condition(stdout)) {
            if (exited) throw new Error(`REPL exited during ${phase}; stdout=${stdout}; stderr=${stderr}`);
            if (Date.now() >= deadline) throw new Error(`timed out during ${phase}; stdout=${stdout}; stderr=${stderr}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };
    let operationFailed = false;
    try {
        await waitFor((output) => usePty
            ? stripTerminalEscapes(output).includes('cno >')
            : output.includes('cno > '), 'initial prompt', entry === undefined ? 5000 : 25000);
        await run({
            send,
            waitFor,
            // uv_kill(SIGINT) terminates a Windows child process. On Windows,
            // send ETX through ConPTY and await delivery; POSIX uses SIGINT.
            interrupt: async () => {
                if (pty) await writer.write(Uint8Array.of(3));
                else child!.kill('SIGINT');
            },
            output: () => stdout,
        });
        phase = 'REPL exit after .q';
        await send('.q\n');
        await waitFor(() => exited, phase);
        await writer.close().catch(() => {});
        const result = await status;
        await Promise.all([collectStdout, collectStderr]);
        strictEqual(result.code, 0, stderr);
    } catch (error) {
        operationFailed = true;
        throw error;
    } finally {
        if (pty && !exited) {
            try { pty.kill('SIGKILL'); } catch {}
        } else if (child && child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch {}
        }
        const cleanup = Promise.allSettled([
            writer.abort(), status, collectStdout, collectStderr,
        ]);
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        const finished = await Promise.race([
            cleanup.then(() => true),
            new Promise<boolean>(resolve => { cleanupTimer = setTimeout(() => resolve(false), 1500); }),
        ]);
        if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
        if (!finished && !operationFailed) {
            throw new Error(`REPL cleanup timed out after ${phase}; stdout=${stdout}; stderr=${stderr}`);
        }
    }
}

Deno.test({ name: 'cli stage: REPL Ctrl+C at the prompt restores input', timeout: 15000 }, async () => {
    await withTempDir('cli-repl-idle-sigint', async (root) => {
        await withRepl(root, async ({ send, waitFor, interrupt, output }) => {
            const beforeInterrupt = output();
            await interrupt();
            await waitFor((text) => text.slice(beforeInterrupt.length).includes('^C'), 'idle Ctrl+C');
            await send('6 * 7\n');
            await waitFor((text) => stripTerminalEscapes(text).includes('42'), 'evaluation after idle Ctrl+C');
        });
    });
});

Deno.test({ name: 'cli stage: REPL Ctrl+C cancels a busy evaluation and continues', timeout: 15000 }, async () => {
    await withTempDir('cli-repl-sigint', async (root) => {
        await withRepl(root, async ({ send, waitFor, interrupt, output }) => {
            // Avoid matching the source echoed by ConPTY before evaluation starts.
            await send("console.log('__CTS_REPL_' + 'BUSY__'); while (true) {}\n");
            await waitFor((output) => output.includes('__CTS_REPL_BUSY__'), 'busy evaluation started');
            await interrupt();
            await waitFor((output) => stripTerminalEscapes(output).includes('^C'), 'busy evaluation cancellation');
            const beforeIdleInterrupt = output();
            await interrupt();
            await waitFor((output) => stripTerminalEscapes(output.slice(beforeIdleInterrupt.length)).includes('^C (again to exit)'),
                'first idle Ctrl+C after busy cancellation');
            await send('6 * 7\n');
            await waitFor((output) => stripTerminalEscapes(output).includes('42'), 'evaluation after interrupt');
        });
    });
});

Deno.test({ name: 'cli stage: REPL Ctrl+C cancels source preparation and keeps transforming', timeout: 35000 }, async () => {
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
            await waitFor((output) => output.includes('__CTS_REPL_PREPARING__'), 'source preparation entered');
            await interrupt();
            await waitFor((output) => stripTerminalEscapes(output).includes('^C'), 'source preparation cancellation');
            await send("const __ctsPreparedValue: number = 42; console.log('__CTS_REPL_PREPARED_' + __ctsPreparedValue + '__'); __ctsPreparedValue\n");
            await waitFor((output) => output.includes('__CTS_REPL_PREPARED_42__'), 'transform after preparation interrupt');
            await send('const __ctsPreparedInvalid: number = ;\n' +
                "console.log('__CTS_REPL_PREPARE_RECOVERED__:' + __ctsPreparedValue)\n");
            await waitFor((output) => output.includes('TransformError') &&
                output.includes('__CTS_REPL_PREPARE_RECOVERED__:42'), 'transform recovery after invalid input');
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
            await waitFor((text) => text.includes('__CTS_REPL_LOAD_STATE__:37:17'), 'loaded module result');
            ok(!output().includes('__ctsLoadNamespace'), output());
            await send('.load blocked.ts\n');
            await waitFor((text) => text.includes('__CTS_REPL_LOAD_BUSY__'), 'suspended .load entered');
            await interrupt();
            await waitFor((text) => stripTerminalEscapes(text).includes('^C'), 'suspended .load cancellation');
            await send('const __ctsLoadInvalid: number = ;\n' +
                '__ctsLoadRelease(); await new Promise(resolve => setTimeout(resolve, 20)); ' +
                "console.log('__CTS_REPL_LOAD_RECOVERED__:' + __ctsLoadStale + ':' + (6 * 7))\n");
            await waitFor((text) => text.includes('__CTS_REPL_LOAD_RECOVERED__:0:42'), 'recovery after cancelling .load');
            ok(output().includes('TransformError'), output());
        });
    });
});
