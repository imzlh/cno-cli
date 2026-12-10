import { ok, strictEqual } from 'node:assert';
import { Evaluator } from '../../src/inspector/main/evaluator';
import { Serializer } from '../../src/inspector/main/remote-object';
import { RuntimeDomain } from '../../src/inspector/domains/runtime';
import type { EvaluateResponse } from '../../src/inspector/shared/cdp';
import type { RpcParams } from '../../src/inspector/shared/rpc-contract';
import type { WorkerEndpoint } from '../../src/inspector/transport/worker-endpoint';
import { CDPDispatcher } from '../../src/inspector/worker/dispatcher';

function newEvaluator(): { evaluator: Evaluator; serializer: Serializer } {
    const serializer = new Serializer();
    return { evaluator: new Evaluator(serializer), serializer };
}

function compile(evaluator: Evaluator, expression: string, persistScript = true): ReturnType<Evaluator['compileScript']> {
    return evaluator.compileScript({ expression, sourceURL: 'test.js', persistScript });
}

Deno.test('evaluator: runScript on an unknown scriptId is an error, not a crash', async () => {
    const { evaluator } = newEvaluator();
    const run = await evaluator.runScript({ scriptId: 'script:does-not-exist' });
    ok(run.exceptionDetails, `an unknown scriptId must report an exception, got ${JSON.stringify(run)}`);
});

Deno.test('evaluator: a syntax error compiles to exceptionDetails, not a throw', () => {
    const { evaluator } = newEvaluator();
    const compiled = compile(evaluator, '{{{');
    ok(compiled.exceptionDetails, 'a syntax error must be reported as exceptionDetails');
    strictEqual(compiled.scriptId, undefined, 'a failed compile must not hand back a scriptId');
});

Deno.test('evaluator: a non-persisted script is consumed by its first run', async () => {
    const { evaluator } = newEvaluator();
    const compiled = compile(evaluator, '41 + 1', false);
    if (!compiled.scriptId) throw new Error(`compile failed: ${JSON.stringify(compiled)}`);
    const first = await evaluator.runScript({ scriptId: compiled.scriptId });
    strictEqual(first.result?.value, 42);
    const second = await evaluator.runScript({ scriptId: compiled.scriptId });
    ok(second.exceptionDetails, 'a consumed scriptId must not run twice');
});

Deno.test('evaluator: repeated compiles do not grow the script table without bound', () => {
    const { evaluator } = newEvaluator();
    // CDP has no releaseScript command, so persisted compiled modules need a bounded cache.
    const ids = new Set<string>();
    for (let i = 0; i < 400; i++) {
        const compiled = compile(evaluator, `${i} + 1`);
        if (compiled.scriptId) ids.add(compiled.scriptId);
    }
    strictEqual(ids.size, 400, 'every compile must get its own id');
    const live = evaluator.compiledScriptCount();
    ok(live <= 256, `compiled scripts must be bounded, held ${live} after 400 compiles`);
});

// ------------------------------------------------- released-handle contract

Deno.test('evaluator: callFunctionOn on a released objectId reports failure', async () => {
    const { evaluator, serializer } = newEvaluator();
    const id = serializer.add({ v: 7 }, 'grp');
    // Works while live.
    const live = await evaluator.callFunctionOn({
        objectId: id,
        functionDeclaration: 'function(){ return this.v }',
    });
    strictEqual(live.result?.value, 7, `expected 7 while live, got ${JSON.stringify(live)}`);

    serializer.release(id);
    const dead = await evaluator.callFunctionOn({
        objectId: id,
        functionDeclaration: 'function(){ return this === undefined ? "ran-on-undefined" : "ran" }',
    });
    ok(dead.exceptionDetails, `a stale objectId must report an exception, got ${JSON.stringify(dead)}`);
    ok(
        String(dead.exceptionDetails?.text).includes('Could not find object'),
        `message should name the missing object, got ${dead.exceptionDetails?.text}`,
    );
});

Deno.test('evaluator: callFunctionOn with an unknown objectId does not run the function', async () => {
    const { evaluator } = newEvaluator();
    const res = await evaluator.callFunctionOn({
        objectId: 'obj:99999',
        functionDeclaration: 'function(){ globalThis.__cnoLeakProbe = 1; return 1 }',
    });
    ok(res.exceptionDetails, 'an unknown objectId must not dispatch the call');
    strictEqual(
        (globalThis as Record<string, unknown>).__cnoLeakProbe,
        undefined,
        'the function body must never have executed',
    );
});

Deno.test('evaluator: callFunctionOn with no objectId still runs (global receiver)', async () => {
    const { evaluator } = newEvaluator();
    // The guard must only reject a *supplied* id that does not resolve; omitting
    // objectId entirely is legal CDP and must keep working.
    const res = await evaluator.callFunctionOn({
        functionDeclaration: 'function(){ return 5 }',
    });
    strictEqual(res.result?.value, 5, `expected 5, got ${JSON.stringify(res)}`);
});

