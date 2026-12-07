import { clearTimeout, setTimeout } from 'node:timers';
import { decodeUtf8 } from './bytes';

export async function runCno(
    args: string[],
    { cwd, timeoutMs, cacheFlag = false }: { cwd?: string; timeoutMs?: number; cacheFlag?: boolean } = {},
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
    const output = timeoutMs === undefined
        ? await command.output()
        : await (async () => {
            const child = command.spawn();
            const timeoutId = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch {}
            }, timeoutMs);
            try {
                return await child.output();
            } finally {
                clearTimeout(timeoutId);
            }
        })();
    return {
        code: output.code,
        stdout: decodeUtf8(output.stdout),
        stderr: decodeUtf8(output.stderr),
    };
}
