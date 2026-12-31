import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { Serializer } from '../../src/inspector/main/remote-object.ts';
import { MainEndpoint } from '../../src/inspector/transport/main-endpoint.ts';
import { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint.ts';
import { CDPError, CdpErrorCode } from '../../src/inspector/shared/errors.ts';
import { ChannelRecv, Step } from '../../src/inspector/shared/native.ts';
import { PipeKind, WorkerEvent, type PipeMsg } from '../../src/inspector/shared/wire.ts';

const debug = import.meta.use('debug');

class FakePipe {
    peer: FakePipe | null = null;
    sent: unknown[] = [];
    rejectResults = false;
    rejectErrors = false;
    onmessage: ((msg: unknown) => void) | null = null;
    onmessageerror: ((err: unknown) => void) | null = null;

    postMessage(message: unknown): void {
        if (this.rejectResults && message && typeof message === 'object' && Reflect.has(message, 'result')) {
            throw new Error('result is not cloneable');
        }
        if (this.rejectErrors && message && typeof message === 'object' && Reflect.has(message, 'error')) {
            const error = Reflect.get(message, 'error');
            if (error && typeof error === 'object' && Reflect.has(error, 'data')) throw new Error('error data is not cloneable');
        }
        this.sent.push(message);
        queueMicrotask(() => this.peer?.onmessage?.(message));
    }
}

function pipePair(): [FakePipe, FakePipe] {
    const a = new FakePipe();
    const b = new FakePipe();
    a.peer = b;
    b.peer = a;
    return [a, b];
}

function fakeWorkerChannel(): CModuleDebug.DebugChannelWorker {
    return { waitRecv: () => {}, recv: () => null, stop: () => {}, send: () => true } as unknown as CModuleDebug.DebugChannelWorker;
}

function fakeMainChannel(): CModuleDebug.DebugChannelMain {
    return { notify: () => true, reply: () => true, waitRequest: () => ({ kind: debug.REQ_RESUME, step: Step.None }) } as unknown as CModuleDebug.DebugChannelMain;
}

Deno.test('inspector pipe rpc: client calls server handlers and resolves replies', async () => {
    const [workerPipe, mainPipe] = pipePair();
    const client = new WorkerEndpoint(workerPipe as unknown as CModuleWorker.MessagePipe, fakeWorkerChannel());
    const server = new MainEndpoint(mainPipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());
    server.registerMany({ evaluate: (params) => ({ method: 'evaluate', params }) });

    const result = await client.call('evaluate', { expression: '1 + 1' } as any);
    deepStrictEqual(result, {
        method: 'evaluate',
        params: { expression: '1 + 1' },
    });
    strictEqual((workerPipe.sent[0] as PipeMsg).kind, PipeKind.RpcReq);
    strictEqual((mainPipe.sent[0] as PipeMsg).kind, PipeKind.RpcRes);
    client.dispose();
});

Deno.test('inspector pipe rpc: server errors reject pending client calls', async () => {
    const [workerPipe, mainPipe] = pipePair();
    const client = new WorkerEndpoint(workerPipe as unknown as CModuleWorker.MessagePipe, fakeWorkerChannel());
    const server = new MainEndpoint(mainPipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());
    server.registerMany({ evaluate: () => { throw new Error('handler failed'); } });

    await rejects(async () => client.call('evaluate', {} as any), { message: 'handler failed' });
    client.dispose();
});

Deno.test('inspector pipe rpc: CDP errors preserve code and data', async () => {
    const [workerPipe, mainPipe] = pipePair();
    const client = new WorkerEndpoint(workerPipe as unknown as CModuleWorker.MessagePipe, fakeWorkerChannel());
    const server = new MainEndpoint(mainPipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());
    server.registerMany({ evaluate: () => { throw new CDPError(CdpErrorCode.InvalidParams, 'bad params', { field: 'x' }); } });

    await rejects(async () => client.call('evaluate', {} as any), (error: unknown) => {
        return error instanceof CDPError && error.code === CdpErrorCode.InvalidParams
            && error.message === 'bad params' && error.data && typeof error.data === 'object'
            && Reflect.get(error.data, 'field') === 'x';
    });
    client.dispose();
});

Deno.test('inspector pipe rpc: non-transferable CDP error data falls back to code and message', async () => {
    const pipe = new FakePipe();
    pipe.rejectErrors = true;
    const server = new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());
    server.registerMany({ evaluate: () => { throw new CDPError(CdpErrorCode.InternalError, 'broken', { callback: () => {} }); } });

    const response = pipe.onmessage!({ kind: PipeKind.RpcReq, id: 1, method: 'evaluate', params: {} });
    await response;
    deepStrictEqual(pipe.sent, [{
        kind: PipeKind.RpcRes,
        id: 1,
        error: { code: CdpErrorCode.InternalError, message: 'broken' },
    }]);
});