Deno.test('cdp: callFunctionOn preserves pending promises unless awaitPromise is true', async () => {
    const { evaluator, serializer } = newEvaluator();
    const dispatcher = new CDPDispatcher();
    const rpc = {
        isPaused: () => false,
        call: (method: string, params: RpcParams['callFunctionOn']) => {
            strictEqual(method, 'callFunctionOn');
            return evaluator.callFunctionOn(params);
        },
    } as unknown as WorkerEndpoint;
    new RuntimeDomain(dispatcher, () => {}, rpc);
    const pending = Promise.withResolvers<number>();
    const objectId = serializer.add(pending.promise, 'call-promise');
    const params = { functionDeclaration: 'function(value) { return value; }', arguments: [{ objectId }] };
    const deadline = setTimeout(() => pending.resolve(42), 1000);
    try {
        for (const options of [{}, { awaitPromise: false }]) {
            const response = await dispatcher.dispatch('Runtime.callFunctionOn', { ...params, ...options }) as EvaluateResponse;
            const result = response.result;
            ok(result);
            strictEqual(result.subtype, 'promise');
            ok(result.objectId);
            strictEqual(serializer.resolve(result.objectId), pending.promise);
        }
        const response = dispatcher.dispatch('Runtime.callFunctionOn', { ...params, awaitPromise: true });
        pending.resolve(42);
        const result = (await response as EvaluateResponse).result;
        ok(result);
        strictEqual(result.type, 'number');
        strictEqual(result.value, 42);
    } finally {
        clearTimeout(deadline);
        pending.resolve(42);
    }
});

Deno.test('serializer: a released id does not resolve to a live value', () => {
    const serializer = new Serializer();
    const target = { a: 1 };
    const id = serializer.add(target, 'grp');
    strictEqual(serializer.resolve(id), target);
    serializer.release(id);
    strictEqual(serializer.has(id), false, 'a released id must not be present');
    strictEqual(serializer.resolve(id), undefined, 'a released id must not resolve');
});

Deno.test('serializer: ids are never reused after release', () => {
    const serializer = new Serializer();
    // A reused id would let a stale DevTools reference silently address a DIFFERENT
    // object — the released-handle-reuse hazard. The seq counter only ever advances.
    const first = serializer.add({ tag: 'first' }, 'grp');
    serializer.release(first);
    const seen = new Set<string>([first]);
    for (let i = 0; i < 100; i++) {
        const id = serializer.add({ i }, 'grp');
        ok(!seen.has(id), `id ${id} was reused after release`);
        seen.add(id);
        serializer.release(id);
    }
});

Deno.test('serializer: getProperties on a released id is empty, not an error', () => {
    const serializer = new Serializer();
    const id = serializer.add({ a: 1, b: 2 }, 'grp');
    strictEqual(serializer.getProperties(id, 'grp').result.length, 2);

    serializer.release(id);
    // Scope-object requests can race release of the backtrace group on resume.
    // Return an empty list for stale handles; callFunctionOn must still reject them.
    strictEqual(serializer.getProperties(id, 'grp').result.length, 0);
});

Deno.test('evaluator: awaitPromise:false returns the Promise, it does not resolve it', async () => {
    const { evaluator } = newEvaluator();
    // Async completion values must be boxed so awaitPromise:false can preserve the Promise.
    const r = await evaluator.evaluate({
        expression: 'new Promise(r=>setTimeout(()=>r(99),200))',
        awaitPromise: false,
    });
    strictEqual(r.result?.type, 'object', `expected an unresolved Promise, got ${JSON.stringify(r)}`);
    strictEqual(r.result?.subtype, 'promise', `expected subtype promise, got ${JSON.stringify(r)}`);
    strictEqual(r.result?.className, 'Promise');
    ok(r.result?.objectId, 'DevTools needs an objectId to expand the pending Promise');
    // The resolved value must NOT have leaked into the reply.
    strictEqual(r.result?.value, undefined, `the Promise must not be resolved: ${JSON.stringify(r)}`);
});

Deno.test('evaluator: awaitPromise:true still resolves the Promise', async () => {
    const { evaluator } = newEvaluator();
    const r = await evaluator.evaluate({
        expression: 'new Promise(r=>setTimeout(()=>r(99),200))',
        awaitPromise: true,
    });
    strictEqual(r.result?.type, 'number', `expected the resolved value, got ${JSON.stringify(r)}`);
    strictEqual(r.result?.value, 99);
});

Deno.test('evaluator: a non-promise value is unaffected by the completion box', async () => {
    const { evaluator } = newEvaluator();
    // Guard against the box leaking into the reply as a wrapper object.
    const num = await evaluator.evaluate({ expression: '1+1' });
    strictEqual(num.result?.type, 'number');
    strictEqual(num.result?.value, 2);
    const obj = await evaluator.evaluate({ expression: '({a:1})', returnByValue: true });
    // If the box leaked, this would be {__cnoCapturedCompletion__:{a:1}}.
    strictEqual(JSON.stringify(obj.result?.value), '{"a":1}', `box leaked into the result: ${JSON.stringify(obj)}`);
});

