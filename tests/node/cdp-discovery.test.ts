import { ok, strictEqual } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { CDP_START_BUDGET_MS, type CdpProcess, sleep, startCdpProcess } from '../_helpers/cdp-process.ts';

const PORT = 9239;
const WS_BUDGET_MS = 15_000;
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

discoveryTest('cdp: /json/version exposes protocol version and webSocketDebuggerUrl', async (target) => {
    const version: any = await target.getJson('/json/version');
    ok(version, '/json/version must respond');
    strictEqual(version?.Browser?.startsWith('cno'), true, `Browser should start with cno, got ${version?.Browser}`);
    ok(typeof version['Protocol-Version'] === 'string', 'Protocol-Version must be a string');
    ok(typeof version['webSocketDebuggerUrl'] === 'string' && version.webSocketDebuggerUrl.startsWith('ws://'),
        'webSocketDebuggerUrl must be a ws:// URL');
});

discoveryTest('cdp: /json lists a page target with a debugger ws URL', async (target) => {
    const list: any[] = await target.getJson('/json');
    ok(Array.isArray(list) && list.length >= 1, '/json must return a non-empty target list');
    // cno advertises Node-style targets (type "node"), not browser pages.
    const entry = list.find((t) => t.type === 'node' || t.type === 'page');
    ok(entry, 'must expose a node/page target');
    ok(typeof entry.webSocketDebuggerUrl === 'string' && entry.webSocketDebuggerUrl.startsWith('ws://'),
        'target must carry a ws debugger URL');
    ok(entry.title !== undefined && entry.id !== undefined, 'target must have title and id');
});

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

    const result = await new Promise<any>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => { ws.close(); reject(new Error(`no Runtime.evaluate reply within ${WS_BUDGET_MS}ms`)); }, WS_BUDGET_MS);
        ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1 + 2' } }));
        });
        ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
            if (msg.id === 1) {
                clearTimeout(timer);
                ws.close();
                resolve(msg.result);
            }
        });
        ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error(`WebSocket to ${wsUrl} failed`));
        });
    });
    ok(result && result.result, 'evaluate must return a result');
    strictEqual(result.result.value, 3, '1 + 2 must evaluate to 3');
});
