import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { RuntimeDomain } from '../../src/inspector/domains/runtime';
import { ConsoleDomain } from '../../src/inspector/domains/console';
import { CDPDispatcher } from '../../src/inspector/worker/dispatcher';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';
import type { ConsolePayload } from '../../src/inspector/shared/wire';

interface Emitted { method: string; params: Record<string, unknown> }

type Harness = ReturnType<typeof newRuntime>;

function newRuntime() {
    const dispatcher = new CDPDispatcher();
    const events: Emitted[] = [];
    const calls: Array<{ method: string; params: unknown }> = [];
    const emit = (method: string, params: unknown) => {
        events.push({ method, params: params as Record<string, unknown> });
    };
    const rpc = {
        call: (method: string, params: unknown) => {
            calls.push({ method, params });
            return Promise.resolve({});
        },
        notify: () => {},
        isPaused: () => false,
    } as unknown as WorkerEndpoint;
    const consoleDomain = new ConsoleDomain(dispatcher, emit);
    const domain = new RuntimeDomain(dispatcher, emit, rpc, consoleDomain.clearMessages);
    return {
        domain,
        consoleDomain,
        dispatcher,
        events,
        calls,
        consoleApi: () => events.filter((e) => e.method === 'Runtime.consoleAPICalled'),
    };
}

function log(h: Harness, text: string): void {
    h.domain.onConsole({
        method: 'log',
        args: [{ type: 'string', value: text }],
        timestamp: 1000,
        callFrames: [],
    });
}

/** The text of each forwarded message, in order. */
function texts(h: Harness): string[] {
    return h.consoleApi().map((e) => {
        const args = e.params.args as Array<{ value?: unknown }>;
        return String(args[0]?.value);
    });
}

Deno.test('console forward: Runtime.enable replays what was missed', async () => {
    const h = newRuntime();
    // MEASURED case B: 11 messages logged before the enable all arrived at once,
    // in order, immediately after Runtime.enable.
    log(h, 'tick 1');
    log(h, 'tick 2');
    log(h, 'tick 3');
    strictEqual(h.consoleApi().length, 0);

    await h.dispatcher.dispatch('Runtime.enable', {});
    deepStrictEqual(texts(h), ['tick 1', 'tick 2', 'tick 3'], 'every buffered message must be replayed in order');
    await h.dispatcher.dispatch('Runtime.enable', {});
    deepStrictEqual(texts(h), ['tick 1', 'tick 2', 'tick 3'], 'the backlog must be consumed, not re-sent');
    log(h, 'live-1');
    log(h, 'live-2');
    deepStrictEqual(texts(h), ['tick 1', 'tick 2', 'tick 3', 'live-1', 'live-2'],
        'enabled Runtime must replay history and forward live messages');
});

Deno.test('console forward: detach buffers again so a reattach sees output', async () => {
    const h = newRuntime();
    await h.dispatcher.dispatch('Runtime.enable', {});
    log(h, 'session-1');
    strictEqual(h.consoleApi().length, 1);

    // DevTools leaves. `enabled` is per-session state in V8, so it must reset —
    // otherwise these two messages are emitted into a dead sink and lost for good.
    h.domain.setConnected(false);
    log(h, 'while-detached-1');
    log(h, 'while-detached-2');
    strictEqual(h.consoleApi().length, 1, 'nothing may be emitted while detached');

    // Reattach.
    h.domain.setConnected(true);
    await h.dispatcher.dispatch('Runtime.enable', {});
    deepStrictEqual(texts(h), ['session-1', 'while-detached-1', 'while-detached-2'],
        'a reattaching frontend must receive what it missed');
});

Deno.test('console forward: Runtime.disable stops forwarding', async () => {
    const h = newRuntime();
    await h.dispatcher.dispatch('Runtime.enable', {});
    log(h, 'a');
    await h.dispatcher.dispatch('Runtime.disable', {});
    log(h, 'b');
    deepStrictEqual(texts(h), ['a'], 'a disabled Runtime must not forward');
});

