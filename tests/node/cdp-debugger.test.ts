import { ok, strictEqual } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { sendCdpCommand, startCdpProcess } from '../_helpers/cdp-process';

const PORT = 9240;
const TEST_TIMEOUT_MS = 60_000;

const TARGET = fileURLToPath(new URL('./targets/cdp-discovery.target.ts', import.meta.url));

const invalidCommands = [
    { name: 'breakpoint line numbers', method: 'Debugger.setBreakpointByUrl', params: { url: `file://${TARGET}`, lineNumber: -1 } },
    { name: 'pause-on-exceptions state', method: 'Debugger.setPauseOnExceptions', params: { state: 'sometimes' } },
] as const;

Deno.test({ name: 'cdp: Debugger rejects invalid parameters', timeout: TEST_TIMEOUT_MS }, async () => {
    const target = startCdpProcess(TARGET, PORT);
    try {
        const wsUrl = await target.discoverWsUrl();
        for (const { name, method, params } of invalidCommands) {
            const reply = await sendCdpCommand(wsUrl, { id: 1, method, params });
            ok(reply.error, `invalid ${name} request must return an error`);
            strictEqual(reply.error.code, -32602);
        }
    } finally {
        await target.stop();
    }
});
