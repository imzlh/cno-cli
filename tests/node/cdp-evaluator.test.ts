import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { Evaluator } from '../../src/inspector/main/evaluator';
import { Serializer } from '../../src/inspector/main/remote-object';
import { InspectorContextRegistry, type InspectorContextRecord } from '../../src/inspector/main/context-registry';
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

Deno.test('evaluator: revoked contexts cannot publish synchronous, awaited or serialized completions', async () => {
    const registry = new InspectorContextRegistry();
    const evaluator = new Evaluator(new Serializer(), registry);
    for (const returnByValue of [false, true]) {
        let record: InspectorContextRecord;
        let remoteCalls = 0;
        record = registry.register({
            name: 'revoked', origin: '', auxData: {},
            evaluate() { record.dispose(); return 42; },
            remoteObject() { remoteCalls++; return { type: 'number', value: 42 }; },
        });
        const response = evaluator.evaluateSync({ contextId: record.id, expression: '42', returnByValue });
        ok(response.exceptionDetails, 'a synchronous callback must not publish after revoking itself');
        strictEqual(remoteCalls, 0, 'a revoked adapter must not serialize the result or its error');
    }
    for (const operation of ['evaluate', 'callFunctionOn', 'runScript', 'awaitPromise'] as const) {
        const pending = Promise.withResolvers<number>();
        let remoteCalls = 0;
        const record = registry.register({
            name: operation, origin: '', auxData: {},
            evaluate: () => pending.promise,
            callFunctionOn: () => pending.promise,
            compile: () => () => pending.promise,
            awaitPromise: () => pending.promise,
            resolveObject: () => pending.promise,
            remoteObject() { remoteCalls++; return { type: 'object', subtype: 'promise', objectId: 'pending' }; },
        });
        let response: Promise<EvaluateResponse>;
        const options = { contextId: record.id, awaitPromise: true, returnByValue: true };
        if (operation === 'evaluate') response = evaluator.evaluate({ ...options, expression: 'pending' });
        else if (operation === 'callFunctionOn') response = evaluator.callFunctionOn({ ...options, functionDeclaration: 'function() {}' });
        else if (operation === 'runScript') {
            const compiled = await evaluator.compileScript({ contextId: record.id, expression: 'pending' });
            ok(compiled.scriptId);
            response = evaluator.runScript({ ...options, scriptId: compiled.scriptId });
        } else {
            const object = registry.trackObject(record, record.remoteObject!(pending.promise));
            ok(object.objectId);
            response = evaluator.awaitPromise({ ...options, promiseObjectId: object.objectId });
        }
        const before = remoteCalls;
        record.dispose();
        pending.resolve(42);
        ok((await response).exceptionDetails, operation + ' must reject completion after revocation');
        strictEqual(remoteCalls, before, operation + ' must not reenter a revoked adapter');
    }
    let record: InspectorContextRecord;
    record = registry.register({
        name: 'getter', origin: '', auxData: {},
        evaluate: () => ({ get value() { record.dispose(); return 42; } }),
    });
    const response = await evaluator.evaluate({ contextId: record.id, expression: 'object', returnByValue: true });
    ok(response.exceptionDetails, 'serialization getters must not publish a revoked context result');
    let calls = 0;
    record = registry.register({
        name: 'arguments', origin: '', auxData: {}, evaluate: () => undefined,
        remoteObject: () => ({ type: 'object', objectId: 'argument' }),
        resolveObject() { record.dispose(); return {}; },
        callFunctionOn() { calls++; return 42; },
    });
    const argument = registry.trackObject(record, record.remoteObject!({}));
    const called = await evaluator.callFunctionOn({
        contextId: record.id, functionDeclaration: 'function(value) { return value }', arguments: [{ objectId: argument.objectId }],
    });
    ok(called.exceptionDetails);
    strictEqual(calls, 0, 'argument resolution must not call into a revoked context');
    for (const grouped of [false, true]) {
        const released: string[] = [];
        record = registry.register({
            name: 'serializer', origin: '', auxData: {}, evaluate: () => ({}),
            remoteObject() { record.dispose(); return { type: 'object', objectId: 'late' }; },
            releaseObject: grouped ? undefined : id => { released.push(id); },
            releaseObjectGroup: group => { released.push('group:' + group); },
        });
        const response = await evaluator.evaluate({ contextId: record.id, expression: 'object', objectGroup: 'owned' });
        ok(response.exceptionDetails);
        strictEqual(released.join(','), grouped ? 'group:owned' : 'late', 'revoked serialization must release newly returned handles');
    }
    record = registry.register({
        name: 'fallback-serializer', origin: '', auxData: {},
        evaluate: () => ({ get constructor() { record.dispose(); return Object; } }),
    });
    const fallback = await evaluator.evaluate({ contextId: record.id, expression: 'object' });
    ok(fallback.exceptionDetails);
    strictEqual(record.resolveObject!('cno.ctx.' + record.id + ':obj:1'), undefined, 'fallback serialization must not repopulate a disposed store');
});

