import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { DebuggerDomain } from '../../src/inspector/domains/debugger';
import { CDPDispatcher, CDPError, CdpErrorCode } from '../../src/inspector/worker/dispatcher';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';

interface Emitted { method: string; params: Record<string, unknown> }

interface Harness {
    domain: DebuggerDomain;
    dispatcher: CDPDispatcher;
    events: Emitted[];
    /** Every rpc.call made, in order, as `method` strings. */
    calls: string[];
    controls: Array<{ method: string; url: string; line: number; col?: number }>;
    /** Every rpc.beginResume, counted. */
    resumes: number;
    /** Every rpc.setPaused argument, in order — the transport-mode flips. */
    pausedFlips: boolean[];
    scriptParsed(): Emitted[];
}

/**
 * Must track UNENABLED_PAUSE_GRACE_MS in src/inspector/domains/debugger.ts. Kept as a
 * literal rather than exported from the module so a silent widening of the real
 * constant shows up as a failing test rather than a test that quietly waits longer.
 */
const GRACE_MS = 2000;

function newDomain(opts: { failCalls?: Set<string>; onEvent?: (event: Emitted) => void; onResume?: () => void } = {}): Harness {
    const dispatcher = new CDPDispatcher();
    const events: Emitted[] = [];
    const calls: string[] = [];
    const harness = {
        dispatcher,
        events,
        calls,
        controls: [] as Harness['controls'],
        resumes: 0,
        pausedFlips: [] as boolean[],
    };
    const rpc = {
        call: (method: string, params: { url: string; line: number; col?: number }) => {
            calls.push(method);
            if (method === 'addBreakpoint' || method === 'removeBreakpoint') harness.controls.push({ method, ...params });
            if (opts.failCalls?.has(method)) return Promise.reject(new Error(`rpc ${method} failed`));
            return Promise.resolve({});
        },
        notify: () => {},
        setPaused: (v: boolean) => { harness.pausedFlips.push(v); },
        beginResume: () => { harness.resumes++; opts.onResume?.(); },
        signalInterrupt: () => {},
        isPaused: () => false,
    } as unknown as WorkerEndpoint;
    const domain = new DebuggerDomain(
        dispatcher,
        (method: string, params: unknown) => {
            const event = { method, params: params as Record<string, unknown> };
            events.push(event);
            opts.onEvent?.(event);
        },
        rpc,
    );
    return Object.assign(harness, {
        domain,
        scriptParsed: () => events.filter((e) => e.method === 'Debugger.scriptParsed'),
    });
}

function addScript(h: Harness, scriptId: string, url: string): void {
    h.domain.onScriptParsed({ scriptId, url, length: 10, endLine: 5 } as Parameters<DebuggerDomain['onScriptParsed']>[0]);
}

Deno.test('debugger: reordered snapshots retain unseen scripts without replacing newer metadata', async () => {
    const { domain, dispatcher, scriptParsed, events } = newDomain();
    domain.setContexts([{ id: 2, uniqueId: 'page', name: 'page', origin: '', auxData: {} }]);
    await dispatcher.dispatch('Debugger.enable', {});
    const original = {
        scriptId: 'page-script', executionContextId: 2, url: 'https://page.test/repeated.js',
        length: 10, endLine: 2, isModule: false,
    };
    const latest = { ...original, length: 25, endLine: 4, isModule: true };
    domain.onScriptParsed(original, 1);
    domain.onScriptParsed(latest, 3);
    domain.onScriptParsed({ ...original, length: 15 }, 2);
    domain.onScriptParsed({ ...original, scriptId: 'earlier-script', url: 'https://page.test/earlier.js' }, 2);
    deepStrictEqual(scriptParsed().map(event => [event.params.scriptId, event.params.length]), [
        ['page-script', 10], ['page-script', 25], ['earlier-script', 10],
    ]);
    await dispatcher.dispatch('Debugger.disable', {});
    events.length = 0;
    await dispatcher.dispatch('Debugger.enable', {});
    const retained = scriptParsed().find(event => event.params.scriptId === original.scriptId);
    ok(retained);
    strictEqual(retained.params.length, latest.length);
    strictEqual(retained.params.endLine, latest.endLine);
    strictEqual(retained.params.isModule, true);
    domain.setContexts([]);
    events.length = 0;
    domain.onScriptParsed({ ...original, scriptId: 'late-destroyed-script' }, 2);
    strictEqual(events.length, 0);
});

