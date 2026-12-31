import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hooks } from '../../src/inspector/main/hooks';
import { getFetchHook, getFetchInterceptHook, getServeHook, getWebSocketHook, setFetchInterceptHook } from '../../cno/src/utils/network-hooks';
import { WorkerEvent, type ScriptParsedPayload } from '../../src/inspector/shared/wire';
import type { MainEndpoint } from '../../src/inspector/transport/main-endpoint';
import { Serializer } from '../../src/inspector/main/remote-object';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function newHooks(emit: MainEndpoint['emit'] = () => true): Hooks {
    return new Hooks({ emit } as MainEndpoint, new Serializer());
}

Deno.test('hooks: streaming hands off fetch and serve history once and finishes independently', () => {
    const hooks = newHooks();
    hooks.installAll();
    try {
        const fetch = getFetchHook()!;
        const serve = getServeHook()!;
        const request = { requestId: 'shared', timestamp: 1 };
        for (const text of ['alpha', '-']) fetch.onData!({ ...request, data: new TextEncoder().encode(text) });
        serve.onData!({ ...request, data: new TextEncoder().encode('beta') });
        strictEqual(new TextDecoder().decode(hooks.enableStreamingForRequest('shared')), 'alpha-beta');
        strictEqual(hooks.enableStreamingForRequest('shared', 'serve').byteLength, 0);
        fetch.onFinished!({ ...request, success: true });
        const usage = hooks.memoryUsage();
        strictEqual(usage.fetchBodyBufferBytes + usage.serveBodyBufferBytes, 0);
        strictEqual(usage.liveFetchStreamCount, 0);
        strictEqual(usage.liveServeStreamCount, 1);
        serve.onFinished!({ ...request, success: true });
        strictEqual(hooks.memoryUsage().liveServeStreamCount, 0);
    } finally {
        hooks.teardown();
    }
});

Deno.test('hooks: reinstall and replacement preserve ownership and retire pending work', async () => {
    const original = globalThis.console.log;
    const events: unknown[] = [];
    const hooks = newHooks((event, payload) => { events.push([event, payload]); return true; });
    const replacement = newHooks();
    try {
        hooks.installAll();
        const wrapped = globalThis.console.log;
        ok(wrapped !== original);
        hooks.installAll();
        strictEqual(globalThis.console.log, wrapped);
        const retired = { fetch: getFetchHook()!, serve: getServeHook()!, websocket: getWebSocketHook()!, intercept: getFetchInterceptHook()! };
        const request = { requestId: 'old', url: 'http://example.test/', method: 'GET', headers: {}, timestamp: 1 };
        const pending = retired.intercept.onRequest!(request);
        strictEqual(hooks.memoryUsage().pendingIntercepts, 1);
        replacement.installAll();
        strictEqual(await withTimeout(pending), null);
        const active = [getFetchHook(), getServeHook(), getWebSocketHook(), getFetchInterceptHook()];
        events.length = 0;
        for (const observer of [retired.fetch, retired.serve]) {
            observer.onRequest!(request);
            observer.onData!({ ...request, data: new Uint8Array([1]) });
            observer.onFinished!({ ...request, success: true });
        }
        retired.websocket.onClosed!({ ...request, source: 'fetch', code: 1000, reason: '' });
        retired.intercept.cancelRequest!('old');
        strictEqual(await retired.intercept.onRequest!(request), null);
        deepStrictEqual(events, []);
        for (const count of Object.values(hooks.memoryUsage())) strictEqual(count, 0);
        hooks.teardown();
        deepStrictEqual([getFetchHook(), getServeHook(), getWebSocketHook(), getFetchInterceptHook()], active);
        ok(globalThis.console.log !== original);
    } finally {
        replacement.teardown();
        hooks.teardown();
    }
    strictEqual(globalThis.console.log, original);
});