Deno.test('evaluator: native contexts compile once and receive realm-owned by-value arguments', async () => {
    const engine = import.meta.use('engine');
    const debug = import.meta.use('debug');
    let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox();
    const nativeContextId = debug.getContextId(sandbox.global);
    const registry = new InspectorContextRegistry();
    const evaluator = new Evaluator(new Serializer(), registry);
    registry.reconcile();
    const automatic = registry.contextForNativeContext(nativeContextId)!;
    ok(automatic);
    const sibling = new engine.Sandbox();
    const registered = registry.register({
        name: 'registered', origin: '', auxData: {}, nativeContextId: debug.getContextId(sibling.global),
        evaluate: (expression, sourceURL) => sibling.call(expression, sourceURL),
    });
    try {
        const declaration = `function(value, reference, absent, negativeZero, infinite, huge) {
            value.items.push(7);
            return [value instanceof Object, value.nested instanceof Object, value.items instanceof Array,
                value.__proto__.marker, Object.getPrototypeOf(value) === Object.prototype,
                reference === globalThis, absent === undefined, Object.is(negativeZero, -0),
                infinite === Infinity, huge === 42n, this === globalThis];
        }`;
        const value = JSON.parse('{"nested":{},"items":[],"__proto__":{"marker":9}}');
        const reference = await evaluator.evaluate({ contextId: automatic.id, expression: 'globalThis' });
        const options = {
            contextId: automatic.id, functionDeclaration: declaration, returnByValue: true,
            arguments: [{ value }, { objectId: reference.result.objectId }, {},
                { unserializableValue: '-0' }, { unserializableValue: 'Infinity' }, { unserializableValue: '42n' }],
        };
        for (const response of [await evaluator.callFunctionOn(options), evaluator.callFunctionOnSync(options)]) {
            strictEqual(response.exceptionDetails, undefined);
            strictEqual(JSON.stringify(response.result.value), '[true,true,true,9,true,true,true,true,true,true,true]');
        }
        deepStrictEqual(value.items, []);
        const source = 'globalThis.runs = (globalThis.runs || 0) + 1; runs';
        const compiled = await evaluator.compileScript({ contextId: automatic.id, expression: source, sourceURL: 'native-runtime.js', persistScript: true });
        ok(compiled.scriptId);
        strictEqual(sandbox.call('typeof runs'), 'undefined');
        const first = await evaluator.runScript({ contextId: automatic.id, scriptId: compiled.scriptId, returnByValue: true });
        strictEqual(first.exceptionDetails, undefined);
        strictEqual(first.result.value, 1);
        const second = evaluator.runScriptSync({ uniqueContextId: automatic.uniqueId, scriptId: compiled.scriptId, returnByValue: true });
        strictEqual(second.exceptionDetails, undefined);
        strictEqual(second.result.value, 2);
        const rejected = await evaluator.compileScript({ contextId: automatic.id, expression: 'runs = 99; {' });
        ok(rejected.exceptionDetails);
        strictEqual(sandbox.call('runs'), 2);
        const wrong = evaluator.runScriptSync({ contextId: 1, scriptId: compiled.scriptId });
        ok(wrong.exceptionDetails);
        const siblingCompiled = await evaluator.compileScript({ contextId: registered.id, expression: 'let lexical = 42; lexical', persistScript: true });
        ok(siblingCompiled.scriptId);
        strictEqual(evaluator.runScriptSync({ scriptId: siblingCompiled.scriptId }).result.value, 42);
        ok((await registered.globalLexicalScopeNames!()).includes('lexical'));
        ok(evaluator.runScriptSync({ contextId: automatic.id, scriptId: siblingCompiled.scriptId }).exceptionDetails);
        sandbox = null;
        engine.gc.run();
        const stale = evaluator.runScriptSync({ scriptId: compiled.scriptId });
        ok(stale.exceptionDetails);
    } finally {
        registry.disposeAll();
    }
});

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

