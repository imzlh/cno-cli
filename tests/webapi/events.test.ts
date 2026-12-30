import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';

Deno.test('ErrorEvent upstream: defaults and init fields', () => {
    const defaultEvent = new ErrorEvent('error');
    strictEqual(defaultEvent.type, 'error');
    strictEqual(defaultEvent.bubbles, false);
    strictEqual(defaultEvent.cancelable, false);
    strictEqual(defaultEvent.composed, false);
    strictEqual(defaultEvent.message, '');
    strictEqual(defaultEvent.filename, '');
    strictEqual(defaultEvent.lineno, 0);
    strictEqual(defaultEvent.colno, 0);
    strictEqual(defaultEvent.error, null);

    const cause = new TypeError('boom');
    const event = new ErrorEvent('worker-error', {
        bubbles: true,
        cancelable: true,
        message: 'message',
        filename: 'file.ts',
        lineno: 12,
        colno: 34,
        error: cause,
    });
    strictEqual(event.bubbles, true);
    strictEqual(event.cancelable, true);
    strictEqual(event.message, 'message');
    strictEqual(event.filename, 'file.ts');
    strictEqual(event.lineno, 12);
    strictEqual(event.colno, 34);
    strictEqual(event.error, cause);
});

// --- 12. multiple listeners fire in order --------------------------------

Deno.test('EventTarget: dispatch snapshots listeners in registration order', () => {
    const et = new EventTarget();
    const order: number[] = [];
    et.addEventListener('e', () => {
        order.push(1);
        et.addEventListener('e', () => order.push(4));
    });
    et.addEventListener('e', () => order.push(2));
    et.addEventListener('e', () => order.push(3));
    et.dispatchEvent(new Event('e'));
    deepStrictEqual(order, [1, 2, 3]);
    et.dispatchEvent(new Event('e'));
    deepStrictEqual(order, [1, 2, 3, 1, 2, 3, 4]);
});

Deno.test('EventTarget upstream: listener event type is stringified', () => {
    const target = new EventTarget();
    const type = { toString: () => 'stringified-type' };
    let callCount = 0;
    const listener = () => { callCount++; };

    target.addEventListener(type as unknown as string, listener);
    target.dispatchEvent(new Event('stringified-type'));
    strictEqual(callCount, 1);

    target.removeEventListener(type as unknown as string, listener);
    target.dispatchEvent(new Event('stringified-type'));
    strictEqual(callCount, 1);
});

Deno.test('EventTarget upstream: prototype methods reject invalid receivers', () => {
    const receiver = {};
    throws(() => EventTarget.prototype.addEventListener.call(receiver, 'test', null), TypeError);
    throws(() => EventTarget.prototype.removeEventListener.call(receiver, 'test', null), TypeError);
    throws(() => EventTarget.prototype.dispatchEvent.call(receiver, new Event('test')), TypeError);

    const forged = Object.create(EventTarget.prototype);
    let coercions = 0;
    const type = { toString() { coercions++; return 'test'; } };
    for (const listener of [null, () => {}]) {
        throws(() => EventTarget.prototype.addEventListener.call(forged, type as unknown as string, listener), TypeError);
        throws(() => EventTarget.prototype.removeEventListener.call(forged, type as unknown as string, listener), TypeError);
    }
    strictEqual(coercions, 0);
    throws(() => EventTarget.prototype.dispatchEvent.call(forged, new Event('test')), TypeError);
});

