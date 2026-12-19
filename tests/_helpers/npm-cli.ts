import { clearTimeout, setTimeout } from 'node:timers';
import { concatBytes, decodeUtf8 } from './bytes';

const DEFAULT_TIMEOUT_MS = 50_000;
const CLEANUP_TIMEOUT_MS = 1_000;
const MAX_FAILURE_OUTPUT_BYTES = 16 * 1024;

function outputTail(chunks: Uint8Array[]): string {
    let total = 0;
    for (const chunk of chunks) total += chunk.byteLength;
    if (total === 0) return '';

    const length = Math.min(total, MAX_FAILURE_OUTPUT_BYTES);
    const tail = new Uint8Array(length);
    let skip = total - length;
    let offset = 0;
    for (const chunk of chunks) {
        if (skip >= chunk.byteLength) {
            skip -= chunk.byteLength;
            continue;
        }
        const start = skip;
        skip = 0;
        const count = Math.min(chunk.byteLength - start, length - offset);
        tail.set(chunk.subarray(start, start + count), offset);
        offset += count;
        if (offset === length) break;
    }
    const prefix = total > length ? `[last ${length} of ${total} bytes]\n` : '';
    return prefix + decodeUtf8(tail);
}

export async function runCno(
    args: string[],
    { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, cacheFlag = false }: { cwd?: string; timeoutMs?: number; cacheFlag?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
    let cacheDir: string | undefined;
    try {
        cacheDir = Deno.env.get('CTS_CACHE_DIR') || undefined;
    } catch {}
    const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
    const command = new Deno.Command(execPath, {
        args: cacheFlag && cacheDir ? [`--cache-dir=${cacheDir}`, ...args] : args,
        cwd,
        stdout: 'piped',
        stderr: 'piped',
        env: cacheDir ? { CTS_CACHE_DIR: cacheDir } : undefined,
    });
    const child = command.spawn();
    const stdoutReader = child.stdout.getReader();
    const stderrReader = child.stderr.getReader();
    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];
    const readAll = async (
        reader: ReadableStreamDefaultReader<Uint8Array>,
        chunks: Uint8Array[],
    ): Promise<Uint8Array[]> => {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return chunks;
            chunks.push(value);
        }
    };
    const completed = Promise.all([child.status, readAll(stdoutReader, stdoutChunks), readAll(stderrReader, stderrChunks)]);
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`cno command timed out after ${timeoutMs}ms`)), timeoutMs);
    });

    try {
        const [status, stdout, stderr] = await Promise.race([completed, timeout]);
        return {
            code: status.code,
            stdout: decodeUtf8(concatBytes(stdout)),
            stderr: decodeUtf8(concatBytes(stderr)),
        };
    } catch (failure) {
        try { child.kill('SIGKILL'); } catch { /* the child may already have exited */ }
        const cleanup = Promise.allSettled([completed]);
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        let drained = false;
        try {
            drained = await Promise.race([
                cleanup.then(() => true),
                new Promise<boolean>(resolve => { cleanupTimer = setTimeout(() => resolve(false), CLEANUP_TIMEOUT_MS); }),
            ]);
        } finally {
            if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
        }
        if (!drained) {
            let cancelTimer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    Promise.allSettled([stdoutReader.cancel(failure), stderrReader.cancel(failure)]),
                    new Promise<void>(resolve => { cancelTimer = setTimeout(resolve, CLEANUP_TIMEOUT_MS); }),
                ]);
            } finally {
                if (cancelTimer !== undefined) clearTimeout(cancelTimer);
            }
        }
        const details = [
            ['stdout', outputTail(stdoutChunks)],
            ['stderr', outputTail(stderrChunks)],
        ].filter(([, output]) => output).map(([name, output]) => `${name}:\n${output}`);
        const message = failure instanceof Error ? failure.message : String(failure);
        throw new Error(details.length ? `${message}\n${details.join('\n')}` : message, { cause: failure });
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        try { stdoutReader.releaseLock(); } catch { /* a cancelled read may still be settling */ }
        try { stderrReader.releaseLock(); } catch { /* a cancelled read may still be settling */ }
    }
}
