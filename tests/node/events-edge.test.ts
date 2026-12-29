import { strictEqual, ok, throws, rejects, deepStrictEqual } from 'node:assert';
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
import { assertInvalidArgInspection } from '../_helpers/invalid-arg-inspection';
import { withTimeout } from '../_helpers/timeout';

for (const [method, expected] of [
    ['prependListener', 'b,a,b,a'],
    ['prependOnceListener', 'b,a,a'],
] as const) {
    Deno.test(`events: ${method} runs first${method === 'prependOnceListener' ? ' and once' : ''}`, () => {
        const ee = new EventEmitter();
        const order: string[] = [];
        ee.on('e', () => order.push('a'));
        ee[method]('e', () => order.push('b'));
        ee.emit('e');
        strictEqual(order.join(','), 'b,a');
        ee.emit('e');
        strictEqual(order.join(','), expected);
    });
}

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
    strictEqual(getEventListeners(target, 'data').length, 0);
});

Deno.test('events upstream: EventTarget once rejects on abort and removes listener', async () => {
    const target = new EventTarget();
    const ac = new AbortController();
    const promise = once(target, 'ready', { signal: ac.signal });
    ac.abort('stop');

    await rejects(promise, { name: 'AbortError', code: 'ABORT_ERR', cause: 'stop' });
    strictEqual(getEventListeners(target, 'ready').length, 0);
});