Deno.test('hooks: script aliases retain source ownership and teardown clears owned state', async () => {
    await withTempDir('inspector-scripts', root => {
        const emitted: ScriptParsedPayload[] = [];
        const hooks = newHooks((event, payload) => {
            if (event === WorkerEvent.ScriptParsed) emitted.push(payload as ScriptParsedPayload);
            return true;
        });
        const first = join(root, 'first source.ts');
        const second = join(root, 'second.ts');
        const replacement = join(root, 'replacement.ts');
        const unknown = join(root, 'unknown.ts');
        const missing = join(root, 'missing.ts');
        for (const [source, text] of [[first, 'first'], [second, 'second'], [replacement, 'replacement'], [unknown, 'unknown']]) {
            writeFileSync(source, text);
        }
        const register = hooks.scriptInitHook;
        try {
            const canonical = 'npm:pkg@1/entry.ts';
            register(canonical, first);
            register(first, second);
            strictEqual(hooks.getScriptSource(first), 'second');
            deepStrictEqual(hooks.frameLocationFor(first), { scriptId: canonical, url: 'npm://registry/pkg%401/entry.ts' });
            const firstUrl = pathToFileURL(first).href;
            strictEqual(hooks.getScriptSource(firstUrl), 'first');
            strictEqual(hooks.frameLocationFor(firstUrl).scriptId, canonical);
            const packageId = 'jsr:@scope/pkg@1.2.3/mod.ts';
            register(packageId, replacement);
            deepStrictEqual(hooks.frameLocationFor(replacement), { scriptId: packageId, url: 'https://jsr.io/@scope/pkg/1.2.3/mod.ts' });
            register(canonical, replacement);
            strictEqual(hooks.getScriptSource(canonical), 'replacement');
            strictEqual(hooks.frameLocationFor(replacement).scriptId, canonical);
            strictEqual(hooks.frameLocationFor(first).scriptId, first);
            strictEqual(hooks.getScriptSource(firstUrl), 'second');
            register(first, replacement);
            deepStrictEqual(hooks.frameLocationFor(first), { scriptId: first, url: pathToFileURL(replacement).href });
            writeFileSync(replacement, 'updated');
            strictEqual(hooks.getScriptSource(canonical), 'updated');
            strictEqual(hooks.getScriptSource(unknown), 'unknown');
            strictEqual(hooks.getScriptSource(missing), '');
            const driveId = 'npm:pkg@1/drive.ts';
            register(driveId, ['c:', 'work', 'source.ts'].join(String.fromCharCode(92)));
            strictEqual(hooks.frameLocationFor('C:/work/source.ts').scriptId, driveId);
            register('', '');
            deepStrictEqual(hooks.frameLocationFor(''), { scriptId: '', url: '' });
            strictEqual(hooks.getScriptSource(''), '');
            strictEqual(emitted[0].scriptId, canonical);
            strictEqual(emitted[0].sourcePath, first);
            strictEqual(emitted[0].length, 5);
            writeFileSync(unknown, 'α\r\nβ\n');
            register(unknown);
            strictEqual(emitted.at(-1)?.sourcePath, unknown);
            strictEqual(emitted.at(-1)?.endLine, 2);
            const invalidId = 'npm:pkg@1/\ud800.ts';
            throws(() => register(invalidId, first), URIError);
            strictEqual(hooks.getScriptSource(invalidId), 'first');
            throws(() => hooks.frameLocationFor(invalidId), URIError);
            hooks.teardown();
            strictEqual(hooks.getScriptSource(canonical), '');
            strictEqual(hooks.getScriptSource(first), 'first');
            deepStrictEqual(hooks.frameLocationFor(replacement), { scriptId: replacement, url: pathToFileURL(replacement).href });
            strictEqual(hooks.getScriptSource(invalidId), '');
            throws(() => hooks.frameLocationFor(invalidId), URIError);
        } finally {
            hooks.teardown();
        }
    });
});