Deno.test('inspector pipe rpc: server rejects unknown methods before dispatch', async () => {
    const [workerPipe, mainPipe] = pipePair();
    const server = new MainEndpoint(mainPipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());
    let calls = 0;
    server.registerMany({ evaluate: () => { calls++; } });
    const response = new Promise<unknown>((resolve) => {
        workerPipe.onmessage = resolve;
    });

    workerPipe.postMessage({ kind: PipeKind.RpcReq, id: 1, method: 'unknown', params: {} });

    deepStrictEqual(await response, {
        kind: PipeKind.RpcRes,
        id: 1,
        error: 'unknown rpc method: unknown',
    });
    strictEqual(calls, 0);
});

Deno.test('inspector pipe rpc: events flow from server to client listener', async () => {
    const [workerPipe, mainPipe] = pipePair();
    const client = new WorkerEndpoint(workerPipe as unknown as CModuleWorker.MessagePipe, fakeWorkerChannel());
    const server = new MainEndpoint(mainPipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());

    const seen = new Promise<{ event: WorkerEvent; params: unknown }>((resolve) => {
        client.onEvent = (event, params) => resolve({ event, params });
    });
    server.emit(WorkerEvent.ScriptParsed, { url: 'file:///tmp/main.ts' });

    deepStrictEqual(await seen, {
        event: WorkerEvent.ScriptParsed,
        params: { url: 'file:///tmp/main.ts' },
    });
    client.dispose();
});

Deno.test('inspector pipe rpc: replies remain asynchronous and report non-transferable results', async () => {
    const pipe = new FakePipe();
    pipe.rejectResults = true;
    const server = new MainEndpoint(pipe as unknown as CModuleWorker.MessagePipe, fakeMainChannel());
    server.registerMany({ evaluate: () => ({ function: () => {} }) });
    const response = pipe.onmessage!({ kind: PipeKind.RpcReq, id: 1, method: 'evaluate', params: {} });
    strictEqual(pipe.sent.length, 0);
    await response;
    deepStrictEqual(pipe.sent, [{ kind: PipeKind.RpcRes, id: 1, error: 'rpc result for evaluate is not transferable' }]);
});

Deno.test('inspector channel rpc: invalid methods and asynchronous handlers reply before resume', () => {
    const requests = [
        { kind: debug.REQ_INSPECT, id: 1, method: 'evaluate', params: null },
        { kind: debug.REQ_INSPECT, id: 2, method: 'unknown', params: {} },
        { kind: debug.REQ_INSPECT, id: 3, method: 'evaluate', params: { expression: 'async' } },
        { kind: debug.REQ_RESUME, step: Step.Into },
    ];
    const replies: unknown[] = [];
    const channel = {
        waitRequest: () => requests.shift()!,
        reply: (id: number, response: unknown) => { replies.push({ id, response }); return true; },
    } as unknown as CModuleDebug.DebugChannelMain;
    const server = new MainEndpoint(new FakePipe() as unknown as CModuleWorker.MessagePipe, channel);
    server.registerMany({ evaluate: (params) => params.expression === 'async' ? Promise.resolve({}) : params });
    strictEqual(server.serviceWhilePaused(), Step.Into);
    deepStrictEqual(replies, [
        { id: 1, response: { result: {} } },
        { id: 2, response: { error: 'invalid inspect request' } },
        { id: 3, response: { error: 'rpc method evaluate returned a Promise during pause (must be synchronous)' } },
    ]);
});

