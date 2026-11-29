import { strictEqual, ok, throws, deepStrictEqual } from 'node:assert';
import {
    EventEmitter,
    EventEmitterAsyncResource,
    addAbortListener,
    captureRejectionSymbol,
    errorMonitor,
    getEventListeners,
    getMaxListeners,
    listenerCount,
    on,
    once,
    setMaxListeners,
} from 'node:events';

// --- 1. once() fires exactly once -------------------------------------------

Deno.test('events: once fires exactly once', () => {
    const ee = new EventEmitter();
    let n = 0;
    ee.once('e', () => { n++; });
    ee.emit('e');
    ee.emit('e');
    ee.emit('e');
    strictEqual(n, 1);
});

// --- 2. prependListener runs before normal listeners ------------------------

Deno.test('events: prependListener runs first', () => {
    const ee = new EventEmitter();
    const order: string[] = [];
    ee.on('e', () => order.push('a'));
    ee.prependListener('e', () => order.push('b'));
    ee.emit('e');
    strictEqual(order.join(','), 'b,a');
});

// --- 3. prependOnceListener runs first and only once ------------------------

Deno.test('events: prependOnceListener runs first and once', () => {
    const ee = new EventEmitter();
    const order: string[] = [];
    ee.on('e', () => order.push('a'));
    ee.prependOnceListener('e', () => order.push('b'));
    ee.emit('e');
    ee.emit('e');
    strictEqual(order.join(','), 'b,a,a');
});

// --- 4. removeListener removes a specific listener --------------------------

Deno.test('events: removeListener removes only the matching listener', () => {
    const ee = new EventEmitter();
    const a = () => {};
    const b = () => {};
    ee.on('e', a);
    ee.on('e', b);
    strictEqual(ee.listenerCount('e'), 2);
    ee.removeListener('e', a);
    strictEqual(ee.listenerCount('e'), 1);
    ok(ee.listeners('e').includes(b));
    ok(!ee.listeners('e').includes(a));
});

// --- 5. removeAllListeners clears all events --------------------------------

Deno.test('events: removeAllListeners clears all events', () => {
    const ee = new EventEmitter();
    ee.on('a', () => {});
    ee.on('b', () => {});
    ee.removeAllListeners();
    strictEqual(ee.listenerCount('a'), 0);
    strictEqual(ee.listenerCount('b'), 0);
});

// --- 6. setMaxListeners / getMaxListeners -----------------------------------

Deno.test('events: setMaxListeners updates the limit', () => {
    const ee = new EventEmitter();
    ee.setMaxListeners(25);
    strictEqual(ee.getMaxListeners(), 25);
});

// --- 7. defaultMaxListeners is 10 -------------------------------------------

Deno.test('events: defaultMaxListeners is 10', () => {
    strictEqual(EventEmitter.defaultMaxListeners, 10);
});

// --- 8. emit returns true when listeners exist, false otherwise -------------

Deno.test('events: emit returns boolean indicating listeners', () => {
    const ee = new EventEmitter();
    strictEqual(ee.emit('x'), false);
    ee.on('x', () => {});
    strictEqual(ee.emit('x'), true);
});

// --- 9. on() async iterator yields events -----------------------------------

Deno.test('events: on() async iterator yields events', async () => {
    const ee = new EventEmitter();
    const collected: number[] = [];
    const ac = new AbortController();
    setTimeout(() => {
        ee.emit('data', 1);
        ee.emit('data', 2);
        ac.abort();
    }, 10);
    try {
        for await (const [value] of on(ee, 'data', { signal: ac.signal })) {
            collected.push(value as number);
        }
    } catch (err: any) {
        strictEqual(err?.name, 'AbortError');
    }
    strictEqual(collected.join(','), '1,2');
});

// --- 10. on() yields full argument arrays and cleans up on return -----------

