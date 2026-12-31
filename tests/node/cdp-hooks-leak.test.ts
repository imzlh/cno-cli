import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hooks } from '../../src/inspector/main/hooks';
import { getFetchInterceptHook } from '../../cno/src/utils/network-hooks';
import { WorkerEvent, type ScriptParsedPayload } from '../../src/inspector/shared/wire';
import type { MainEndpoint } from '../../src/inspector/transport/main-endpoint';
import type { Serializer } from '../../src/inspector/main/remote-object';
import { withTempDir } from '../_helpers/temp.ts';

interface BodySourceState {
    live: Set<string>;
    dropped: Set<string>;
    totals: Map<string, number>;
    buffers: Map<string, { chunks: Uint8Array[]; total: number; createdAt: number }>;
    completed: Map<string, unknown>;
    bytes: number;
}

/** The private shape these tests measure. */
interface HooksInternals {
    bodySources: { fetch: BodySourceState; serve: BodySourceState };
    pendingIntercepts: Map<string, (result: unknown) => void>;
    streamRegisteredAt: Map<string, number>;
    lastBufferCleanupTime: number;
    cleanupStaleBodyBuffers(): void;
    installNetwork(): void;
    resolveIntercept(requestId: string, result: unknown): void;
    teardown(): void;
}

function newHooks(): { hooks: Hooks; priv: HooksInternals } {
    const endpoint = {
        notify: () => true,
        notifyQuietly: () => true,
        call: () => ({}),
    } as unknown as MainEndpoint;
    const serializer = { serialize: () => ({ type: 'undefined' }) } as unknown as Serializer;
    const hooks = new Hooks(endpoint, serializer);
    return { hooks, priv: hooks as unknown as HooksInternals };
}

/** Force the 30 s-throttled reaper to run now. */
function runReaper(priv: HooksInternals): void {
    priv.lastBufferCleanupTime = 0;
    priv.cleanupStaleBodyBuffers();
}

Deno.test('hooks: the reaper reclaims live-streamed ids that hold no body buffer', () => {
    // A lost Done event must not retain streamed ids after their body buffers are released.
    const { hooks, priv } = newHooks();
    for (let i = 0; i < 500; i++) hooks.enableStreamingForRequest(`req-${i}`, 'fetch');

    strictEqual(priv.bodySources.fetch.live.size, 500, 'ids were registered');
    strictEqual(priv.bodySources.fetch.buffers.size, 0, 'streaming means no buffer is retained');

    // Age them past the 120 s stale cutoff, then reap.
    for (const id of priv.streamRegisteredAt.keys()) priv.streamRegisteredAt.set(id, Date.now() - 200_000);
    runReaper(priv);

    strictEqual(priv.bodySources.fetch.live.size, 0,
        `reaper must reclaim stale streamed ids, ${priv.bodySources.fetch.live.size} left`);
    strictEqual(priv.streamRegisteredAt.size, 0, 'timestamp map must drain too');
});

Deno.test('hooks: the reaper does not evict a still-fresh streamed id', () => {
    const { hooks, priv } = newHooks();
    hooks.enableStreamingForRequest('fresh', 'fetch');
    runReaper(priv);
    ok(priv.bodySources.fetch.live.has('fresh'), 'a live streaming request must survive the reaper');
});

Deno.test('hooks: enableStreamingForRequest no longer poisons the other source', () => {
    const { hooks, priv } = newHooks();
    hooks.enableStreamingForRequest('a-fetch-id', 'fetch');
    ok(priv.bodySources.fetch.live.has('a-fetch-id'), 'correct set marked');
    ok(!priv.bodySources.serve.live.has('a-fetch-id'),
        'a fetch id must NOT be marked live-streamed as a serve request');

    hooks.enableStreamingForRequest('a-serve-id', 'serve');
    ok(priv.bodySources.serve.live.has('a-serve-id'), 'correct set marked');
    ok(!priv.bodySources.fetch.live.has('a-serve-id'),
        'a serve id must NOT be marked live-streamed as a fetch request');
});

Deno.test('hooks: an omitted source still works and stays reclaimable', () => {
    // Back-compat: without `source` the old both-sets behaviour is kept, but the
    // registration timestamp means the reaper can still reclaim it.
    const { hooks, priv } = newHooks();
    hooks.enableStreamingForRequest('unknown-source');
    ok(priv.bodySources.fetch.live.has('unknown-source'));
    ok(priv.bodySources.serve.live.has('unknown-source'));
    priv.streamRegisteredAt.set('unknown-source', Date.now() - 200_000);
    runReaper(priv);
    strictEqual(priv.bodySources.fetch.live.size, 0, 'reclaimed from the fetch set');
    strictEqual(priv.bodySources.serve.live.size, 0, 'reclaimed from the serve set');
});