Deno.test('events: once rejects if error fires before the target event', async () => {
    const ee = new EventEmitter();
    const p = once(ee, 'ready');
    ee.emit('error', new Error('boom'));

    await rejects(p, { message: 'boom' });
    strictEqual(ee.listenerCount('ready'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

Deno.test('events: an already-aborted signal makes on throw and once reject without retaining listeners', async () => {
    const ee = new EventEmitter();
    const ac = new AbortController();
    ac.abort('stop');

    throws(() => on(ee, 'data', { signal: ac.signal }), {
        name: 'AbortError', code: 'ABORT_ERR', cause: 'stop',
    });
    strictEqual(ee.listenerCount('data'), 0);
    strictEqual(ee.listenerCount('error'), 0);
    await rejects(once(ee, 'data', { signal: ac.signal }), {
        name: 'AbortError', code: 'ABORT_ERR', cause: 'stop',
    });
    strictEqual(ee.listenerCount('data'), 0);
    strictEqual(ee.listenerCount('error'), 0);
});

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
    ee.on(errorMonitor, (err: Error) => seen.push(`monitor:${err.message}`));
    ee.on('error', (err: Error) => seen.push(`error:${err.message}`));
    ee.emit('error', new Error('boom'));
    deepStrictEqual(seen, ['monitor:boom', 'error:boom']);
});

Deno.test('events: emitters with explicit captureRejections emit rejected listener errors', async () => {
    for (const ee of [
        new EventEmitter({ captureRejections: true }),
        new EventEmitterAsyncResource({ name: 'resource', captureRejections: true }),
    ]) {
        const pending = once(ee, 'error');
        ee.on('task', async (value) => {
            throw new Error(`bad:${value}`);
        });
        strictEqual(ee.emit('task', 42), true);
        const [error] = await withTimeout(pending);
        strictEqual(error.message, 'bad:42');
        strictEqual(ee.emit('missing'), false);
    }
});

Deno.test('events upstream: static captureRejections applies to new emitters', async () => {
    const previous = EventEmitter.captureRejections;
    EventEmitter.captureRejections = true;
    try {
        const ee = new EventEmitter();
        const pending = once(ee, 'error');

        ee.on('foo', () => Promise.reject(new Error('captured')));
        strictEqual(ee.emit('foo'), true);
        const [error] = await withTimeout(pending);
        strictEqual(error.message, 'captured');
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
    const captured = Promise.withResolvers<unknown[]>();
    ee[captureRejectionSymbol] = (error, event, value) => captured.resolve([error.message, event, value]);
    let reads = 0;
    ee.on('task', () => ({
        get then() {
            reads++;
            return (_resolve: unknown, reject: (reason: Error) => void) => reject(new Error('handled'));
        },
    }));
    ee.emit('task', 7);
    deepStrictEqual(await withTimeout(captured.promise), ['handled', 'task', 7]);
    strictEqual(reads, 1);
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

Deno.test('events: on() delivers one error and settles all other pending reads', async () => {
    const emitter = new EventEmitter();
    const iterator = on(emitter, 'data', { close: ['end'] });
    const failure = new Error('read failed');
    const pending = Promise.allSettled([iterator.next(), iterator.next(), iterator.next()]);
    emitter.emit('data', 42);
    emitter.emit('error', failure);

    deepStrictEqual(await withTimeout(pending), [
        { status: 'fulfilled', value: { value: [42], done: false } },
        { status: 'rejected', reason: failure },
        { status: 'fulfilled', value: { value: undefined, done: true } },
    ]);
    strictEqual((await iterator.next()).done, true);
    deepStrictEqual(emitter.eventNames(), []);
});

Deno.test('events upstream: exceeding maxListeners emits MaxListenersExceededWarning', async () => {
    class Sub extends EventEmitter {}
    const emitter = new Sub();
    emitter.setMaxListeners(1);
    const pending = once(process, 'warning');
    emitter.on('q', () => {});
    emitter.on('q', () => {});
    const [warning] = await withTimeout(pending);
    strictEqual(warning.name, 'MaxListenersExceededWarning');
    strictEqual(warning.emitter, emitter);
    strictEqual(warning.type, 'q');
    strictEqual(warning.count, 2);
    ok(
        warning.message.includes('2 q listeners added to [Sub]. MaxListeners is 1.'),
        `message was: ${warning.message}`,
    );
});

Deno.test('events upstream: unhandled non-Error error throws ERR_UNHANDLED_ERROR', () => {
    const emitter = new EventEmitter();
    throws(() => emitter.emit('error', 'stringy'), {
        code: 'ERR_UNHANDLED_ERROR',
        context: 'stringy',
        message: "Unhandled error. ('stringy')",
    });
    throws(() => emitter.emit('error'), {
        code: 'ERR_UNHANDLED_ERROR',
        message: 'Unhandled error. (undefined)',
    });

    const original = new TypeError('boom');
    throws(() => emitter.emit('error', original), error => error === original);
});

Deno.test('events upstream: listener validation uses ERR_INVALID_ARG_TYPE', () => {
    const emitter = new EventEmitter();
    const methods = ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'] as const;
    for (const method of methods) {
        const validate = (value: unknown) => Reflect.apply(emitter[method], emitter, ['t', value]);
        throws(() => validate(5), {
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'The "listener" argument must be of type function. Received type number (5)',
        }, method);
        assertInvalidArgInspection(method, validate);
    }

    throws(() => emitter.on('t', null as unknown as () => void), {
        code: 'ERR_INVALID_ARG_TYPE',
        message: 'The "listener" argument must be of type function. Received null',
    });
    throws(() => emitter.on('t', {} as unknown as () => void), {
        message: 'The "listener" argument must be of type function. Received an instance of Object',
    });

    assertInvalidArgInspection('highWaterMark', value => Reflect.apply(on, undefined, [emitter, 't', { highWaterMark: value }]));
    assertInvalidArgInspection('lowWaterMark', value => Reflect.apply(on, undefined, [emitter, 't', { lowWaterMark: value }]));
});

Deno.test('events: termination clears backpressure and detaches listeners without dropping the backlog', async () => {
    class Source extends EventEmitter {
        pauses = 0;
        resumes = 0;
        pause() { this.pauses++; }
        resume() { this.resumes++; }
    }
    for (const termination of ['return', 'array-close', 'string-close', 'error', 'abort', 'throw']) {
        const emitter = new Source();
        const controller = new AbortController();
        if (termination === 'abort') {
            controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true });
        }
        const close = termination === 'string-close' ? 'ef' : ['end', 'finish'];
        const iterator: AsyncIterableIterator<unknown[]> = Reflect.apply(on, undefined, [emitter, 'data', {
            close, signal: controller.signal, highWaterMark: 1, lowWaterMark: 1,
        }]);
        const state = Reflect.get(iterator, Symbol.for('nodejs.watermarkData'));
        const failure = new Error('read failed');
        emitter.emit('data', 1, 2);
        emitter.emit('data', 'x');
        strictEqual(state.size, 2, termination);
        strictEqual(state.isPaused, true, termination);
        strictEqual(emitter.pauses, 1, termination);

        if (termination === 'return') await iterator.return?.();
        else if (termination === 'error') emitter.emit('error', failure);
        else if (termination === 'abort') controller.abort('stop');
        else if (termination === 'throw') iterator.throw?.(failure);
        else emitter.emit(close[1]);

        strictEqual(state.isPaused, false, termination);
        strictEqual(state.size, 2, termination);
        deepStrictEqual(emitter.eventNames(), []);
        strictEqual(getEventListeners(controller.signal, 'abort').length, 0, termination);
        emitter.emit('data', 'ignored');
        deepStrictEqual(await iterator.next(), { value: [1, 2], done: false });
        deepStrictEqual(await iterator.next(), { value: ['x'], done: false });
        if (termination === 'abort') {
            await rejects(withTimeout(iterator.next()), { name: 'AbortError', code: 'ABORT_ERR', cause: 'stop' });
        } else if (termination === 'error' || termination === 'throw') {
            await rejects(withTimeout(iterator.next()), error => error === failure);
        }
        strictEqual((await iterator.next()).done, true, termination);
        strictEqual((await iterator.next()).done, true, termination);
        strictEqual(state.size, 0, termination);
        strictEqual(state.isPaused, false, termination);
        strictEqual(emitter.resumes, 0, termination);
    }
});

Deno.test('events: _events matches Node\'s null-prototype object representation', () => {
    const emitter = new EventEmitter();
    const store = (emitter as unknown as { _events: Record<string, unknown> })._events;

    strictEqual(Object.getPrototypeOf(store), null);
    strictEqual(Object.keys(store).length, 0);

    const first = () => {};
    emitter.on('a', first);
    strictEqual(store.a, first);
    deepStrictEqual(Object.keys(store), ['a']);
    strictEqual((emitter as unknown as { _eventsCount: number })._eventsCount, 1);

    const second = () => {};
    emitter.on('a', second);
    deepStrictEqual(store.a, [first, second]);
    strictEqual(emitter.listenerCount('a'), 2);

    const sym = Symbol('s');
    emitter.on(sym, () => {});
    strictEqual(Object.keys(store).length, 1);
    strictEqual(Reflect.ownKeys(store).length, 2);
    strictEqual(emitter.listenerCount(sym), 1);

    emitter.removeListener('a', first);
    strictEqual(emitter.listenerCount('a'), 1);
    deepStrictEqual(emitter.listeners('a'), [second]);
    emitter.removeListener('a', second);
    strictEqual('a' in store, false);

    emitter.on('b', first);
    emitter.on('b', second);
    strictEqual(emitter.listenerCount('b'), 2);
    emitter.removeAllListeners('b');
    strictEqual(emitter.listenerCount('b'), 0);
    strictEqual(emitter.listenerCount(sym), 1);
    emitter.on('b', first);
    emitter.removeAllListeners();
    deepStrictEqual(emitter.eventNames(), []);
    strictEqual(emitter.listenerCount('b'), 0);
    strictEqual(emitter.listenerCount(sym), 0);
});

Deno.test('events: once wrappers are unwrapped by listeners but not rawListeners', () => {
    const emitter = new EventEmitter();
    const original = () => {};
    emitter.once('o', original);
    deepStrictEqual(getEventListeners(emitter, 'o'), [original]);
    strictEqual(emitter.listeners('o')[0], original);
    strictEqual(emitter.rawListeners('o').length, 1);
    ok(emitter.rawListeners('o')[0] !== original);
    strictEqual((emitter.rawListeners('o')[0] as { listener: unknown }).listener, original);
    strictEqual(emitter.listenerCount('o', original), 1);
});

Deno.test('events: a subclass aliasing removeListener to off does not recurse', () => {
    strictEqual(EventEmitter.prototype.off, EventEmitter.prototype.removeListener);
    class Sub extends EventEmitter {
        override removeListener(name: string | symbol, fn: (...args: unknown[]) => void): this {
            return this.off(name, fn);
        }
    }
    const sub = new Sub();
    const listener = () => {};
    sub.on('x', listener);
    strictEqual(sub.listenerCount('x'), 1);
    sub.removeListener('x', listener);
    strictEqual(sub.listenerCount('x'), 0);
});