Deno.test('events: on() async iterator preserves all event arguments', async () => {
    const ee = new EventEmitter();
    const iter = on(ee, 'data');
    ee.emit('data', 1, 2);
    ee.emit('data', 'x');

    const first = await iter.next();
    ok(Array.isArray(first.value));
    strictEqual(first.done, false);
    strictEqual(first.value[0], 1);
    strictEqual(first.value[1], 2);

    const second = await iter.next();
    ok(Array.isArray(second.value));
    strictEqual(second.done, false);
    strictEqual(second.value[0], 'x');
    strictEqual(second.value.length, 1);

    await iter.return?.();
    strictEqual(ee.listenerCount('data'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

// --- 11. once() promise resolves on first emit -----------------------------

Deno.test('events: once(ee, name) returns a promise resolving on emit', async () => {
    const ee = new EventEmitter();
    const p = once(ee, 'ready');
    setTimeout(() => ee.emit('ready', 42), 10);
    const [value] = await p;
    strictEqual(value, 42);
});

Deno.test('events upstream: once and on support EventTarget', async () => {
    const target = new EventTarget();
    const ready = once(target, 'ready');
    target.dispatchEvent(new Event('ready'));
    const [event] = await ready;
    ok(event instanceof Event);
    strictEqual(event.type, 'ready');

    const iter = on(target, 'data');
    target.dispatchEvent(new Event('data'));
    const first = await iter.next();
    strictEqual(first.done, false);
    ok(first.value[0] instanceof Event);
    strictEqual(first.value[0].type, 'data');
    await iter.return?.();
});

Deno.test('events upstream: EventTarget once rejects on abort and removes listener', async () => {
    const target = new EventTarget();
    const ac = new AbortController();
    const promise = once(target, 'ready', { signal: ac.signal });
    ac.abort('stop');

    let err: any;
    try {
        await promise;
    } catch (e) {
        err = e;
    }

    ok(err);
    strictEqual(err.name, 'AbortError');
    strictEqual(err.code, 'ABORT_ERR');
    strictEqual(err.cause, 'stop');
    strictEqual(getEventListeners(target, 'ready').length, 0);
});

// --- 12. once() rejects on error before target event -----------------------

Deno.test('events: once rejects if error fires before the target event', async () => {
    const ee = new EventEmitter();
    const p = once(ee, 'ready');
    ee.emit('error', new Error('boom'));

    let err: Error | null = null;
    try {
        await p;
    } catch (e) {
        err = e as Error;
    }

    ok(err, 'once promise must reject on error');
    strictEqual(err!.message, 'boom');
    strictEqual(ee.listenerCount('ready'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

// --- 13. on() throws immediately for an already-aborted signal ------------

Deno.test('events: on throws synchronously for an already-aborted signal', () => {
    const ee = new EventEmitter();
    const ac = new AbortController();
    ac.abort('stop');

    let err: any;
    try {
        on(ee, 'data', { signal: ac.signal });
    } catch (e) {
        err = e;
    }

    ok(err, 'on() must throw for an already-aborted signal');
    strictEqual(err?.name, 'AbortError');
    strictEqual(err?.code, 'ABORT_ERR');
    strictEqual(err?.cause, 'stop');
    strictEqual(ee.listenerCount('data'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

Deno.test('events: once rejects with AbortError for an already-aborted signal', async () => {
    const ee = new EventEmitter();
    const ac = new AbortController();
    ac.abort('stop');

    let err: any;
    try {
        await once(ee, 'data', { signal: ac.signal });
    } catch (e) {
        err = e;
    }

    ok(err, 'once() must reject for an already-aborted signal');
    strictEqual(err?.name, 'AbortError');
    strictEqual(err?.code, 'ABORT_ERR');
    strictEqual(err?.cause, 'stop');
    strictEqual(ee.listenerCount('data'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

// --- 15. getEventListeners returns registered listeners --------------------

Deno.test('events: getEventListeners returns array', () => {
    const ee = new EventEmitter();
    const fn = () => {};
    ee.on('e', fn);
    const list = getEventListeners(ee, 'e') as unknown as { listeners?: unknown[] } | unknown[];
    const arr = Array.isArray(list) ? list : (list as { listeners: unknown[] }).listeners;
    ok(Array.isArray(arr));
});

// --- 16. rawListeners exposes once wrappers --------------------------------

Deno.test('events: rawListeners exposes once wrapper with original listener', () => {
    const ee = new EventEmitter();
    const fn = () => {};
    ee.once('ready', fn);

    const raw = ee.rawListeners('ready');
    strictEqual(raw.length, 1);
    ok(raw[0] !== fn, 'raw once listener must be the wrapper');
    strictEqual((raw[0] as any).listener, fn);
    strictEqual(ee.listeners('ready')[0], fn);
});

// --- 17. newListener / removeListener meta-events --------------------------

Deno.test('events: newListener fires before listener is added', () => {
    const ee = new EventEmitter();
    let countDuringNewListener = -1;
    const fn = () => {};
    ee.on('newListener', (name) => {
        if (name === 'e') countDuringNewListener = ee.listenerCount('e');
    });
    ee.on('e', fn);
    strictEqual(countDuringNewListener, 0);
});

Deno.test('events: meta-events are skipped when unobserved on emit-overriding subclasses', () => {
    class StrictEmitter extends EventEmitter {
        emit(eventName: string | symbol, ...args: unknown[]): boolean {
            if (eventName === 'newListener' || eventName === 'removeListener') {
                throw new Error(`unexpected ${String(eventName)}`);
            }
            return super.emit(eventName, ...args);
        }
    }

    const ee = new StrictEmitter();
    const fn = () => {};
    ee.on('data', fn);
    ee.off('data', fn);
    strictEqual(ee.listenerCount('data'), 0);
});

Deno.test('events: errorMonitor observes errors before regular error listeners', () => {
    const ee = new EventEmitter();
    const seen: string[] = [];
    ee.on(errorMonitor, (err) => seen.push(`monitor:${(err as Error).message}`));
    ee.on('error', (err) => seen.push(`error:${(err as Error).message}`));
    ee.emit('error', new Error('boom'));
    strictEqual(seen.join(','), 'monitor:boom,error:boom');
});

Deno.test('events: captureRejections emits error when async listener rejects', async () => {
    const ee = new EventEmitter({ captureRejections: true });
    const got = new Promise<Error>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out')), 100);
        ee.on('error', (err) => {
            clearTimeout(timer);
            resolve(err as Error);
        });
    });
    ee.on('task', async (value) => {
        throw new Error(`bad:${value}`);
    });
    strictEqual(ee.emit('task', 42), true);
    strictEqual((await got).message, 'bad:42');
});

Deno.test('events upstream: static captureRejections applies to new emitters', async () => {
    const previous = EventEmitter.captureRejections;
    EventEmitter.captureRejections = true;
    try {
        const ee = new EventEmitter();
        const got = new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timed out')), 500);
            ee.on('error', (err) => {
                clearTimeout(timer);
                resolve(err);
            });
        });

        ee.on('foo', () => Promise.reject(new Error('captured')));
        strictEqual(ee.emit('foo'), true);
        strictEqual((await got as Error).message, 'captured');
    } finally {
        EventEmitter.captureRejections = previous;
    }
});

Deno.test('events: captureRejectionSymbol method handles rejected listeners', async () => {
    const ee = new EventEmitter({ captureRejections: true }) as EventEmitter & {
        [captureRejectionSymbol]?: (err: Error, event: string, value: number) => void;
    };
    let errorFired = false;
    ee.on('error', () => { errorFired = true; });
    const got = new Promise<{ message: string; event: string; value: number }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out')), 100);
        ee[captureRejectionSymbol] = (err, event, value) => {
            clearTimeout(timer);
            resolve({ message: err.message, event, value });
        };
    });
    ee.on('task', async () => {
        throw new Error('handled');
    });
    ee.emit('task', 7);
    const result = await got;
    strictEqual(result.message, 'handled');
    strictEqual(result.event, 'task');
    strictEqual(result.value, 7);
    strictEqual(errorFired, false);
});

Deno.test('events: static listenerCount accepts an optional listener', () => {
    const ee = new EventEmitter();
    const fn = () => {};
    ee.once('ready', fn);
    ee.once('ready', fn);
    ee.on('ready', fn);
    strictEqual(listenerCount(ee, 'ready'), 3);
    strictEqual((listenerCount as any)(ee, 'ready', fn), 3);
});

Deno.test('events: static helpers support EventTarget listeners', () => {
    const target = new EventTarget();
    const fn = () => {};
    target.addEventListener('ready', fn);
    strictEqual(getEventListeners(target, 'ready')[0], fn);
    strictEqual(getMaxListeners(target), 10);
    setMaxListeners(2, target);
    strictEqual(getMaxListeners(target), 2);
    target.removeEventListener('ready', fn);
    strictEqual(getEventListeners(target, 'ready').length, 0);
});

Deno.test('events: static helpers reject invalid targets', () => {
    throws(() => getEventListeners({} as any, 'ready'), TypeError);
    throws(() => getMaxListeners({} as any), TypeError);
    throws(() => setMaxListeners(2, {} as any), TypeError);
});

Deno.test('events: addAbortListener fires once and remove cancels it', () => {
    const first = new AbortController();
    let fired = 0;
    addAbortListener(first.signal, () => { fired++; });
    first.abort();
    first.abort();
    strictEqual(fired, 1);

    const second = new AbortController();
    let removed = false;
    const disposable = addAbortListener(second.signal, () => { removed = true; });
    disposable.remove();
    second.abort();
    strictEqual(removed, false);
});

Deno.test('events: addAbortListener runs for already-aborted signals unless removed', async () => {
    const first = new AbortController();
    first.abort('done');
    let fired = 0;
    addAbortListener(first.signal, () => { fired++; });
    strictEqual(fired, 0);
    await Promise.resolve();
    strictEqual(fired, 1);

    const second = new AbortController();
    second.abort('done');
    let removed = false;
    const disposable = addAbortListener(second.signal, () => { removed = true; });
    disposable.remove();
    await Promise.resolve();
    strictEqual(removed, false);
});

Deno.test('events: EventEmitterAsyncResource behaves like EventEmitter', () => {
    const ee = new EventEmitterAsyncResource({ name: 'resource', captureRejections: true });
    const values: number[] = [];
    ee.on('value', (value) => values.push(value));

    strictEqual(ee.emit('value', 1), true);
    strictEqual(ee.emit('missing'), false);
    strictEqual(values[0], 1);
    ok(ee instanceof EventEmitter);
    ok(ee instanceof EventEmitterAsyncResource);
});

Deno.test('events: on() async iterator rejects on error and removes listeners', async () => {
    const ee = new EventEmitter();
    const iter = on(ee, 'data');
    const pending = iter.next();
    ee.emit('error', new Error('iter-error'));

    let error: Error | null = null;
    try {
        await pending;
    } catch (e) {
        error = e as Error;
    }

    ok(error);
    strictEqual(error.message, 'iter-error');
    strictEqual(ee.listenerCount('data'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

// --- MaxListenersExceededWarning goes through process.emitWarning ----------

Deno.test('events upstream: exceeding maxListeners emits MaxListenersExceededWarning', async () => {
    const seen: Array<Error & { emitter?: unknown; type?: unknown; count?: number }> = [];
    const onWarning = (w: Error) => seen.push(w);
    process.on('warning', onWarning);

    class Sub extends EventEmitter {}
    const emitter = new Sub();
    emitter.setMaxListeners(1);
    try {
        emitter.on('q', () => {});
        emitter.on('q', () => {});
        await new Promise((r) => setTimeout(r, 20));
    } finally {
        process.off('warning', onWarning);
    }

    const warning = seen.find((w) => w.name === 'MaxListenersExceededWarning');
    ok(warning, `no MaxListenersExceededWarning in ${seen.map((w) => w.name).join(',')}`);
    strictEqual(warning!.emitter, emitter);
    strictEqual(warning!.type, 'q');
    strictEqual(warning!.count, 2);
    ok(
        warning!.message.includes('2 q listeners added to [Sub]. MaxListeners is 1.'),
        `message was: ${warning!.message}`,
    );
});

// --- unhandled 'error' shape ---------------------------------------------

Deno.test('events upstream: unhandled non-Error error throws ERR_UNHANDLED_ERROR', () => {
    const emitter = new EventEmitter();
    try {
        emitter.emit('error', 'stringy');
        ok(false, 'should throw');
    } catch (e) {
        const err = e as Error & { code?: string; context?: unknown };
        strictEqual(err.code, 'ERR_UNHANDLED_ERROR');
        strictEqual(err.context, 'stringy');
        strictEqual(err.message, "Unhandled error. ('stringy')");
    }

    try {
        emitter.emit('error');
        ok(false, 'should throw');
    } catch (e) {
        const err = e as Error & { code?: string; context?: unknown };
        strictEqual(err.code, 'ERR_UNHANDLED_ERROR');
        strictEqual(err.message, 'Unhandled error. (undefined)');
    }

    // Error instances are rethrown untouched
    const original = new TypeError('boom');
    try {
        emitter.emit('error', original);
        ok(false, 'should throw');
    } catch (e) {
        strictEqual(e, original);
    }
});

// --- listener validation shape -------------------------------------------

Deno.test('events upstream: listener validation uses ERR_INVALID_ARG_TYPE', () => {
    const emitter = new EventEmitter();
    const methods = ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'] as const;
    for (const method of methods) {
        try {
            (emitter[method] as (n: string, l: unknown) => unknown)('t', 5);
            ok(false, `${method} should throw`);
        } catch (e) {
            const err = e as Error & { code?: string };
            strictEqual(err.code, 'ERR_INVALID_ARG_TYPE', `${method} code`);
            strictEqual(err.message, 'The "listener" argument must be of type function. Received type number (5)');
        }
    }

    throws(() => emitter.on('t', null as unknown as () => void), (e: Error & { code?: string }) => {
        strictEqual(e.code, 'ERR_INVALID_ARG_TYPE');
        strictEqual(e.message, 'The "listener" argument must be of type function. Received null');
        return true;
    });
    throws(() => emitter.on('t', {} as unknown as () => void), (e: Error & { code?: string }) => {
        strictEqual(e.message, 'The "listener" argument must be of type function. Received an instance of Object');
        return true;
    });

    const validators: Array<[string, (value: unknown) => unknown]> = methods.map((method) => [
        method,
        (value) => (emitter[method] as (name: string, listener: unknown) => unknown)('t', value),
    ]);
    validators.push(
        ['highWaterMark', (value) => on(emitter, 't', { highWaterMark: value as number })],
        ['lowWaterMark', (value) => on(emitter, 't', { lowWaterMark: value as number })],
    );

    for (const [name, validate] of validators) {
        const sentinel = new Error(`${name} validation sentinel`);
        let prototypeReads = 0;
        let constructorReads = 0;
        const proxy = new Proxy({}, {
            getPrototypeOf() {
                prototypeReads++;
                throw sentinel;
            },
            get(target, key, receiver) {
                if (key === 'constructor') constructorReads++;
                return Reflect.get(target, key, receiver);
            },
        });
        throws(() => validate(proxy), (error: Error & { code?: string }) => {
            strictEqual(error.code, 'ERR_INVALID_ARG_TYPE', name);
            return true;
        });
        strictEqual(prototypeReads, 0, `${name} must not inspect the prototype`);
        strictEqual(constructorReads, 1, `${name} constructor reads`);

        let nameReads = 0;
        constructorReads = 0;
        const constructor = Object.defineProperty(function NamedValue() {}, 'name', {
            get() {
                if (++nameReads > 1) throw sentinel;
                return 'NamedValue';
            },
        });
        const named = {
            get constructor() {
                constructorReads++;
                return constructor;
            },
        };
        throws(() => validate(named), (error: Error & { code?: string }) => {
            strictEqual(error.code, 'ERR_INVALID_ARG_TYPE', name);
            ok(error.message.endsWith('Received an instance of NamedValue'), name);
            return true;
        });
        strictEqual(constructorReads, 1, `${name} constructor reads`);
        strictEqual(nameReads, 1, `${name} constructor.name reads`);

        for (const prototype of [Object.prototype, null]) {
            constructorReads = 0;
            const throwing = Object.defineProperty(Object.create(prototype), 'constructor', {
                get() {
                    constructorReads++;
                    throw sentinel;
                },
            });
            throws(() => validate(throwing), (error) => {
                strictEqual(error, sentinel, `${name} constructor exception identity`);
                return true;
            });
            strictEqual(constructorReads, 1, `${name} throwing constructor reads`);
        }
    }
});

// --- events.on({ close }) and the _events representation -------------------

Deno.test('events: on() terminates the iterator when a close event fires', async () => {
    const emitter = new EventEmitter();
    const seen: number[] = [];
    let reachedEnd = false;

    setTimeout(() => {
        emitter.emit('data', 1);
        emitter.emit('data', 2);
        emitter.emit('finished');
    }, 10);

    // Before: options.close was ignored, so this loop never terminated. The
    // process then exited 0 with the consumer abandoned mid-run, which reads as
    // a pass — hence the explicit end marker rather than trusting completion.
    for await (const [value] of on(emitter, 'data', { close: ['finished'] })) {
        seen.push(value as number);
        if (seen.length > 20) break;
    }
    reachedEnd = true;

    const listenersAfter = `${emitter.listenerCount('data')}/${emitter.listenerCount('finished')}`;
    strictEqual(reachedEnd, true, 'the iterator must return after the close event');
    strictEqual(seen.join(','), '1,2');
    strictEqual(listenersAfter, '0/0', 'close must detach both data and close listeners');
});

Deno.test('events: on() close option is iterated, so a bare string is per-character', async () => {
    const emitter = new EventEmitter();
    let reachedEnd = false;
    setTimeout(() => {
        emitter.emit('data', 1);
        emitter.emit('f');
    }, 10);
    // Node iterates options.close, so the string 'f' yields the name 'f'.
    for await (const _ of on(emitter, 'data', { close: 'f' })) { void _; }
    reachedEnd = true;
    strictEqual(reachedEnd, true);
});

Deno.test('events: _events matches Node\'s null-prototype object representation', () => {
    const emitter = new EventEmitter();
    const store = (emitter as unknown as { _events: Record<string, unknown> })._events;

    // Node uses a null-prototype object, not a Map: libraries read _events[name]
    // and Object.keys(_events) directly, both of which a Map breaks.
    strictEqual(Object.getPrototypeOf(store), null);
    strictEqual(Object.keys(store).length, 0);

    const first = () => {};
    emitter.on('a', first);
    // One listener is stored as a bare function; two or more become an array.
    strictEqual(typeof store.a, 'function');
    strictEqual(store.a, first);
    deepStrictEqual(Object.keys(store), ['a']);
    strictEqual((emitter as unknown as { _eventsCount: number })._eventsCount, 1);

    const second = () => {};
    emitter.on('a', second);
    ok(Array.isArray(store.a));
    strictEqual((store.a as unknown[]).length, 2);
    strictEqual((store.a as unknown[])[0], first);
    strictEqual((store.a as unknown[])[1], second);

    // Symbol names stay own keys but never appear in Object.keys.
    const sym = Symbol('s');
    emitter.on(sym, () => {});
    strictEqual(Object.keys(store).length, 1);
    strictEqual(Reflect.ownKeys(store).length, 2);
    strictEqual(emitter.listenerCount(sym), 1);

    // Removing the last listener deletes the key outright.
    emitter.removeListener('a', first);
    emitter.removeListener('a', second);
    strictEqual('a' in store, false);
});

Deno.test('events: once wrappers are unwrapped by listeners but not rawListeners', () => {
    const emitter = new EventEmitter();
    const original = () => {};
    emitter.once('o', original);
    strictEqual(emitter.listeners('o')[0], original);
    ok(emitter.rawListeners('o')[0] !== original);
    strictEqual((emitter.rawListeners('o')[0] as { listener: unknown }).listener, original);
    strictEqual(emitter.listenerCount('o', original), 1);
});

// `off` must be the SAME function object as `removeListener`, not a wrapper that
// delegates to it. Measured on node v24.18:
//   EventEmitter.prototype.off === EventEmitter.prototype.removeListener  -> true
// The identity is load-bearing, not cosmetic: a subclass that defines
// `removeListener(...) { return this.off(...) }` -- the pattern minipass (and so
// tar) uses -- recurses forever against a delegating wrapper. That surfaced as an
// unhandled `Maximum call stack size exceeded` thrown from inside `off`, which
// hung `tar.c` until the 60s timeout in tests/npm/ecosystem-more.test.ts.
Deno.test('events: off is the same function object as removeListener', () => {
    strictEqual(EventEmitter.prototype.off, EventEmitter.prototype.removeListener);
});

Deno.test('events: a subclass aliasing removeListener to off does not recurse', () => {
    class Sub extends EventEmitter {
        override removeListener(name: string | symbol, fn: (...args: unknown[]) => void): this {
            return this.off(name, fn) as this;
        }
    }
    const sub = new Sub();
    const listener = () => {};
    sub.on('x', listener);
    strictEqual(sub.listenerCount('x'), 1);
    // Without the alias this throws RangeError: Maximum call stack size exceeded.
    sub.removeListener('x', listener);
    strictEqual(sub.listenerCount('x'), 0);
});