Deno.test({ name: 'debugger: URL breakpoints span contexts, script breakpoints share only native sites', timeout: 5000 }, async () => {
    let resumed = Promise.withResolvers<void>();
    let paused = Promise.withResolvers<Emitted>();
    const harness = newDomain({
        onEvent(event) { if (event.method === 'Debugger.paused') paused.resolve(event); },
        onResume() { resumed.resolve(); },
    });
    const { dispatcher, domain, controls, events } = harness;
    const contexts = [2, 3, 4].map(id => ({ id, uniqueId: 'realm-' + id, name: 'page', origin: '', auxData: {} }));
    const url = 'https://page.test/index.html#inline-1';
    const location = (scriptId: string) => ({ scriptId, lineNumber: 3, columnNumber: 0 });
    const pause = (id: number, reason: string) => domain.onPaused({
        hitFilename: url, hitLine: 4, reason,
        callFrames: [{ callFrameId: 'opaque', location: location('script-' + id), url, sourcePath: url,
            executionContextId: id, functionName: 'run', scopeChain: [] }],
    });
    domain.setConnected(true);
    domain.setContexts(contexts);
    await dispatcher.dispatch('Debugger.enable', {});
    const pending = await dispatcher.dispatch('Debugger.setBreakpointByUrl', { url, lineNumber: 3 }) as {
        breakpointId: string; locations: unknown[];
    };
    deepStrictEqual(pending.locations, []);
    for (const id of [2, 3]) {
        domain.onScriptParsed({ scriptId: 'script-' + id, url, sourcePath: url, executionContextId: id, length: 20, endLine: 6 });
    }
    deepStrictEqual(events.filter(event => event.method === 'Debugger.breakpointResolved').map(event => event.params), [
        { breakpointId: pending.breakpointId, location: location('script-2') },
        { breakpointId: pending.breakpointId, location: location('script-3') },
    ]);
    const scoped = await dispatcher.dispatch('Debugger.setBreakpoint', { location: location('script-2') }) as { breakpointId: string };
    pause(4, 'breakpoint');
    deepStrictEqual((await paused.promise).params.hitBreakpoints, [pending.breakpointId]);
    strictEqual(harness.scriptParsed().at(-1)?.params.executionContextId, 4);
    await dispatcher.dispatch('Debugger.resume', {});
    const another = await dispatcher.dispatch('Debugger.setBreakpointByUrl', { url, lineNumber: 3 }) as {
        breakpointId: string; locations: unknown[];
    };
    deepStrictEqual(another.locations, [location('script-2'), location('script-3'), location('script-4')]);
    await dispatcher.dispatch('Debugger.removeBreakpoint', { breakpointId: pending.breakpointId });
    await dispatcher.dispatch('Debugger.removeBreakpoint', { breakpointId: another.breakpointId });
    strictEqual(controls.length, 1);
    strictEqual(controls[0].url, url);
    strictEqual(controls[0].line, 4);
    events.length = 0;
    paused = Promise.withResolvers<Emitted>();
    resumed = Promise.withResolvers<void>();
    pause(3, 'breakpoint');
    await resumed.promise;
    strictEqual(events.length, 0);
    strictEqual(harness.pausedFlips.at(-1), false);
    pause(3, 'other');
    deepStrictEqual((await paused.promise).params.hitBreakpoints, []);
    await dispatcher.dispatch('Debugger.resume', {});
    paused = Promise.withResolvers<Emitted>();
    pause(2, 'breakpoint');
    deepStrictEqual((await paused.promise).params.hitBreakpoints, [scoped.breakpointId]);
    await dispatcher.dispatch('Debugger.resume', {});
    domain.setContexts(contexts.slice(1));
    deepStrictEqual(controls.slice(1), [{ method: 'removeBreakpoint', url, line: 4 }]);
    await rejects(() => dispatcher.dispatch('Debugger.setBreakpoint', { location: location('script-2') }), CDPError);
    await dispatcher.dispatch('Debugger.disable', {});
    events.length = 0;
    await dispatcher.dispatch('Debugger.enable', {});
    deepStrictEqual(harness.scriptParsed().map(event => event.params.executionContextId), [3, 4]);
});

Deno.test('debugger: enable replays scripts once, again after disable or reconnect', async () => {
    const h = newDomain();
    addScript(h, '/app/a.ts', 'file:///app/a.ts');
    addScript(h, '/app/b.ts', 'file:///app/b.ts');

    await h.dispatcher.dispatch('Debugger.enable', {});
    strictEqual(h.scriptParsed().length, 2, 'the first enable must replay every known script');

    h.events.length = 0;
    await h.dispatcher.dispatch('Debugger.enable', {});
    strictEqual(h.scriptParsed().length, 0, 'a redundant enable must not re-replay scripts');

    await h.dispatcher.dispatch('Debugger.disable', {});
    h.events.length = 0;
    await h.dispatcher.dispatch('Debugger.enable', {});
    h.domain.setConnected(true);
    strictEqual(h.scriptParsed().length, 2, 'enable after disable must replay the full script tree');

    // A socket can detach without Debugger.disable, so reconnect must replay scripts.
    h.domain.setConnected(false);
    h.events.length = 0;
    h.domain.setConnected(true);
    await h.dispatcher.dispatch('Debugger.enable', {});
    strictEqual(h.scriptParsed().length, 2, 'a reattached frontend must see the scripts again');
});

