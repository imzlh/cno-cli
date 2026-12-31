import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hooks } from '../../src/inspector/main/hooks';
import { getFetchHook, getFetchInterceptHook, getServeHook } from '../../cno/src/utils/network-hooks';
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

Deno.test('hooks: a double console install still tears down cleanly', () => {
    const original = globalThis.console.log;
    const hooks = newHooks();
    try {
        hooks.installAll();
        const wrapped = globalThis.console.log;
        ok(wrapped !== original);
        hooks.installAll();
        strictEqual(globalThis.console.log, wrapped);
    } finally {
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
