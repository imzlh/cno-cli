import { ok, strictEqual } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { CDP_START_BUDGET_MS, type CdpProcess, sendCdpCommand, sleep, startCdpProcess } from '../_helpers/cdp-process';

const PORT = 9239;
const TEST_TIMEOUT_MS = 60_000;

const TARGET = fileURLToPath(new URL('./targets/cdp-discovery.target.ts', import.meta.url));

function discoveryTest(name: string, run: (target: CdpProcess) => Promise<void>, port = PORT): void {
    Deno.test({ name, timeout: TEST_TIMEOUT_MS }, async () => {
        const target = startCdpProcess(TARGET, port);
        try {
            await run(target);
        } finally {
            await target.stop();
        }
    });
}

discoveryTest('cdp: port 0 advertises the bound port in discovery and DevTools URLs', async (target) => {
    const deadline = Date.now() + CDP_START_BUDGET_MS;
    while (!target.inspectorUrl && Date.now() < deadline) {
        if (target.failure) throw target.failure;
        await sleep(20);
    }
    const wsUrl = target.inspectorUrl;
    ok(wsUrl, 'target must announce its inspector URL');
    const port = Number(new URL(wsUrl).port);
    ok(port > 0 && port <= 65535, `expected a bound port, got ${port}`);
    const list: any[] = await target.getJson('/json', port, deadline);
    strictEqual(list[0]?.webSocketDebuggerUrl, wsUrl);
    strictEqual(new URL(list[0].devtoolsFrontendUrl).searchParams.get('ws'), wsUrl.slice('ws://'.length));
    const version: any = await target.getJson('/json/version', port, deadline);
    strictEqual(version.webSocketDebuggerUrl, wsUrl);
}, 0);

discoveryTest('cdp: WebSocket attach accepts a Runtime.evaluate round-trip', async (target) => {
    const version: any = await target.getJson('/json/version');
    const wsUrl = version?.webSocketDebuggerUrl;
    ok(wsUrl, 'must discover a ws URL');

    const { result } = await sendCdpCommand<{ result?: { value?: unknown } }>(wsUrl, {
        id: 1, method: 'Runtime.evaluate', params: { expression: '1 + 2' },
    });
    ok(result && result.result, 'evaluate must return a result');
    strictEqual(result.result.value, 3, '1 + 2 must evaluate to 3');
});