Deno.test('debugger: evaluateOnCallFrame while not paused is a protocol error', async () => {
    const h = newDomain();
    // A wrong-state command must fail at the protocol layer rather than fabricate an evaluated exception.
    await rejects(
        () => h.dispatcher.dispatch('Debugger.evaluateOnCallFrame', { callFrameId: '0', expression: '1+1' }),
        (error: unknown) => error instanceof CDPError && error.code === CdpErrorCode.ServerError && /paused/i.test(error.message),
    );
});

Deno.test('debugger: a failed native breakpoint install cannot become an unhandled rejection', async () => {
    // A pipe failure rejects pending RPCs; breakpoint installs must handle those rejections.
    const h = newDomain({ failCalls: new Set(['addBreakpoint']) });

    // The runner swallows unhandledrejection events, so inspect handler attachment.
    // void p attaches no handler; p.catch(...) does.
    const proto = DebuggerDomain.prototype as unknown as Record<string, unknown>;
    const original = proto.installNativeBreakpoint as (bp: unknown) => Promise<void>;
    let thenCalls = 0;
    proto.installNativeBreakpoint = function (bp: unknown): Promise<void> {
        const p = original.call(this, bp);
        return {
            then: (...args: unknown[]) => {
                thenCalls++;
                return (p.then as (...a: unknown[]) => unknown).apply(p, args);
            },
            catch: (...args: unknown[]) => {
                thenCalls++;
                return (p.catch as (...a: unknown[]) => unknown).apply(p, args);
            },
        } as unknown as Promise<void>;
    } as unknown as typeof original;

    try {
        const res = await h.dispatcher.dispatch('Debugger.setBreakpointByUrl', {
            url: 'file:///app/a.ts',
            lineNumber: 3,
        }) as { breakpointId: string };
        ok(res.breakpointId, 'the breakpoint id is still returned to DevTools');
        ok(h.calls.includes('addBreakpoint'), 'the install was actually attempted');
        ok(thenCalls > 0, 'the fire-and-forget install must have a rejection handler attached');
    } finally {
        proto.installNativeBreakpoint = original as unknown as typeof original;
    }
    await new Promise((r) => setTimeout(r, 50));
});

Deno.test('debugger: setConnected(false) while paused cannot orphan the resume rejection', async () => {
    // Detach may race a failed pipe while resuming and releasing the backtrace group.
    const h = newDomain({ failCalls: new Set(['releaseObjectGroup', 'setExceptionBreakpoint']) });
    h.domain.setConnected(true);
    await h.dispatcher.dispatch('Debugger.enable', {});
    h.domain.onPaused({ reason: 'other', hitFilename: '/app/a.ts', hitLine: 1, callFrames: [] } as Parameters<DebuggerDomain['onPaused']>[0]);

    // doResume swallows releaseObjectGroup failures via releaseBacktraceQuietly, so
    // this must complete without an orphan rejection escaping.
    h.domain.setConnected(false);
    await new Promise((r) => setTimeout(r, 80));
    ok(h.calls.includes('releaseObjectGroup'), 'resume must have attempted the group release');
});

Deno.test('debugger: hitBreakpoints matches on the frame scriptId, not just hitFilename', async () => {
    const h = newDomain();
    // Non-file modules can have different DevTools URLs and engine scriptIds.
    addScript(h, 'npm:left-pad@1.3.0/index.js', 'https://esm.example/left-pad/index.js');
    h.domain.setConnected(true);
    await h.dispatcher.dispatch('Debugger.enable', {});

    const bp = await h.dispatcher.dispatch('Debugger.setBreakpointByUrl', {
        url: 'https://esm.example/left-pad/index.js',
        lineNumber: 6,
    }) as { breakpointId: string };
    ok(bp.breakpointId);

    h.events.length = 0;
    h.domain.onPaused({
        reason: 'other',
        // With no hitFilename, the top frame's scriptId must identify the hit breakpoint.
        hitFilename: '',
        hitLine: 7,
        callFrames: [{ location: { scriptId: 'npm:left-pad@1.3.0/index.js', lineNumber: 6 } }],
    } as unknown as Parameters<DebuggerDomain['onPaused']>[0]);

    await new Promise((r) => setTimeout(r, 120));
    const paused = h.events.find((e) => e.method === 'Debugger.paused');
    if (!paused) throw new Error(`no Debugger.paused emitted; saw ${h.events.map((e) => e.method).join(',') || '(none)'}`);
    strictEqual(
        JSON.stringify(paused.params.hitBreakpoints),
        JSON.stringify([bp.breakpointId]),
        'the breakpoint must be reported as hit',
    );
});

