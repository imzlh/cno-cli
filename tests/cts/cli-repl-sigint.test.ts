import { strictEqual, ok } from 'node:assert';
import { join } from 'node:path';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'cli stage: REPL Ctrl+C cancels a busy evaluation and continues', timeout: 15000 }, async () => {
    await withTempDir('cli-repl-sigint', async (root) => {
        const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
        const child = new Deno.Command(execPath, {
            args: ['repl'],
            cwd: root,
            stdin: 'piped',
            stdout: 'piped',
            stderr: 'piped',
            env: { CTS_SILENT: 'true', HOME: root, USERPROFILE: root },
        }).spawn();
        const stdoutReader = child.stdout.getReader();
        const stderrReader = child.stderr.getReader();
        let stdout = '';
        let stderr = '';
        const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>, append: (text: string) => void) => {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) return;
                append(decodeUtf8(value));
            }
        };
        const collectStdout = drain(stdoutReader, (text) => stdout += text);
        const collectStderr = drain(stderrReader, (text) => stderr += text);
        const writer = child.stdin.getWriter();
        const waitFor = async (condition: () => boolean) => {
            const deadline = Date.now() + 5000;
            while (!condition()) {
                if (Date.now() >= deadline) throw new Error(`timed out; stdout=${stdout}; stderr=${stderr}`);
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        };

        try {
            await waitFor(() => stdout.includes('cno > '));
            await writer.write(new TextEncoder().encode(
                "console.log('__CTS_REPL_BUSY__'); while (true) {}\n",
            ));
            await waitFor(() => stdout.includes('__CTS_REPL_BUSY__'));
            child.kill('SIGINT');
            await waitFor(() => stdout.includes('\n^C\n') && stdout.split('cno > ').length >= 3);
            await writer.write(new TextEncoder().encode('6 * 7\n.q\n'));
            await writer.close();

            const status = await child.status;
            await Promise.all([collectStdout, collectStderr]);
            strictEqual(status.code, 0, stderr);
            ok(stdout.includes('42'), stdout);
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            await writer.abort().catch(() => {});
            await Promise.allSettled([child.status, collectStdout, collectStderr]);
        }
    });
});