Deno.test('evaluator: compilation selects fallback without retrying runtime errors', async () => {
    const { evaluator } = newEvaluator();
    // The multi-statement fallback builds its completion box inside the VM.
    const r = await evaluator.evaluate({ expression: 'var __evStmt = 5; __evStmt * 2' });
    strictEqual(r.result?.type, 'number', `statement fallback lost its value: ${JSON.stringify(r)}`);
    strictEqual(r.result?.value, 10);
    try {
        for (const expression of [
            '(() => { globalThis.__cnoEvalAttempts++; throw new SyntaxError("runtime failure"); })()',
            '(() => { globalThis.__cnoEvalAttempts++; throw new Error("Unexpected runtime failure"); })()',
            'await (async () => { globalThis.__cnoEvalAttempts++; throw new SyntaxError("runtime failure"); })()',
        ]) {
            Reflect.set(globalThis, '__cnoEvalAttempts', 0);
            const response = await evaluator.evaluate({ expression });
            ok(response.exceptionDetails, `runtime error was lost: ${JSON.stringify(response)}`);
            ok(response.exceptionDetails.text.includes('runtime failure'));
            strictEqual(Reflect.get(globalThis, '__cnoEvalAttempts'), 1, expression);
        }
    } finally {
        Reflect.deleteProperty(globalThis, '__cnoEvalAttempts');
    }
});

Deno.test('evaluator: the statement fallback honours awaitPromise:false too', async () => {
    const { evaluator } = newEvaluator();
    // The fallback IIFE is async, so its return value is adopted as well -- which is
    // why the box has to be constructed inside the IIFE rather than around it.
    const r = await evaluator.evaluate({
        expression: 'var __evP = 1; new Promise(r=>setTimeout(()=>r(7),150))',
        awaitPromise: false,
    });
    strictEqual(r.result?.subtype, 'promise', `fallback resolved the Promise anyway: ${JSON.stringify(r)}`);
    strictEqual(r.result?.value, undefined);
});

Deno.test('evaluator: top-level await still works through the box', async () => {
    const { evaluator } = newEvaluator();
    // A top-level await expression is not a Promise once evaluated, so it must come
    // back as the awaited value regardless of awaitPromise.
    const r = await evaluator.evaluate({ expression: 'await Promise.resolve(41) + 1' });
    strictEqual(r.result?.type, 'number', `top-level await broke: ${JSON.stringify(r)}`);
    strictEqual(r.result?.value, 42);
});

Deno.test('evaluator: runScript honours awaitPromise', async () => {
    const { evaluator } = newEvaluator();
    const compiled = compile(evaluator, 'Promise.resolve(5)');
    if (!compiled.scriptId) throw new Error(`compile failed: ${JSON.stringify(compiled)}`);
    const run = await evaluator.runScript({
        scriptId: compiled.scriptId,
        awaitPromise: true,
        returnByValue: true,
    });
    strictEqual(run.result?.type, 'number', `awaitPromise was ignored: ${JSON.stringify(run)}`);
    strictEqual(run.result?.value, 5);
});

Deno.test('evaluator: runScript without awaitPromise reports the Promise', async () => {
    const { evaluator } = newEvaluator();
    // The complement: absent the flag, the Promise handle is what DevTools gets.
    const compiled = compile(evaluator, 'Promise.resolve(5)');
    if (!compiled.scriptId) throw new Error(`compile failed: ${JSON.stringify(compiled)}`);
    const run = await evaluator.runScript({ scriptId: compiled.scriptId });
    strictEqual(run.result?.subtype, 'promise', `expected the Promise handle, got ${JSON.stringify(run)}`);
});

Deno.test('evaluator: evaluation cannot abort on a re-entrant module shape', async () => {
    const { evaluator } = newEvaluator();
    // Re-entrant module evaluation must not abort the test process.
    const shapes = [
        'globalThis.__abortReq = 1',
        'import("node:os").then(m => typeof m.platform)',
        'await Promise.resolve(1)',
        '(async () => (await import("node:path")).join("a","b"))()',
    ];
    for (const expression of shapes) {
        const r = await evaluator.evaluate({ expression, awaitPromise: true });
        ok(r.result !== undefined, `no result for ${expression}: ${JSON.stringify(r)}`);
    }
    // Concurrent runScript on ONE persisted scriptId: both reach .eval() on the same
    // engine.Module, the second while the first may still be evaluating.
    const compiled = compile(evaluator, 'new Promise(r=>setTimeout(()=>r("done"),150))');
    if (!compiled.scriptId) throw new Error(`compile failed: ${JSON.stringify(compiled)}`);
    const q = { scriptId: compiled.scriptId, awaitPromise: true, returnByValue: true };
    const [a, b, c] = await Promise.all([
        evaluator.runScript(q),
        evaluator.runScript(q),
        evaluator.runScript(q),
    ]);
    for (const [i, r] of [a, b, c].entries()) {
        strictEqual(r.result?.value, 'done', `concurrent runScript ${i} disagreed: ${JSON.stringify(r)}`);
    }
});
