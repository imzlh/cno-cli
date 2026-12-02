import { rejects, strictEqual } from 'node:assert';
import { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint.ts';
import { ChannelRecv } from '../../src/inspector/shared/native.ts';
import { PipeKind, WorkerEvent } from '../../src/inspector/shared/wire.ts';

class FakePipe {
    sent = 0;
    onmessage?: (message: unknown) => void;
    onmessageerror?: (error: Error) => void;
    onclose?: () => void;

    postMessage(): void { this.sent++; }
}

const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

Deno.test('inspector pipe close rejects pending and future calls and detaches listeners', async () => {
    const pipe = new FakePipe();
    const client = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, {
        waitRecv: () => {}, recv: () => null, stop: () => {}, send: () => true,
    } as unknown as CModuleDebug.DebugChannelWorker);
    const pending = rejects(client.call('evaluate', {}), /pipe closed/);

    pipe.onclose!();
    await pending;
    await rejects(client.call('evaluate', {}), /pipe closed/);
    strictEqual(pipe.sent, 1);
    strictEqual(pipe.onmessage, undefined);
    strictEqual(pipe.onmessageerror, undefined);
    strictEqual(pipe.onclose, undefined);
    client.dispose();
});

Deno.test('inspector endpoint closes both transports when the pipe closes', async () => {
    const pipe = new FakePipe();
    const channel = { send: () => true, stop() {} } as unknown as CModuleDebug.DebugChannelWorker;
    const endpoint = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, channel);
    try {
        const running = rejects(endpoint.call('evaluate', { expression: '1' }), /pipe closed/);
        endpoint.setPaused(true);
        const paused = rejects(endpoint.call('evaluate', { expression: '2' }), /pipe closed/);
        pipe.onclose!();
        await Promise.all([running, paused]);
        await rejects(endpoint.call('setBreakpointsActive', { active: true }), /pipe closed/);
        await rejects(endpoint.call('evaluate', { expression: '3' }), /pipe closed/);
    } finally {
        endpoint.dispose();
    }
});

Deno.test('inspector endpoint resume cancels channel calls while pipe calls stay live', async () => {
    const pipe = new FakePipe();
    const channel = {
        send: () => true, waitRecv: () => {}, recv: () => null, stop: () => {},
    } as unknown as CModuleDebug.DebugChannelWorker;
    const endpoint = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, channel);
    try {
        const running = endpoint.call('evaluate', { expression: '1' });
        endpoint.setPaused(true);
        const paused = rejects(endpoint.call('evaluate', { expression: '2' }), /Execution resumed/);
        const lifecycle = endpoint.call('setConnected', { connected: true });
        endpoint.setPaused(false);
        await paused;
        pipe.onmessage!({ kind: PipeKind.RpcRes, id: 1, result: 'running' });
        pipe.onmessage!({ kind: PipeKind.RpcRes, id: 2, result: 'lifecycle' });
        strictEqual(await running, 'running');
        strictEqual(await lifecycle, 'lifecycle');
    } finally {
        endpoint.dispose();
    }
});

Deno.test('inspector endpoint dispose cancels channel polling and rejects requests', async () => {
    let polls = 0;
    let stops = 0;
    const pipe = new FakePipe();
    const channel = {
        send: () => true,
        waitRecv: () => { polls++; },
        recv: () => null,
        stop: () => { stops++; },
    } as unknown as CModuleDebug.DebugChannelWorker;
    const endpoint = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, channel);
    endpoint.setPaused(true);
    const pending = rejects(endpoint.call('evaluate', { expression: '1' }), /inspector pipe closed/);
    endpoint.dispose();
    endpoint.dispose();
    await pending;
    await rejects(endpoint.call('evaluate', { expression: '2' }), /inspector pipe closed/);
    await delay();
    strictEqual(polls, 0);
    strictEqual(stops, 1);
});

Deno.test('inspector endpoint channel receive failure stops polling and settles requests', async () => {
    let polls = 0;
    let stops = 0;
    let received: { event: WorkerEvent; params: unknown } | undefined;
    const pipe = new FakePipe();
    const channel = {
        send: () => true,
        waitRecv: () => { polls++; },
        recv: () => { throw new Error('channel stopped'); },
        stop: () => { stops++; },
    } as unknown as CModuleDebug.DebugChannelWorker;
    const endpoint = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, channel);
    endpoint.onEvent = (event, params) => { received = { event, params }; };
    endpoint.setPaused(true);
    const pending = rejects(endpoint.call('evaluate', { expression: '1' }), /debug channel closed/);
    try {
        await pending;
        await delay();
        strictEqual(polls, 1);
        strictEqual(stops, 1);
        await rejects(endpoint.call('evaluate', { expression: '2' }), /debug channel closed/);
        const payload = { method: 'log' };
        pipe.onmessage!({ kind: PipeKind.Event, method: WorkerEvent.Console, params: payload });
        strictEqual(received?.event, WorkerEvent.Console);
        strictEqual(received?.params, payload);
    } finally {
        endpoint.dispose();
    }
});

Deno.test('inspector endpoint disposal during a channel event does not restart polling', async () => {
    let polls = 0;
    let stops = 0;
    let received = false;
    const pipe = new FakePipe();
    const channel = {
        waitRecv: () => { polls++; },
        stop: () => { stops++; },
        recv: () => {
            if (received) return null;
            received = true;
            return { kind: ChannelRecv.Event, type: WorkerEvent.Resumed, payload: {} };
        },
    } as unknown as CModuleDebug.DebugChannelWorker;
    const endpoint = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, channel);
    endpoint.onEvent = () => endpoint.dispose();
    try {
        await delay();
        strictEqual(received, true);
        strictEqual(polls, 1);
        strictEqual(stops, 1);
        strictEqual(endpoint.onEvent, null);
    } finally {
        endpoint.dispose();
    }
});