Deno.test({ name: 'hooks: delayed serve responses and upgrades retain their request session', timeout: 15000 }, async () => {
    for (const upgrade of [false, true]) {
        const previousEvents: WorkerEvent[] = [];
        const currentEvents: WorkerEvent[] = [];
        const observer = (events: WorkerEvent[]): MainEndpoint['emit'] => (event, payload) => {
            if ((event === WorkerEvent.NetServe || event === WorkerEvent.NetWs)
                && Reflect.get(payload as object, 'source') === 'serve') events.push(event);
            return true;
        };
        const previous = newHooks(observer(previousEvents));
        const current = newHooks(observer(currentEvents));
        const entered = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        let holding = true;
        const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, async request => {
            if (holding) {
                entered.resolve();
                await released.promise;
            }
            if (!upgrade) return new Response('ok');
            const result = Deno.upgradeWebSocket(request);
            result.socket.onopen = () => result.socket.close(1000, 'done');
            return result.response;
        });
        const request = async () => {
            const url = '127.0.0.1:' + (server.addr as Deno.NetAddr).port + '/';
            if (!upgrade) {
                strictEqual(await (await fetch('http://' + url)).text(), 'ok');
                return;
            }
            const closed = Promise.withResolvers<CloseEvent>();
            const socket = new WebSocket('ws://' + url);
            socket.onerror = () => closed.reject(new Error('WebSocket handshake failed'));
            socket.onclose = event => closed.resolve(event);
            try {
                strictEqual((await withTimeout(closed.promise, 3000, 'upgrade completion')).code, 1000);
            } finally {
                socket.close();
            }
        };
        try {
            previous.installAll();
            setFetchInterceptHook(null);
            const pending = request();
            await withTimeout(Promise.race([entered.promise, pending]), 3000, 'request handler');
            current.installAll();
            setFetchInterceptHook(null);
            previousEvents.length = 0;
            released.resolve();
            await withTimeout(pending, 4000, 'retired request completion');
            strictEqual(previousEvents.length, 0);
            strictEqual(currentEvents.length, 0);
            holding = false;
            await request();
            ok(currentEvents.includes(WorkerEvent.NetServe), 'the replacement still observes new requests');
            if (upgrade) ok(currentEvents.includes(WorkerEvent.NetWs), 'the replacement observes new upgraded sockets');
        } finally {
            released.resolve();
            current.teardown();
            previous.teardown();
            await server.shutdown();
        }
    }
});

Deno.test('hooks: interceptions settle on reply, cancellation, failed delivery and disconnect', async () => {
    const canceled: string[] = [];
    const fulfilled = { action: 'continue' } as const;
    const hooks = newHooks((event, payload) => {
        const { requestId } = payload as { requestId: string };
        if (event === WorkerEvent.FetchInterceptCanceled) canceled.push(requestId);
        if (event === WorkerEvent.FetchIntercept && requestId === 'replied') hooks.resolveIntercept(requestId, fulfilled);
        return requestId !== 'dropped';
    });
    hooks.installAll();
    try {
        const hook = getFetchInterceptHook()!;
        const request = (requestId: string) => hook.onRequest!({ requestId, url: 'https://example.test/', method: 'GET', headers: {} });
        const waiting = request('cancel');
        strictEqual(hooks.memoryUsage().pendingIntercepts, 1);
        hook.cancelRequest!('cancel');
        strictEqual(await withTimeout(waiting), null);
        const replied = request('replied');
        hook.cancelRequest!('replied');
        strictEqual(await withTimeout(replied), fulfilled);
        deepStrictEqual(canceled, ['cancel', 'replied']);
        strictEqual(await withTimeout(request('dropped')), null);
        strictEqual(hooks.memoryUsage().pendingIntercepts, 0);
        const pending = Promise.all([request('first'), request('second')]);
        strictEqual(hooks.memoryUsage().pendingIntercepts, 2);
        hooks.releasePendingIntercepts();
        hooks.releasePendingIntercepts();
        deepStrictEqual(await withTimeout(pending), [null, null]);
        strictEqual(hooks.memoryUsage().pendingIntercepts, 0);
    } finally {
        hooks.teardown();
    }
});