Deno.test('hooks: enabling fetch streaming returns and releases buffered history', () => {
    const { hooks, priv } = newHooks();
    const first = new TextEncoder().encode('alpha-');
    const second = new TextEncoder().encode('beta');
    priv.bodySources.fetch.buffers.set('history', {
        chunks: [first, second],
        total: first.byteLength + second.byteLength,
        createdAt: Date.now(),
    });
    priv.bodySources.fetch.bytes = first.byteLength + second.byteLength;

    const buffered = hooks.enableStreamingForRequest('history', 'fetch');
    strictEqual(new TextDecoder().decode(buffered), 'alpha-beta');
    strictEqual(priv.bodySources.fetch.buffers.has('history'), false, 'the handed-off bytes must not remain retained');
    strictEqual(priv.bodySources.fetch.bytes, 0);
    ok(priv.bodySources.fetch.live.has('history'));
});

Deno.test('hooks: completed truncated history is handed off exactly once', () => {
    const { hooks, priv } = newHooks();
    priv.bodySources.fetch.completed.set('completed', {
        data: new TextEncoder().encode('prefix'),
        createdAt: Date.now(),
    });

    strictEqual(
        new TextDecoder().decode(hooks.enableStreamingForRequest('completed', 'fetch')),
        'prefix',
    );
    strictEqual(hooks.enableStreamingForRequest('completed', 'fetch').byteLength, 0);
    strictEqual(priv.bodySources.fetch.completed.has('completed'), false);
});

Deno.test('hooks: a double console install still tears down cleanly', () => {
    // Reinstalling must preserve the original console methods needed by teardown.
    const realLog = globalThis.console.log;
    const { hooks } = newHooks();
    const priv2 = hooks as unknown as { installConsole(): void; teardown(): void };

    priv2.installConsole();
    const afterFirst = globalThis.console.log;
    ok(afterFirst !== realLog, 'the first install must wrap console.log');

    priv2.installConsole();
    priv2.teardown();

    strictEqual(globalThis.console.log, realLog,
        'teardown must restore the REAL console.log, not a surviving wrapper');
});

Deno.test('hooks: script aliases retain source ownership and teardown clears owned state', async () => {
    await withTempDir('inspector-scripts', root => {
        const { hooks, priv } = newHooks();
        const emitted: ScriptParsedPayload[] = [];
        const endpoint = Reflect.get(hooks, 'endpoint') as MainEndpoint;
        endpoint.emit = (event, payload) => {
            if (event === WorkerEvent.ScriptParsed) emitted.push(payload as ScriptParsedPayload);
            return true;
        };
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
            for (let index = 0; index < 100; index++) hooks.enableStreamingForRequest(`d-${index}`, 'fetch');
            strictEqual(priv.bodySources.fetch.live.size, 100);
            hooks.teardown();
            strictEqual(priv.bodySources.fetch.live.size, 0);
            strictEqual(priv.streamRegisteredAt.size, 0);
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

Deno.test('hooks: releasing pending interceptions resumes every request exactly once', () => {
    const { hooks } = newHooks();
    const pending = (hooks as unknown as {
        pendingIntercepts: Map<string, (result: unknown) => void>;
        releasePendingIntercepts(): void;
    });
    const results: unknown[] = [];

    pending.pendingIntercepts.set('first', (result) => results.push(result));
    pending.pendingIntercepts.set('second', (result) => results.push(result));

    pending.releasePendingIntercepts();
    strictEqual(results.length, 2);
    strictEqual(results[0], null);
    strictEqual(results[1], null);
    strictEqual(pending.pendingIntercepts.size, 0);

    pending.releasePendingIntercepts();
    strictEqual(results.length, 2, 'releasing an already-empty map must be idempotent');
});

Deno.test('hooks: canceling an interception resolves its waiter and notifies worker cleanup', async () => {
    const { hooks, priv } = newHooks();
    const emitted: Array<{ event: number; params: unknown }> = [];
    const endpoint = Reflect.get(hooks, 'endpoint') as { emit(event: number, params: unknown): void };
    endpoint.emit = (event, params) => emitted.push({ event, params });

    priv.installNetwork();
    try {
        const interceptHook = getFetchInterceptHook();
        ok(interceptHook?.onRequest);
        const waiting = interceptHook.onRequest({
            requestId: 'cancel-me',
            url: 'https://example.test/',
            method: 'GET',
            headers: {},
        });
        strictEqual(priv.pendingIntercepts.size, 1);

        interceptHook.cancelRequest?.('cancel-me');
        strictEqual(await waiting, null, 'cancel must settle the native hook promise');
        strictEqual(priv.pendingIntercepts.size, 0, 'cancel must remove the main-thread waiter');
        strictEqual(emitted.filter(({ event }) => event === WorkerEvent.FetchInterceptCanceled).length, 1);

        const settledResult = { action: 'fulfill', responseCode: 200, responseHeaders: [], body: new Uint8Array() };
        const raced = interceptHook.onRequest({
            requestId: 'result-raced-abort',
            url: 'https://example.test/race',
            method: 'GET',
            headers: {},
        });
        priv.resolveIntercept('result-raced-abort', settledResult);
        interceptHook.cancelRequest?.('result-raced-abort');
        strictEqual(await raced, settledResult);
        strictEqual(
            emitted.filter(({ event }) => event === WorkerEvent.FetchInterceptCanceled).length,
            2,
            'worker cleanup must still be sent if the result already left the main pending map',
        );
    } finally {
        priv.teardown();
    }
});