Deno.test({ name: 'Event source imports preserve globals and own ResourceTiming/XHR events', timeout: 15000 }, async () => {
    const source = `
        const { strictEqual, notStrictEqual, ok } = await import('node:assert');
        const names = ['Event', 'EventTarget', 'CustomEvent', 'ErrorEvent', 'PromiseRejectionEvent',
            'CloseEvent', 'MessageEvent', 'DOMException', 'ProgressEvent', 'StorageEvent'];
        const globals = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
        const assertGlobals = () => {
            for (const [name, descriptor] of globals) {
                const current = Object.getOwnPropertyDescriptor(globalThis, name);
                strictEqual(current?.value, descriptor?.value, name);
                strictEqual(current?.get, descriptor?.get, name);
                strictEqual(current?.set, descriptor?.set, name);
            }
        };
        const events = await import(${JSON.stringify(new URL('../../cno/src/webapi/events.ts', import.meta.url).href)});
        assertGlobals();
        notStrictEqual(events.Event, globalThis.Event);
        notStrictEqual(events.EventTarget, globalThis.EventTarget);
        const target = new events.EventTarget();
        strictEqual(target.dispatchEvent(new events.Event('source')), true);
        let sourceCalls = 0;
        const sourceListener = () => { sourceCalls++; };
        const controller = new AbortController();
        target.addEventListener('source', sourceListener, { signal: controller.signal });
        target.dispatchEvent(new events.Event('source'));
        strictEqual(sourceCalls, 1);
        const nodeEvents = await import('node:events');
        const otherNodeEvents = await import(${JSON.stringify(new URL('../../cno/src/node/events/mod.ts', import.meta.url).href)});
        for (const owner of [nodeEvents, otherNodeEvents]) {
            let rejected = false;
            try { owner.getEventListeners(target, 'source'); }
            catch (error) { rejected = error instanceof TypeError; }
            strictEqual(rejected, true);
            strictEqual(owner.getEventListeners(controller.signal, 'abort').length, 1);
        }
        controller.abort();
        target.dispatchEvent(new events.Event('source'));
        strictEqual(sourceCalls, 1);
        strictEqual(nodeEvents.getEventListeners(controller.signal, 'abort').length, 0);
        assertGlobals();

        // Performance intentionally installs its own globals; isolate those in this child.
        await import(${JSON.stringify(new URL('../../cno/src/webapi/performance.ts', import.meta.url).href)});
        assertGlobals();
        const perf = globalThis.performance;
        const resourceEvents = [];
        let resourceHandlerEvent;
        perf.onresourcetimingbufferfull = event => { resourceHandlerEvent = event; };
        perf.addEventListener('resourcetimingbufferfull', event => {
            notStrictEqual(event.constructor, globalThis.Event, 'ResourceTiming owns its Event');
            strictEqual(event.target, perf);
            strictEqual(event, resourceHandlerEvent);
            resourceEvents.push(event);
        });
        perf.setResourceTimingBufferSize(1);
        perf.markResourceTiming({ startTime: 1, endTime: 2 }, 'https://events.test/resource', 'fetch');
        ok(resourceEvents.length > 0, 'ResourceTiming reaches its listener');
        const beforeTrim = resourceEvents.length;
        perf.setResourceTimingBufferSize(0);
        ok(resourceEvents.length > beforeTrim, 'ResourceTiming trimming reaches its listener');

        const { XMLHttpRequest } = await import(${JSON.stringify(new URL('../../cno/src/webapi/fetch/xhr.ts', import.meta.url).href)});
        assertGlobals();
        const xhr = new XMLHttpRequest();
        const stateEvents = [];
        let stateHandlerEvent;
        xhr.onreadystatechange = event => { stateHandlerEvent = event; };
        xhr.addEventListener('readystatechange', event => {
            notStrictEqual(event.constructor, globalThis.Event, 'XHR owns its Event');
            strictEqual(event.target, xhr);
            strictEqual(event, stateHandlerEvent);
            stateEvents.push(event);
        });
        let loadEndEvent;
        xhr.addEventListener('loadend', event => { loadEndEvent = event; });
        xhr.open('GET', 'data:text/plain,source-event');
        strictEqual(stateEvents.length, 1);
        xhr.send();
        xhr.abort();
        ok(loadEndEvent, 'XHR loadend reaches its listener');
        notStrictEqual(loadEndEvent.constructor, globalThis.ProgressEvent, 'XHR owns its ProgressEvent');
        strictEqual(loadEndEvent.target, xhr);
        assertGlobals();
        console.log('source-events-ok');
    `;
    const output = await new Deno.Command(Deno.execPath(), {
        args: ['eval', '--no-lock', '--ext=js', source],
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    strictEqual(output.code, 0, new TextDecoder().decode(output.stderr));
    ok(new TextDecoder().decode(output.stdout).includes('source-events-ok'));
});
