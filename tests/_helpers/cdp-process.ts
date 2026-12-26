import { spawn } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';

const HOST = '127.0.0.1';
// Use the running binary, including its native Windows extension.
const CNO = Deno.execPath().replace(/ \(deleted\)$/, '');

// Measured cold starts were ~1.2s for inspect and ~3.2s for inspect-wait.
// Keep this below each test's outer timeout so startup failures remain visible.
export const CDP_START_BUDGET_MS = 30_000;

export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendCdpCommand<Result = unknown>(wsUrl: string, command: Record<string, unknown>) {
    const ws = new WebSocket(wsUrl);
    return new Promise<{ result?: Result; error?: { code: number } }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no reply to ${String(command.method)} within 15000ms`)), 15_000);
        ws.addEventListener('open', () => ws.send(JSON.stringify(command)));
        ws.addEventListener('message', (event) => {
            const reply = JSON.parse(typeof event.data === 'string' ? event.data : '');
            if (reply.id !== command.id) return;
            clearTimeout(timer);
            resolve(reply);
        });
        ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error(`WebSocket to ${wsUrl} failed`));
        });
    }).finally(() => { try { ws.close(); } catch {} });
}

export type CdpProcess = ReturnType<typeof startCdpProcess>;

export function startCdpProcess(script: string, port: number, mode: 'inspect' | 'inspect-wait' = 'inspect') {
    const proc = spawn(CNO, [`--${mode}=${HOST}:${port}`, 'run', script], {
        stdio: ['ignore', mode === 'inspect-wait' || port === 0 ? 'pipe' : 'ignore', 'inherit'],
    });
    let failure: Error | null = null;
    let stopping = false;
    let stdout = '';
    if (port === 0) proc.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    proc.on('error', (error: Error) => {
        failure ??= new Error(`failed to spawn ${CNO}: ${error.message}`);
    });
    proc.on('exit', (code: number | null, signal: string | null) => {
        if (stopping) return;
        failure ??= new Error(
            `inspector target exited before serving (code=${code}, signal=${signal}); see its stderr above`,
        );
    });

    async function getJson(path: string, requestPort = port, deadline = Date.now() + CDP_START_BUDGET_MS) {
        let lastTransportError: unknown = null;
        while (Date.now() < deadline) {
            if (failure) throw failure;
            let response: Response;
            // Retry only transport failures; HTTP and malformed JSON fail immediately.
            try {
                response = await fetch(`http://${HOST}:${requestPort}${path}`);
            } catch (error) {
                lastTransportError = error;
                await sleep(120);
                continue;
            }
            if (response.ok) return await response.json();
            const body = (await response.text()).slice(0, 200);
            throw new Error(
                `GET ${path} -> HTTP ${response.status} ${response.statusText}${body ? ` body=${JSON.stringify(body)}` : ' (empty body)'}`,
            );
        }
        const detail = lastTransportError instanceof Error ? lastTransportError.message : String(lastTransportError);
        throw new Error(`no 2xx from ${path} within ${CDP_START_BUDGET_MS}ms; last transport error: ${detail}`);
    }

    return {
        proc,
        get failure() {
            return failure;
        },
        get inspectorUrl() {
            return /Debugger listening on (ws:\/\/\S+)/.exec(stdout)?.[1];
        },
        getJson,
        async discoverWsUrl(): Promise<string> {
            const deadline = Date.now() + CDP_START_BUDGET_MS;
            let requestPort = port;
            let announcedUrl: string | null = null;
            if (port === 0) {
                while (Date.now() < deadline) {
                    if (failure) throw failure;
                    announcedUrl = this.inspectorUrl;
                    if (announcedUrl) break;
                    await sleep(20);
                }
                if (!announcedUrl) {
                    throw new Error(`inspector did not announce a bound URL within ${CDP_START_BUDGET_MS}ms`);
                }
                requestPort = Number(new URL(announcedUrl).port);
                if (!Number.isSafeInteger(requestPort) || requestPort <= 0 || requestPort > 65535) {
                    throw new Error(`inspector announced an invalid port in ${announcedUrl}`);
                }
            }
            const version = await getJson('/json/version', requestPort, deadline) as { webSocketDebuggerUrl?: string };
            const wsUrl = version.webSocketDebuggerUrl;
            if (!wsUrl) throw new Error('/json/version carried no webSocketDebuggerUrl');
            if (announcedUrl && wsUrl !== announcedUrl) {
                throw new Error(`inspector URL mismatch: announced ${announcedUrl}, discovered ${wsUrl}`);
            }
            return wsUrl;
        },
        async stop(): Promise<void> {
            stopping = true;
            if (proc.pid === undefined) return;
            proc.kill('SIGKILL');
            if (proc.exitCode === null && proc.signalCode === null) {
                await new Promise((resolve) => proc.on('exit', resolve));
            }
        },
    };
}