Deno.test('inspector channel rpc: CDP errors preserve code and data', () => {
    const requests = [
        { kind: debug.REQ_INSPECT, id: 1, method: 'evaluate', params: {} },
        { kind: debug.REQ_RESUME, step: Step.None },
    ];
    const replies: unknown[] = [];
    const channel = {
        waitRequest: () => requests.shift()!,
        reply: (id: number, response: unknown) => { replies.push({ id, response }); return true; },
    } as unknown as CModuleDebug.DebugChannelMain;
    const server = new MainEndpoint(new FakePipe() as unknown as CModuleWorker.MessagePipe, channel);
    server.registerMany({ evaluate: () => { throw new CDPError(CdpErrorCode.InvalidParams, 'bad params', { field: 'x' }); } });

    strictEqual(server.serviceWhilePaused(), Step.None);
    deepStrictEqual(replies, [{
        id: 1,
        response: { error: { code: CdpErrorCode.InvalidParams, message: 'bad params', data: { field: 'x' } } },
    }]);
});

Deno.test('inspector channel rpc: worker decodes CDP errors', async () => {
    let received = false;
    const pipe = new FakePipe();
    const channel = {
        send: () => true,
        waitRecv: () => {},
        recv: () => {
            if (received) return null;
            received = true;
            return {
                kind: ChannelRecv.Reply,
                id: 1,
                payload: { error: { code: CdpErrorCode.InvalidParams, message: 'bad params', data: { field: 'x' } } },
            };
        },
        stop: () => {},
    } as unknown as CModuleDebug.DebugChannelWorker;
    const endpoint = new WorkerEndpoint(pipe as unknown as CModuleWorker.MessagePipe, channel);
    endpoint.setPaused(true);
    try {
        await rejects(endpoint.call('evaluate', { expression: '1' }), (error: unknown) => {
            return error instanceof CDPError && error.code === CdpErrorCode.InvalidParams
                && error.message === 'bad params' && error.data && typeof error.data === 'object'
                && Reflect.get(error.data, 'field') === 'x';
        });
    } finally {
        endpoint.dispose();
    }
});

Deno.test('inspector serializer: release object and group are idempotent', () => {
    const serializer = new Serializer();
    const first = serializer.add({ a: 1 }, 'console');
    const second = serializer.add({ b: 2 }, 'console');
    const other = serializer.add({ c: 3 }, 'watch');

    strictEqual(serializer.groupOf(first), 'console');
    serializer.release(first);
    strictEqual(serializer.has(first), false);
    serializer.release(first);

    serializer.releaseGroup('console');
    strictEqual(serializer.has(second), false);
    strictEqual(serializer.has(other), true);
    serializer.releaseGroup('missing');
});

Deno.test('inspector serializer: primitives and object ids match CDP RemoteObject shape', () => {
    const serializer = new Serializer();

    deepStrictEqual(serializer.serialize(undefined), { type: 'undefined' });
    deepStrictEqual(serializer.serialize(-0), { type: 'number', unserializableValue: '-0', description: '0' });
    deepStrictEqual(serializer.serialize(NaN), { type: 'number', unserializableValue: 'NaN', description: 'NaN' });
    deepStrictEqual(serializer.serialize(12n), { type: 'bigint', unserializableValue: '12n', description: '12n' });

    const value = { label: 'stored' };
    const remote = serializer.serialize(value, 'console');
    strictEqual(remote.type, 'object');
    ok(remote.objectId);
    strictEqual(serializer.resolve(remote.objectId!), value);
    serializer.releaseGroup('console');
    strictEqual(serializer.has(remote.objectId!), false);
});