Deno.test('evaluator: repeated compiles evict the oldest persisted scripts', async () => {
    const { evaluator } = newEvaluator();
    const ids = Array.from({ length: 400 }, (_entry, index) => {
        const { scriptId } = compile(evaluator, `${index} + 1`);
        ok(scriptId, 'every compile must succeed');
        return scriptId;
    });
    strictEqual(new Set(ids).size, 400, 'every compile must get its own id');
    const evicted = await evaluator.runScript({ scriptId: ids[143] });
    strictEqual(evicted.exceptionDetails?.text, `unknown scriptId: ${ids[143]}`);
    for (const index of [144, 399]) {
        const retained = await evaluator.runScript({ scriptId: ids[index] });
        strictEqual(retained.exceptionDetails, undefined);
        strictEqual(retained.result.value, index + 1);
    }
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
    strictEqual(serializer.getProperties(id, 'grp', false, true).result.length, 2);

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

Deno.test('evaluator: native completions preserve primitives and object expressions', async () => {
    const { evaluator } = newEvaluator();
    const num = await evaluator.evaluate({ expression: '1+1' });
    strictEqual(num.result?.type, 'number');
    strictEqual(num.result?.value, 2);
    for (const [expression, expected] of [
        ['({a:1})', '{"a":1}'],
        ['{a:1}', '{"a":1}'],
        ['{value:{a:1}}', '{"value":{"a":1}}'],
        ['{__cnoCapturedCompletion__:{a:1}}', '{"__cnoCapturedCompletion__":{"a":1}}'],
    ]) {
        const obj = await evaluator.evaluate({ expression, returnByValue: true });
        strictEqual(JSON.stringify(obj.result?.value), expected, expression);
    }
});

Deno.test('evaluator: compilation selects fallback without retrying runtime errors', async () => {
    const { evaluator } = newEvaluator();
    try {
        for (const [expression, expected] of [
            ['var __evStmt = 5; __evStmt * 2', 10],
            ['__evStmt += 1; __evStmt', 6],
            ['let __cnoInspectorLexical = 7; __cnoInspectorLexical', 7],
            ['__cnoInspectorLexical += 1; __cnoInspectorLexical', 8],
            ['var __evStmt = 1;' + '\n'.repeat(8000) + '42', 42],
            ['var __evStmt = /;/.test(";"); __evStmt ? 42 : 0', 42],
            ['if (true) { 42 }', 42],
            ['try { 42 } finally { 99 }', 42],
            ['var __evStmt = 3; `answer ${__evStmt}`', 'answer 3'],
        ] as const) {
            const response = await evaluator.evaluate({ expression });
            strictEqual(response.exceptionDetails, undefined, expression.slice(0, 100));
            strictEqual(response.result?.value, expected, expression.slice(0, 100));
        }
        for (const expression of [
            '(() => { globalThis.__cnoEvalAttempts++; throw new SyntaxError("runtime failure"); })()',
            '(() => { globalThis.__cnoEvalAttempts++; throw new Error("Unexpected runtime failure"); })()',
            'await (async () => { globalThis.__cnoEvalAttempts++; throw new SyntaxError("runtime failure"); })()',
            'var __evStmt = 1; globalThis.__cnoEvalAttempts++; throw new SyntaxError("runtime failure")',
        ]) {
            Reflect.set(globalThis, '__cnoEvalAttempts', 0);
            const response = await evaluator.evaluate({ expression });
            ok(response.exceptionDetails, `runtime error was lost: ${JSON.stringify(response)}`);
            ok(response.exceptionDetails.text.includes('runtime failure'));
            strictEqual(Reflect.get(globalThis, '__cnoEvalAttempts'), 1, expression);
        }
        Reflect.set(globalThis, '__cnoEvalAttempts', 0);
        const invalid = await evaluator.evaluate({ expression: 'globalThis.__cnoEvalAttempts++; const =' });
        ok(invalid.exceptionDetails);
        strictEqual(Reflect.get(globalThis, '__cnoEvalAttempts'), 0);
    } finally {
        Reflect.deleteProperty(globalThis, '__cnoEvalAttempts');
        Reflect.deleteProperty(globalThis, '__evStmt');
    }
});

Deno.test('evaluator: concurrent native completions preserve pending promise identities', async () => {
    const { evaluator, serializer } = newEvaluator();
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    Reflect.set(globalThis, '__cnoInspectorPending', [first.promise, second.promise]);
    const deadline = setTimeout(() => { first.resolve(-1); second.resolve(-1); }, 1000);
    try {
        let thenReads = 0;
        let thenCalls = 0;
        const thenable = { get then() {
            thenReads++;
            return (resolve: (value: number) => void) => { thenCalls++; resolve(9); };
        } };
        Reflect.set(globalThis, '__cnoInspectorThenable', thenable);
        for (const expression of ['globalThis.__cnoInspectorThenable', 'void 0; globalThis.__cnoInspectorThenable']) {
            for (const options of [{}, { awaitPromise: false }]) {
                const response = await evaluator.evaluate({ expression, ...options });
                strictEqual(response.exceptionDetails, undefined);
                ok(response.result?.objectId);
                strictEqual(serializer.resolve(response.result.objectId), thenable);
                strictEqual(thenReads, 0);
                strictEqual(thenCalls, 0);
            }
        }
        const adopted = await evaluator.evaluate({ expression: 'globalThis.__cnoInspectorThenable', awaitPromise: true });
        strictEqual(adopted.result?.value, 9);
        strictEqual(thenCalls, 1);
        const responses = await Promise.all([
            evaluator.evaluate({ expression: 'globalThis.__cnoInspectorPending[0]', awaitPromise: false }),
            evaluator.evaluate({ expression: 'void 0; globalThis.__cnoInspectorPending[1]', awaitPromise: false }),
        ]);
        for (const [index, response] of responses.entries()) {
            strictEqual(response.exceptionDetails, undefined);
            strictEqual(response.result?.subtype, 'promise');
            ok(response.result?.objectId);
            strictEqual(serializer.resolve(response.result.objectId), [first.promise, second.promise][index]);
        }
        let firstFinished = false;
        const firstEvaluation = evaluator.evaluate({ expression: 'await globalThis.__cnoInspectorPending[0] + 10' })
            .then(response => { firstFinished = true; return response; });
        const secondEvaluation = evaluator.evaluate({ expression: 'void 0; await globalThis.__cnoInspectorPending[1] + 20' });
        second.resolve(7);
        strictEqual((await secondEvaluation).result?.value, 27);
        strictEqual(firstFinished, false);
        first.resolve(3);
        strictEqual((await firstEvaluation).result?.value, 13);
        const awaited = await evaluator.evaluate({ expression: 'void 0; globalThis.__cnoInspectorPending[1]', awaitPromise: true });
        strictEqual(awaited.result?.value, 7);
    } finally {
        clearTimeout(deadline);
        first.resolve(0);
        second.resolve(0);
        Reflect.deleteProperty(globalThis, '__cnoInspectorPending');
        Reflect.deleteProperty(globalThis, '__cnoInspectorThenable');
    }
});

Deno.test('evaluator: top-level await retains its completion value', async () => {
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
        ['globalThis.__abortReq = 1', 1],
        ['import("node:os").then(m => typeof m.platform)', 'function'],
        ['await Promise.resolve(1)', 1],
        ['(async () => (await import("node:path")).posix.join("a","b"))()', 'a/b'],
    ] as const;
    try {
        for (const [expression, expected] of shapes) {
            const response = await evaluator.evaluate({ expression, awaitPromise: true });
            strictEqual(response.exceptionDetails, undefined, expression);
            strictEqual(response.result?.value, expected, expression);
        }
    } finally {
        Reflect.deleteProperty(globalThis, '__abortReq');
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
