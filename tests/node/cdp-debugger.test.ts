import { ok, strictEqual } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { startCdpProcess } from '../_helpers/cdp-process.ts';

const PORT = 9240;
const WS_BUDGET_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;

const TARGET = fileURLToPath(new URL('./targets/cdp-discovery.target.ts', import.meta.url));

function sendCommand(wsUrl: string, command: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => {
            ws.close();
            reject(new Error(`no reply to ${String(command.method)} within ${WS_BUDGET_MS}ms`));
        }, WS_BUDGET_MS);
        ws.addEventListener('open', () => ws.send(JSON.stringify(command)));
        ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
            if (msg.id !== command.id) return;
            clearTimeout(timer);
            ws.close();
            resolve(msg);
        });
        ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error(`WebSocket to ${wsUrl} failed`));
        });
    });
}

Deno.test({ name: 'cdp: Debugger rejects invalid breakpoint line numbers', timeout: TEST_TIMEOUT_MS }, async () => {
    const target = startCdpProcess(TARGET, PORT);
    try {
        const wsUrl = await target.discoverWsUrl();
        const reply = await sendCommand(wsUrl, {
            id: 1,
            method: 'Debugger.setBreakpointByUrl',
            params: { url: `file://${TARGET}`, lineNumber: -1 },
        });
        ok(reply.error, 'invalid breakpoint request must return an error');
        strictEqual(reply.error.code, -32602);
    } finally {
        await target.stop();
    }
});

Deno.test({ name: 'cdp: Debugger rejects invalid pause-on-exceptions state', timeout: TEST_TIMEOUT_MS }, async () => {
    const target = startCdpProcess(TARGET, PORT);
    try {
        const wsUrl = await target.discoverWsUrl();
        const reply = await sendCommand(wsUrl, {
            id: 1,
            method: 'Debugger.setPauseOnExceptions',
            params: { state: 'sometimes' },
        });
        ok(reply.error, 'invalid pause-on-exceptions request must return an error');
        strictEqual(reply.error.code, -32602);
    } finally {
        await target.stop();
    }
});