Deno.test('inspector serializer: previews and property descriptors include own data and accessors', () => {
    const serializer = new Serializer();
    const value: any = { a: 1, b: 'two' };
    Object.defineProperty(value, 'computed', {
        enumerable: true,
        configurable: true,
        get() { return 3; },
    });

    const remote = serializer.serialize(value, 'props', { preview: true });
    ok(remote.objectId);
    strictEqual(remote.preview?.type, 'object');
    ok(remote.preview?.properties.some((prop) => prop.name === 'a' && prop.value === '1'));
    ok(remote.preview?.properties.some((prop) => prop.name === 'computed' && prop.value === '3'));

    const props = serializer.getProperties(remote.objectId!, 'props', false, true).result;
    const names = props.map((prop) => prop.name).sort();
    deepStrictEqual(names, ['a', 'b', 'computed']);
    const computed = props.find((prop) => prop.name === 'computed')!;
    strictEqual(computed.isOwn, true);
    strictEqual(computed.get?.type, 'function');
    strictEqual(computed.value, undefined);
});

Deno.test('inspector serializer: collection previews bound entries, cycles and overflow', () => {
    const serializer = new Serializer();
    const map = new Map<unknown, unknown>();
    for (let i = 0; i < 6; i++) map.set(`k${i}`, { value: i });

    const remote = serializer.serialize(map, 'maps', { preview: true });
    strictEqual(remote.subtype, 'map');
    strictEqual(remote.preview?.entries?.length, 5);
    strictEqual(remote.preview?.overflow, true);
    // CDP ObjectPreview.type is the RemoteObject type enum, so a primitive key
    // reports its own type and carries the value as `description`.
    strictEqual(remote.preview?.entries?.[0]?.key?.type, 'string');
    strictEqual(remote.preview?.entries?.[0]?.key?.description, 'k0');
    strictEqual(remote.preview?.entries?.[0]?.value?.description, 'Object');
    const firstKey = remote.preview!.entries![0]!.key!;
    const secondKey = remote.preview!.entries![1]!.key!;
    firstKey.properties.push({ name: 'local', type: 'number', value: '1' });
    deepStrictEqual(secondKey.properties, []);

    const selfMap = new Map<unknown, unknown>();
    selfMap.set(selfMap, selfMap);
    const mapPreview = serializer.serialize(selfMap, 'maps', { preview: true }).preview!;
    strictEqual(mapPreview.entries?.length, 1);
    strictEqual(mapPreview.overflow, false);
    const mapEntry = mapPreview.entries![0]!;
    ok(mapEntry.key, 'Map circular key preview must be present');
    ok(mapEntry.value, 'Map circular value preview must be present');
    for (const entry of [mapEntry.key, mapEntry.value]) {
        strictEqual(entry.subtype, 'map');
        strictEqual(entry.description, 'Map(1)');
        strictEqual(entry.overflow, true);
        strictEqual(entry.entries, undefined);
    }

    const selfSet = new Set<unknown>();
    selfSet.add(selfSet);
    const setPreview = serializer.serialize(selfSet, 'maps', { preview: true }).preview!;
    strictEqual(setPreview.entries?.length, 1);
    strictEqual(setPreview.overflow, false);
    const setEntry = setPreview.entries![0]!;
    ok(setEntry.value, 'Set circular value preview must be present');
    strictEqual(setEntry.value.subtype, 'set');
    strictEqual(setEntry.value.description, 'Set(1)');
    strictEqual(setEntry.value.overflow, true);
    strictEqual(setEntry.value.entries, undefined);

    const nestedMap = new Map([[1, 2]]);
    const nestedSet = new Set([3]);
    const emptySet = new Set();
    let sizeReads = 0;
    for (const collection of [nestedMap, nestedSet, emptySet]) {
        Object.defineProperty(collection, 'size', { get() { sizeReads++; return 99; } });
    }
    const nested = new Map<unknown, unknown>([
        [nestedMap, nestedSet],
        ['empty', emptySet],
    ]);
    const preview = serializer.serialize(nested, 'maps', { preview: true }).preview!;
    strictEqual(sizeReads, 0);
    strictEqual(preview.entries![0]!.key!.description, 'Map(1)');
    strictEqual(preview.entries![0]!.value.description, 'Set(1)');
    strictEqual(preview.entries![1]!.value.description, 'Set(0)');
    for (const entry of [preview.entries![0]!.key!, preview.entries![0]!.value]) {
        strictEqual(entry.overflow, true);
        strictEqual(entry.entries, undefined);
    }
    strictEqual(preview.entries![1]!.value.overflow, false);
    strictEqual(preview.entries![1]!.value.entries, undefined);
});