Deno.test('debugger: an unconnected pause resumes instead of stranding the main thread', () => {
    const h = newDomain();
    // Not connected: onPaused must resume immediately, or the main thread sits at a
    // safepoint forever with no frontend to release it.
    h.domain.onPaused({ reason: 'other', hitFilename: '/a.ts', hitLine: 1, callFrames: [] } as Parameters<DebuggerDomain['onPaused']>[0]);
    strictEqual(h.resumes, 1, 'an unconnected pause must resume the program');
});

// PausedSetVariable is valid only with a paused scope chain.
// Otherwise scopeNumber:2 can resolve to the real global scope.
Deno.test('debugger: setVariableValue while running is a protocol error', async () => {
    const h = newDomain();
    await h.dispatcher.dispatch('Debugger.enable', {});
    h.domain.setConnected(true);
    // Never paused. A wrong-state command must be refused, not applied to whatever
    // frame happens to sit at the paused-only offset.
    await rejects(
        () => h.dispatcher.dispatch('Debugger.setVariableValue', {
            scopeNumber: 2,
            variableName: 'SENTINEL',
            newValue: { value: 'CORRUPTED_WHILE_RUNNING' },
            callFrameId: '0',
        }),
        (error: unknown) => error instanceof CDPError && error.code === CdpErrorCode.ServerError,
        'a wrong-state command must use the -32000 family, as node does',
    );
    // The RPC must never be issued: reaching the main thread at all is the defect.
    ok(
        !h.calls.includes('setVariableValue'),
        `the setVariableValue RPC must not be sent while running, calls=${JSON.stringify(h.calls)}`,
    );
});

/**
 * Socket attachment and `Debugger.enable` are independent. Hold an early pause
 * through the --inspect-brk enable race, but bound the hold for frontends that
 * never enable Debugger. Detach clears `enabled`; only Debugger.disable disarms
 * native breakpoints, so a later session can still encounter a pause.
 */
Deno.test('debugger: a pause held with Debugger not enabled resumes itself', async () => {
    const h = newDomain();
    h.domain.setConnected(true);          // socket attached; no Debugger.enable
    h.domain.onPaused({ reason: 'other', hitFilename: '/a.ts', hitLine: 1, callFrames: [] } as Parameters<DebuggerDomain['onPaused']>[0]);

    // Holding the startup pause lets a frontend enable Debugger after attaching.
    strictEqual(h.pausedFlips.at(-1), true, 'the pause must be held, not resumed on arrival');
    strictEqual(h.resumes, 0, 'no resume while the frontend still might be coming');

    await new Promise((r) => setTimeout(r, GRACE_MS + 400));

    // A frontend that never enables Debugger must not strand serviceWhilePaused().
    strictEqual(h.resumes, 1, 'the held pause must release itself once no debugger arrives');
    strictEqual(h.pausedFlips.at(-1), false, 'rpc.setPaused must be returned to false');
    strictEqual(
        h.events.filter((e) => e.method === 'Debugger.paused').length,
        0,
        'a frontend that never enabled Debugger must not receive Debugger.paused',
    );
});

Deno.test('debugger: Debugger.enable inside the grace window still gets the pause', async () => {
    const h = newDomain();
    h.domain.setConnected(true);
    h.domain.onPaused({ reason: 'other', hitFilename: '/a.ts', hitLine: 1, callFrames: [] } as Parameters<DebuggerDomain['onPaused']>[0]);

    // This is the --inspect-brk race: the frontend enables slightly after the pause.
    await new Promise((r) => setTimeout(r, 200));
    await h.dispatcher.dispatch('Debugger.enable', {});
    await new Promise((r) => setTimeout(r, 150));   // INITIAL_PAUSE_SETTLE_MS is 50
    strictEqual(
        h.events.filter((e) => e.method === 'Debugger.paused').length,
        1,
        'the held pause must be delivered to a late-enabling frontend, not dropped',
    );
    strictEqual(h.resumes, 0, 'delivering the held pause must not also resume it');

    // Past where the grace WOULD have fired: enable must have cancelled the timer, or
    // break-on-start would resume itself out from under a frontend that is now
    // sitting at the breakpoint.
    await new Promise((r) => setTimeout(r, GRACE_MS + 400));
    strictEqual(h.resumes, 0, 'the grace timer must be cancelled once Debugger is enabled');
    strictEqual(h.pausedFlips.at(-1), true, 'the program must still be paused for the frontend');
});