Deno.test('console forward: the backlog is bounded', async () => {
    const h = newRuntime();
    // A process that logs in a loop while nothing is attached must not grow the
    // buffer forever. Bound matches ConsoleDomain's MAX_BACKLOG (300 at the normal
    // memory tier), oldest-first.
    for (let i = 0; i < 2000; i++) log(h, `m${i}`);
    await h.dispatcher.dispatch('Runtime.enable', {});
    const messages = texts(h);
    ok(messages.length > 0 && messages.length <= 500, `the backlog must be bounded, replayed ${messages.length}`);
    deepStrictEqual(messages, Array.from({ length: messages.length }, (_value, index) => `m${2000 - messages.length + index}`));
});

Deno.test('console forward: the level mapping is preserved', async () => {
    const h = newRuntime();
    await h.dispatcher.dispatch('Runtime.enable', {});
    for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
        h.domain.onConsole({
            method, args: [{ type: 'string', value: method }], timestamp: 1, callFrames: [],
        });
    }
    const types = h.consoleApi().map((e) => String(e.params.type));
    // consoleAPICalledType maps the raw console method to a CDP type; `warn`
    // becomes `warning` in CDP.
    deepStrictEqual(types, ['log', 'warning', 'error', 'info', 'debug']);
});

Deno.test('console forward: independent subscriptions discard shared history without disabling live output', async () => {
    const { domain: runtime, consoleDomain, dispatcher, events, calls } = newRuntime();
    const publish = (payload: ConsolePayload) => {
        consoleDomain.onConsole(payload);
        runtime.onConsole(payload);
    };
    publish({ method: 'log', args: [{ type: 'object', objectId: 'obj:discarded' }], timestamp: 0 });
    await dispatcher.dispatch('Runtime.discardConsoleEntries', {});
    strictEqual(events.length, 0);
    const payload: ConsolePayload = {
        method: 'log', args: [{ type: 'string', value: 'x' }], timestamp: 1, callFrames: [],
    };
    publish(payload);
    await dispatcher.dispatch('Console.enable', {});
    strictEqual(events.filter((e) => e.method === 'Console.messageAdded').length, 1);
    strictEqual(events.filter((e) => e.method === 'Runtime.consoleAPICalled').length, 0,
        'Console.enable must not turn on Runtime forwarding');

    await dispatcher.dispatch('Runtime.enable', {});
    strictEqual(events.filter((e) => e.method === 'Runtime.consoleAPICalled').length, 1,
        'Runtime.enable must replay its own backlog');
    await dispatcher.dispatch('Runtime.discardConsoleEntries', {});
    publish({ ...payload, args: [{ type: 'string', value: 'live' }] });
    for (const method of ['Runtime.consoleAPICalled', 'Console.messageAdded']) {
        strictEqual(events.filter(event => event.method === method).length, 2);
    }
    deepStrictEqual(calls, Array.from({ length: 2 }, () => ({
        method: 'releaseObjectGroup', params: { objectGroup: 'console' },
    })));
});

Deno.test('console forward: dropped contexts cannot replay stale object handles', async () => {
    const { consoleDomain, dispatcher, events } = newRuntime();
    const write = (executionContextId?: number) => consoleDomain.onConsole({
        method: 'log', timestamp: 1, executionContextId,
        args: [{ type: 'object', objectId: `obj:${executionContextId ?? 1}` }],
    });
    write();
    write(2);
    write(3);
    consoleDomain.clearContext(2);
    await dispatcher.dispatch('Console.enable', {});
    write(4);
    deepStrictEqual(events.map(({ params }) => {
        const message = params.message as { executionContextId: number; parameters: Array<{ objectId: string }> };
        return [message.executionContextId, message.parameters[0].objectId];
    }), [[1, 'obj:1'], [3, 'obj:3'], [4, 'obj:4']]);
});
