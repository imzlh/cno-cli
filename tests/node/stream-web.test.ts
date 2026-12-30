import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import { Duplex, isDisturbed, Readable, Writable, type DuplexOptions } from 'node:stream';
import * as web from 'node:stream/web';
import { setImmediate } from 'node:timers';
import { brotliDecompressSync } from 'node:zlib';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

type StreamWebExtensions = typeof web & {
    readableFromWeb(stream: ReadableStream, options?: { objectMode?: boolean }): Readable;
    readableToWeb(stream: Readable): ReadableStream;
    writableFromWeb(stream: WritableStream): Writable;
    writableToWeb(stream: Writable): WritableStream;
    duplexFromWeb(stream: TransformStream | { readable: ReadableStream; writable: WritableStream }, options?: { objectMode?: boolean }): Duplex;
};

const streamWeb = web as StreamWebExtensions;

Deno.test('stream.web: Brotli handles split frames and rejects incomplete or trailing data', async () => {
    const payload = 'streamed Brotli input ✓'.repeat(8);
    if (!import.meta.use('brotli')) {
        const unavailable = { code: 'ERR_METHOD_NOT_IMPLEMENTED', message: /Brotli/ };
        throws(() => new web.CompressionStream('brotli'), unavailable);
        throws(() => new web.DecompressionStream('brotli'), unavailable);
        const gzip = new Blob([payload]).stream()
            .pipeThrough(new web.CompressionStream('gzip'))
            .pipeThrough(new web.DecompressionStream('gzip'));
        strictEqual(await new Response(gzip).text(), payload);
        return;
    }

    const source = Buffer.from('!' + payload + '?');
    const compressed = web.ReadableStream.from([
        new DataView(source.buffer, source.byteOffset + 1, 7),
        source.subarray(8, -1),
    ]).pipeThrough(new web.CompressionStream('brotli'));
    strictEqual(brotliDecompressSync(await new Response(compressed).bytes()).toString(), payload);

    const packed = Buffer.from('1bc700f81d09362e72bb8632a796a39be45442e299c6f69684cca259a2104e5026a860d37efa00', 'hex');
    const decode = (...chunks: Uint8Array<ArrayBuffer>[]) => new Response(
        web.ReadableStream.from(chunks).pipeThrough(new web.DecompressionStream('brotli')),
    ).text();
    strictEqual(await decode(packed.subarray(0, 1), packed.subarray(1), new Uint8Array()), payload);
    await rejects(decode(packed.subarray(0, -1)), TypeError);
    await rejects(decode(Buffer.concat([packed, Buffer.of(0)])), TypeError);
    await rejects(decode(packed, Buffer.of(0)), TypeError);
});

Deno.test('stream.web: disturbed records read, cancel and pipe independently of stream state', async () => {
    for (const state of ['readable', 'closed', 'errored'] as const) {
        for (const operation of ['read', 'cancel'] as const) {
            const reason = new Error('source failed');
            let controller!: ReadableStreamDefaultController;
            const stream = new ReadableStream({
                start(source) {
                    controller = source;
                    if (state === 'closed') source.close();
                    if (state === 'errored') source.error(reason);
                },
            });
            strictEqual(isDisturbed(stream), false, state);
            const reader = stream.getReader();
            strictEqual(isDisturbed(stream), false, 'acquiring a reader does not consume');
            await rejects(() => stream.cancel(), TypeError);
            strictEqual(isDisturbed(stream), false, 'a locked cancellation does not consume');
            const pending = operation === 'read' ? reader.read() : reader.cancel();
            strictEqual(isDisturbed(stream), true, `${operation} starts consumption immediately`);
            if (state === 'errored') {
                await rejects(() => pending, (error: unknown) => error === reason);
                await rejects(() => reader.closed, (error: unknown) => error === reason);
            } else {
                if (state === 'readable' && operation === 'read') controller.close();
                await pending;
            }
            reader.releaseLock();
            strictEqual(isDisturbed(stream), true);
        }
    }
    const stream = new ReadableStream();
    const reader = stream.getReader();
    reader.releaseLock();
    await rejects(() => reader.read(), TypeError);
    await rejects(() => reader.cancel(), TypeError);
    strictEqual(isDisturbed(stream), false, 'released readers cannot consume');

    const piped = new ReadableStream();
    const reason = new Error('pipe aborted');
    await rejects(() => piped.pipeTo(new WritableStream(), {
        signal: AbortSignal.abort(reason), preventCancel: true,
    }), (error: unknown) => error === reason);
    strictEqual(piped.locked, false);
    strictEqual(isDisturbed(piped), true, 'piping disturbs even when abort prevents its first read');
});

Deno.test('stream.web: readableFromWeb converts Web ReadableStream to Node Readable', async () => {
    const nodeReadable = streamWeb.readableFromWeb(new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([0x61]));
            controller.enqueue(Buffer.from('b'));
            controller.close();
        },
    }));

    const chunks: Buffer[] = [];
    for await (const chunk of nodeReadable) chunks.push(Buffer.from(chunk));
    strictEqual(Buffer.concat(chunks).toString(), 'ab');
});

Deno.test('stream.web: readableToWeb owns Node lifecycle independently of iterator overrides', async () => {
    const webReadable = streamWeb.readableToWeb(Readable.from([Buffer.from('x'), Buffer.from('y')]));
    strictEqual(await new Response(webReadable).text(), 'xy');
    const turn = () => new Promise<void>(resolve => setImmediate(resolve));
    const listenerCounts = (source: Readable) => ['data', 'readable', 'end', 'close'].map(event => source.listenerCount(event));
    for (const boundary of ['missing', 'number', 'getter', 'custom'] as const) {
        const source = Readable.from(['real-a', 'real-b']);
        let calls = 0;
        Object.defineProperty(source, Symbol.asyncIterator, boundary === 'getter' ? {
            get() { calls++; throw new Error('toWeb inspected the iterator hook'); },
        } : { value: boundary === 'missing' ? undefined : boundary === 'number' ? 17 : async function* () { calls++; yield 'fake'; } });
        const reader = Readable.toWeb(source).getReader();
        const values: unknown[] = [];
        for (;;) {
            const result = await withTimeout(reader.read(), 1000, boundary);
            if (result.done) break;
            values.push(result.value);
        }
        deepStrictEqual(values, ['real-a', 'real-b']);
        strictEqual(calls, 0);
        await turn();
        deepStrictEqual(listenerCounts(source), [0, 0, 0, 0]);
    }
    const completed = Readable.from([]);
    for (let index = 0; index < 3; index++) {
        const reader = Readable.toWeb(completed).getReader();
        strictEqual((await withTimeout(reader.read(), 1000, 'repeat completed conversion')).done, true);
        await turn();
        strictEqual(completed.listenerCount('error'), 1);
    }
    for (const terminal of ['error', 'close', 'silent-close'] as const) {
        const reason = new Error('readable bridge failed');
        const source = new Readable({ read() {}, emitClose: terminal !== 'silent-close' });
        const reader = Readable.toWeb(source).getReader();
        const pending = reader.read();
        const failed = rejects(withTimeout(pending, 1000, terminal), terminal === 'error'
            ? (error: unknown) => error === reason
            : (error: unknown) => {
                strictEqual(Reflect.get(error as object, 'code'), 'ABORT_ERR');
                strictEqual(Reflect.get(Reflect.get(error as object, 'cause'), 'code'), 'ERR_STREAM_PREMATURE_CLOSE');
                return true;
            });
        source.destroy(terminal === 'error' ? reason : undefined);
        await failed;
        await turn();
        deepStrictEqual(listenerCounts(source), [0, 0, 0, 0]);
    }
    const immediateFailure = new Error('failure before acquiring the Web reader');
    const unobserved = new Readable({ read() {} });
    const unobservedWeb = Readable.toWeb(unobserved);
    unobserved.emit('error', immediateFailure);
    await rejects(unobservedWeb.getReader().read(), error => error === immediateFailure);
    for (const invalid of [null, {}, { read() {}, on() {}, destroy() {} }]) {
        throws(() => Readable.toWeb(invalid as unknown as Readable), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    for (const pendingRead of [false, true]) {
        const reason = new Error('cancel readable bridge');
        let received: unknown;
        let finishDestroy!: (error?: Error | null) => void;
        const source = new Readable({
            read() {},
            destroy(error, callback) { received = error; finishDestroy = callback; },
        });
        const reader = Readable.toWeb(source).getReader();
        const pending = pendingRead ? reader.read() : undefined;
        await withTimeout(reader.cancel(reason), 1000, 'cancel before delayed destroy');
        strictEqual(received, reason);
        strictEqual(source.closed, false);
        if (pending) strictEqual((await pending).done, true);
        finishDestroy(reason);
        await turn();
        deepStrictEqual(listenerCounts(source), [0, 0, 0, 0]);
    }
    const halfOpen = new Duplex({
        objectMode: true,
        read() { this.push('last'); this.push(null); },
        write(_chunk, _encoding, callback) { callback(); },
    });
    const halfReader = Duplex.toWeb(halfOpen).readable.getReader();
    strictEqual((await halfReader.read()).value, 'last');
    strictEqual((await withTimeout(halfReader.read(), 1000, 'readable half closed')).done, true);
    strictEqual(halfOpen.destroyed, false);
    strictEqual(halfOpen.writable, true);
    halfOpen.destroy();
    const disabledOptions: DuplexOptions & { readable: false } = {
        readable: false,
        write(_chunk, _encoding, callback) { callback(); },
    };
    const disabled = new Duplex(disabledOptions);
    strictEqual((await withTimeout(Duplex.toWeb(disabled).readable.getReader().read(), 1000, 'disabled readable')).done, true);
    strictEqual(disabled.destroyed, false);
    disabled.destroy();

    const backing = Buffer.from('input');
    const binary = new Readable({ read() {} });
    const binaryReader = Readable.toWeb(binary).getReader();
    const next = binaryReader.read();
    binary.push(backing);
    const copied = (await next).value!;
    backing.fill(0);
    strictEqual(decodeUtf8(copied), 'input');
    strictEqual(Buffer.isBuffer(copied), false);
    await binaryReader.cancel();

    const encoded = Readable.from([Buffer.from('ab'), Buffer.from('cd')], { objectMode: false, highWaterMark: 2 });
    encoded.setEncoding('utf8');
    const encodedReader = Readable.toWeb(encoded).getReader();
    await turn();
    let decoded = '';
    for (;;) {
        const result = await withTimeout(encodedReader.read(), 1000, 'encoded readable');
        if (result.done) break;
        decoded += result.value;
    }
    strictEqual(decoded, 'abcd');
    let produced = 0;
    const bounded = new Readable({ objectMode: true, highWaterMark: 2, read() { this.push(++produced); } });
    const boundedReader = Readable.toWeb(bounded).getReader();
    strictEqual((await boundedReader.read()).value, 1);
    await turn();
    await turn();
    strictEqual(bounded.isPaused(), true);
    ok(produced <= 5);
    const before = produced;
    strictEqual((await boundedReader.read()).value, 2);
    await turn();
    ok(produced <= before + 1);
    await boundedReader.cancel();
    await turn();
    deepStrictEqual(listenerCounts(bounded), [0, 0, 0, 0]);
});

Deno.test('stream.web: writableFromWeb preserves lifecycle ownership and destroy reasons', async () => {
    const turn = () => new Promise<void>(resolve => setImmediate(resolve));
    const watch = (stream: Writable) => {
        const events: string[] = [];
        const errors: unknown[] = [];
        stream.on('error', error => {
            errors.push(error);
            events.push('error');
        });
        stream.on('finish', () => events.push('finish'));
        const closed = new Promise<void>(resolve => stream.once('close', () => {
            events.push('close');
            resolve();
        }));
        return { events, errors, closed };
    };
    const assertLocked = (stream: WritableStream): void => {
        strictEqual(stream.locked, true, 'the adapter retains the Web writer lock');
        throws(() => stream.getWriter(), TypeError, 'a retained writer prevents a second lock');
    };

    {
        const chunks: string[] = [];
        const closeEntered = Promise.withResolvers<void>();
        const closeGate = Promise.withResolvers<void>();
        const webStream = new WritableStream({
            write(chunk) { chunks.push(decodeUtf8(chunk as Uint8Array)); },
            close() {
                closeEntered.resolve();
                return closeGate.promise;
            },
        });
        const nodeStream = streamWeb.writableFromWeb(webStream);
        const observed = watch(nodeStream);
        let endSettled = false;
        const ended = new Promise<Error | null | undefined>(resolve => nodeStream.end(Buffer.from('done'), error => {
            endSettled = true;
            resolve(error);
        }));
        await closeEntered.promise;
        await turn();
        strictEqual(endSettled, false, 'end callback waits for Web close');
        strictEqual(nodeStream.closed, false, 'Node close waits for Web close');
        deepStrictEqual(observed.events, [], 'finish and close wait for the sink close gate');
        closeGate.resolve();
        strictEqual((await ended) == null, true);
        await observed.closed;
        deepStrictEqual(chunks, ['done']);
        deepStrictEqual(observed.events, ['finish', 'close']);
        deepStrictEqual(observed.errors, []);
        assertLocked(webStream);
    }

    {
        const reason = new Error('web writer closed');
        let controller!: WritableStreamDefaultController;
        const startGate = Promise.withResolvers<void>();
        const webStream = new WritableStream({
            start(value) {
                controller = value;
                return startGate.promise;
            },
        });
        const nodeStream = streamWeb.writableFromWeb(webStream);
        const observed = watch(nodeStream);
        const ended = new Promise<Error | null | undefined>(resolve => nodeStream.end('pending', resolve));
        strictEqual(nodeStream.writableEnded, true, 'end marks the Node wrapper ended before Web rejection');
        controller.error(reason);
        await turn();
        deepStrictEqual(observed.events, [], 'Web erroring waits for startup');
        strictEqual(nodeStream.closed, false);
        startGate.resolve();
        strictEqual(await ended, reason, 'end callback preserves the Web writer rejection');
        await observed.closed;
        strictEqual(observed.errors.length, 1);
        strictEqual(observed.errors[0], reason);
        deepStrictEqual(observed.events, ['error', 'close']);
        strictEqual(nodeStream.destroyed, true);
        assertLocked(webStream);
    }

    for (const terminal of ['closed', 'aborted'] as const) {
        const reason = new Error('external writer aborted');
        const sinkCalls: string[] = [];
        const webStream = new WritableStream({
            close() { sinkCalls.push('close'); },
            abort() { sinkCalls.push('abort'); },
        });
        const externalWriter = webStream.getWriter();
        if (terminal === 'closed') await externalWriter.close();
        else await externalWriter.abort(reason);
        externalWriter.releaseLock();
        const nodeStream = streamWeb.writableFromWeb(webStream);
        const observed = watch(nodeStream);
        await observed.closed;
        deepStrictEqual(observed.events, ['error', 'close'], terminal);
        strictEqual(observed.errors.length, 1, terminal);
        if (terminal === 'closed') {
            const error = observed.errors[0];
            ok(error instanceof Error);
            strictEqual(Reflect.get(error, 'code'), 'ERR_STREAM_PREMATURE_CLOSE');
        } else {
            strictEqual(observed.errors[0], reason, 'pre-aborted input preserves the external reason');
        }
        deepStrictEqual(sinkCalls, [terminal === 'closed' ? 'close' : 'abort'], 'adapting terminal input does not repeat sink algorithms');
        strictEqual(nodeStream.destroyed, true);
        assertLocked(webStream);
    }

    for (const { reason, rejectAbort } of [
        { reason: undefined, rejectAbort: false },
        { reason: new Error('destroy reason'), rejectAbort: false },
        { reason: new Error('destroy reason with abort failure'), rejectAbort: true },
    ]) {
        const startGate = Promise.withResolvers<void>();
        const terminalEntered = Promise.withResolvers<void>();
        const terminalGate = Promise.withResolvers<void>();
        const terminalCalls: unknown[] = [];
        const webStream = new WritableStream({
            start() { return startGate.promise; },
            close() {
                terminalCalls.push('close');
                terminalEntered.resolve();
                return terminalGate.promise;
            },
            abort(value) {
                terminalCalls.push(value);
                terminalEntered.resolve();
                return terminalGate.promise;
            },
        });
        const nodeStream = streamWeb.writableFromWeb(webStream);
        const observed = watch(nodeStream);
        nodeStream.destroy(reason);
        await turn();
        deepStrictEqual(terminalCalls, [], 'sink termination waits for startup');
        deepStrictEqual(observed.events, [], 'Node error and close wait for startup');
        strictEqual(nodeStream.closed, false);
        startGate.resolve();
        await terminalEntered.promise;
        await turn();
        strictEqual(terminalCalls.length, 1);
        strictEqual(terminalCalls[0], reason === undefined ? 'close' : reason);
        deepStrictEqual(observed.events, [], 'Node error and close wait for sink termination');
        strictEqual(nodeStream.closed, false);
        if (rejectAbort) terminalGate.reject(new Error('abort failure'));
        else terminalGate.resolve();
        await observed.closed;
        deepStrictEqual(observed.events, reason === undefined ? ['close'] : ['error', 'close']);
        strictEqual(observed.errors.length, reason === undefined ? 0 : 1);
        if (reason !== undefined) strictEqual(observed.errors[0], reason, 'abort failure cannot replace the destroy reason');
        strictEqual(terminalCalls.length, 1, 'the sink terminates once');
        strictEqual(nodeStream.destroyed, true);
        assertLocked(webStream);
    }

    for (const reason of [undefined, new Error('pending destroy')] as const) {
        const entered = Promise.withResolvers<void>();
        const writeGate = Promise.withResolvers<void>();
        const abortReasons: unknown[] = [];
        const webStream = new WritableStream({
            write() {
                entered.resolve();
                return writeGate.promise;
            },
            abort(value) { abortReasons.push(value); },
        });
        const nodeStream = streamWeb.writableFromWeb(webStream);
        const observed = watch(nodeStream);
        const writing = new Promise<Error | null | undefined>(resolve => nodeStream.write('pending', resolve));
        await entered.promise;
        nodeStream.destroy(reason);
        await turn();
        deepStrictEqual(abortReasons, [], 'abort waits for the in-flight Web write');
        deepStrictEqual(observed.events, [], 'Node error and close wait for the in-flight Web write');
        strictEqual(nodeStream.closed, false);
        writeGate.resolve();
        strictEqual((await writing) == null, true, 'a fulfilled in-flight write keeps its callback success');
        await observed.closed;
        strictEqual(abortReasons.length, reason === undefined ? 0 : 1);
        if (reason !== undefined) strictEqual(abortReasons[0], reason);
        strictEqual(observed.errors.length, reason === undefined ? 0 : 1);
        if (reason !== undefined) strictEqual(observed.errors[0], reason);
        deepStrictEqual(observed.events, reason === undefined ? ['close'] : ['error', 'close']);
        assertLocked(webStream);
    }

    {
        const webStream = new WritableStream();
        const externalWriter = webStream.getWriter();
        throws(() => streamWeb.writableFromWeb(webStream), TypeError,
            'writableFromWeb rejects an already-locked Web stream');
        externalWriter.releaseLock();
        const nodeStream = streamWeb.writableFromWeb(webStream);
        const observed = watch(nodeStream);
        nodeStream.destroy();
        await observed.closed;
        assertLocked(webStream);
    }
});

Deno.test('stream.web: writableToWeb owns Node lifecycle and backpressure', async () => {
    strictEqual(Writable.toWeb, streamWeb.writableToWeb);
    const chunks: string[] = [];
    const nodeWritable = new Writable({
        write(chunk, _encoding, callback) {
            setTimeout(() => {
                chunks.push(decodeUtf8(chunk));
                callback();
            }, 10);
        },
    });

    const webWritable = Writable.toWeb(nodeWritable);
    const writer = webWritable.getWriter();
    await writer.write(new Uint8Array([0x41]));
    await writer.write(Buffer.from('b'));
    writer.releaseLock();

    await ReadableStream.from(['line1', 'line2', 'line3'])
        .pipeThrough(new TextEncoderStream())
        .pipeTo(webWritable);

    deepStrictEqual(chunks, ['A', 'b', 'line1', 'line2', 'line3']);

    const turn = () => new Promise<void>(resolve => setImmediate(resolve));
    const listenerCounts = (source: Writable) => ['drain', 'finish', 'close'].map(event => source.listenerCount(event));
    const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';
    for (const objectMode of [false, true]) {
        const source = new Writable({
            objectMode,
            highWaterMark: 8,
            write(_chunk, _encoding, callback) { callback(); },
        });
        const sizedWriter = Writable.toWeb(source).getWriter();
        strictEqual(sizedWriter.desiredSize, 8);
        const first = sizedWriter.write(objectMode ? { byteLength: 100 } : Buffer.from('ab'));
        const second = sizedWriter.write(objectMode ? { length: 100 } : '✓✓');
        strictEqual(sizedWriter.desiredSize, objectMode ? 6 : 4);
        await Promise.all([first, second]);
        strictEqual(sizedWriter.desiredSize, 8);
        await sizedWriter.close();
        sizedWriter.releaseLock();
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
    }
    for (const objectMode of [false, true]) {
        const chunks: unknown[] = [];
        const source = new Writable({
            objectMode,
            write(chunk, _encoding, callback) { chunks.push(chunk); callback(); },
        });
        const bufferWriter = Writable.toWeb(source).getWriter();
        const buffers: (ArrayBuffer | SharedArrayBuffer)[] = [Uint8Array.of(65, 66).buffer];
        if (typeof SharedArrayBuffer === 'function') {
            const shared = new SharedArrayBuffer(2);
            new Uint8Array(shared).set([67, 68]);
            buffers.push(shared);
        }
        for (const buffer of buffers) await bufferWriter.write(buffer);
        await bufferWriter.close();
        strictEqual(chunks.length, buffers.length);
        for (let index = 0; index < buffers.length; index++) {
            if (objectMode) strictEqual(chunks[index], buffers[index]);
            else deepStrictEqual(chunks[index], Buffer.from(buffers[index]));
        }
        bufferWriter.releaseLock();
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
    }
    const completed = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const attached: unknown[] = [];
    completed.on('newListener', event => attached.push(event));
    const repeatedWriter = Writable.toWeb(completed).getWriter();
    const listeners = attached.length;
    for (let index = 0; index < 64; index++) await repeatedWriter.write('x');
    strictEqual(attached.length, listeners);
    deepStrictEqual(listenerCounts(completed), [1, 1, 1]);
    await withTimeout(repeatedWriter.close(), 1000, 'repeated writes complete');
    await repeatedWriter.closed;
    deepStrictEqual(listenerCounts(completed), [0, 0, 0]);
    strictEqual(completed.listenerCount('error'), 1);
    repeatedWriter.releaseLock();

    for (const reason of [new Error('idle writable failed'), 'string failure', 0, false]) {
        const source = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
        const adapted = Writable.toWeb(source);
        source.emit('error', reason);
        const idleWriter = adapted.getWriter();
        await rejects(withTimeout(idleWriter.closed, 1000, 'idle writable error'), error => error === reason);
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
        idleWriter.releaseLock();
        source.destroy();
    }

    {
        let finishWrite!: (error?: Error | null) => void;
        const source = new Writable({ write(_chunk, _encoding, callback) { finishWrite = callback; } });
        const acceptedWriter = Writable.toWeb(source).getWriter();
        const reason = new Error('accepted write later failed');
        const closed = rejects(acceptedWriter.closed, error => error === reason);
        await withTimeout(acceptedWriter.write('accepted'), 1000, 'write acceptance before callback');
        finishWrite(reason);
        await withTimeout(closed, 1000, 'accepted write failure');
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
        acceptedWriter.releaseLock();
    }

    for (const terminal of ['drain', 'error', 'close', 'silent-close', 'external-end'] as const) {
        const entered = Promise.withResolvers<void>();
        let finishWrite!: (error?: Error | null) => void;
        const source = new Writable({
            highWaterMark: 1,
            emitClose: terminal !== 'silent-close',
            write(_chunk, _encoding, callback) { finishWrite = callback; entered.resolve(); },
        });
        const blockedWriter = Writable.toWeb(source).getWriter();
        const reason = new Error('blocked write failed');
        const expected = terminal === 'error' ? (error: unknown) => error === reason : isAbort;
        const closed = terminal === 'drain' ? blockedWriter.closed : rejects(blockedWriter.closed, expected);
        let settled = false;
        const writing = blockedWriter.write('blocked');
        void writing.then(() => { settled = true; }, () => { settled = true; });
        const outcome = terminal === 'drain' ? writing : rejects(writing, expected);
        await withTimeout(entered.promise, 1000, terminal);
        await turn();
        strictEqual(settled, false);
        if (terminal === 'drain') finishWrite();
        else if (terminal === 'external-end') { source.end(); finishWrite(); }
        else source.destroy(terminal === 'error' ? reason : undefined);
        await withTimeout(outcome, 1000, terminal);
        if (terminal === 'drain') await blockedWriter.close();
        await withTimeout(closed, 1000, terminal + ' closed');
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
        blockedWriter.releaseLock();
    }

    for (const phase of ['final', 'destroy-success', 'destroy-error'] as const) {
        const entered = Promise.withResolvers<void>();
        let finishDestroy!: (error?: Error | null) => void;
        const reason = new Error(phase);
        const source = new Writable({
            write(_chunk, _encoding, callback) { callback(); },
            final(callback) { callback(phase === 'final' ? reason : undefined); },
            destroy(error, callback) {
                if (phase === 'final') callback(error);
                else { finishDestroy = callback; entered.resolve(); }
            },
        });
        const closingWriter = Writable.toWeb(source).getWriter();
        const closed = phase === 'destroy-success' ? closingWriter.closed : rejects(closingWriter.closed, error => error === reason);
        let settled = false;
        const closing = closingWriter.close();
        void closing.then(() => { settled = true; }, () => { settled = true; });
        const outcome = phase === 'destroy-success' ? closing : rejects(closing, error => error === reason);
        if (phase !== 'final') {
            await withTimeout(entered.promise, 1000, phase);
            await turn();
            strictEqual(settled, false);
            finishDestroy(phase === 'destroy-error' ? reason : undefined);
        }
        await withTimeout(outcome, 1000, phase);
        await withTimeout(closed, 1000, phase + ' closed');
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
        closingWriter.releaseLock();
    }

    const external = new Writable({ autoDestroy: false, write(_chunk, _encoding, callback) { callback(); } });
    const externalWriter = Writable.toWeb(external).getWriter();
    const externalClosed = rejects(externalWriter.closed, isAbort);
    external.end();
    await withTimeout(externalClosed, 1000, 'unsolicited finish');
    externalWriter.releaseLock();
    external.destroy();

    const disabledOptions = { writable: false, read() {} };
    const disabled = new Duplex(disabledOptions);
    const destroyed = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    destroyed.destroy();
    for (const source of [completed, destroyed, disabled]) {
        const before = listenerCounts(source);
        for (let index = 0; index < 3; index++) {
            const closedWriter = Writable.toWeb(source).getWriter();
            await withTimeout(closedWriter.closed, 1000, 'already unwritable');
            await rejects(closedWriter.write('unwritable'), TypeError);
            closedWriter.releaseLock();
        }
        deepStrictEqual(listenerCounts(source), before);
    }
    disabled.destroy();
    for (const invalid of [null, {}, { write() {}, on() {} }]) {
        throws(() => Writable.toWeb(invalid as unknown as Writable), { code: 'ERR_INVALID_ARG_TYPE' });
    }

    const halfOpen = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
    const halfWriter = Duplex.toWeb(halfOpen).writable.getWriter();
    await withTimeout(halfWriter.close(), 1000, 'writable half completion');
    strictEqual(halfOpen.destroyed, false);
    strictEqual(halfOpen.readable, true);
    halfWriter.releaseLock();
    halfOpen.destroy();

    {
        const reason = new Error('abort writable bridge');
        let received: unknown;
        let finishDestroy!: (error?: Error | null) => void;
        const source = new Writable({
            write(_chunk, _encoding, callback) { callback(); },
            destroy(error, callback) { received = error; finishDestroy = callback; },
        });
        const abortWriter = Writable.toWeb(source).getWriter();
        const closed = rejects(abortWriter.closed, error => error === reason);
        await withTimeout(abortWriter.abort(reason), 1000, 'abort before delayed destroy');
        strictEqual(received, reason);
        strictEqual(source.closed, false);
        finishDestroy(reason);
        await withTimeout(closed, 1000, 'aborted writer');
        await turn();
        deepStrictEqual(listenerCounts(source), [0, 0, 0]);
        abortWriter.releaseLock();
    }
});

Deno.test('stream.web: duplexFromWeb bridges a TransformStream', async () => {
    const transform = new TransformStream({
        transform(chunk, controller) {
            controller.enqueue(String(chunk).toUpperCase());
        },
    });
    const duplex = streamWeb.duplexFromWeb(transform, { objectMode: true });
    const chunks: string[] = [];
    const closed = new Promise<void>(resolve => duplex.once('close', resolve));

    await new Promise<void>((resolve, reject) => {
        duplex.on('data', chunk => chunks.push(String(chunk)));
        duplex.on('end', resolve);
        duplex.on('error', reject);
        duplex.write('a');
        duplex.end('b');
    });

    await withTimeout(closed, 1000, 'Web duplex completion');
    deepStrictEqual(chunks, ['A', 'B']);
});

Deno.test('stream.web: duplexFromWeb propagates destroy to both Web sides', async () => {
    for (const reason of [undefined, new Error('duplex aborted')]) {
        const cancelEntered = Promise.withResolvers<void>();
        const abortEntered = Promise.withResolvers<void>();
        const cancelGate = Promise.withResolvers<void>();
        const abortGate = Promise.withResolvers<void>();
        const cancelReasons: unknown[] = [];
        const abortReasons: unknown[] = [];
        const events: string[] = [];
        const errors: unknown[] = [];
        const readable = new ReadableStream({
            cancel(value) {
                cancelReasons.push(value);
                cancelEntered.resolve();
                return cancelGate.promise;
            },
        });
        const writable = new WritableStream({
            close() { events.push('sink-close'); },
            abort(value) {
                abortReasons.push(value);
                abortEntered.resolve();
                return abortGate.promise;
            },
        });
        const duplex = Duplex.fromWeb({ readable, writable });
        duplex.on('error', error => {
            errors.push(error);
            events.push('error');
        });
        const closed = new Promise<void>(resolve => duplex.once('close', () => {
            events.push('close');
            resolve();
        }));
        try {
            duplex.resume();
            duplex.destroy(reason);
            duplex.destroy(new Error('second destroy'));
            await withTimeout(Promise.all([cancelEntered.promise, abortEntered.promise]), 1000, 'Web duplex cancellation');
            deepStrictEqual(events, []);
            strictEqual(duplex.closed, false);
            cancelGate.resolve();
            await new Promise<void>(resolve => setImmediate(resolve));
            strictEqual(duplex.closed, false, 'Node close waits for both Web sides');
            if (reason) abortGate.reject(new Error('Web abort failed'));
            else abortGate.resolve();
            await withTimeout(closed, 1000, 'Web duplex destroy');
            deepStrictEqual(events, reason ? ['error', 'close'] : ['close']);
            deepStrictEqual(errors, reason ? [reason] : []);
            deepStrictEqual(cancelReasons, [reason]);
            deepStrictEqual(abortReasons, [reason]);
            strictEqual(readable.locked, true);
            strictEqual(writable.locked, true);
        } finally {
            cancelGate.resolve();
            abortGate.resolve();
            duplex.destroy();
        }
    }
});

Deno.test('stream.web: duplexFromWeb observes Web errors without pending I/O', async () => {
    for (const side of ['readable', 'writable'] as const) {
        for (const beforeAdaptation of [false, true]) {
            const reason = new Error(`${side} failed`);
            let controller!: ReadableStreamDefaultController | WritableStreamDefaultController;
            let oppositeAbort: unknown;
            let oppositeCancel: unknown;
            const writable = new WritableStream({
                start(value) { if (side === 'writable') controller = value; },
                abort(value) { oppositeAbort = value; },
            });
            const source = new ReadableStream({
                start(value) { if (side === 'readable') controller = value; },
                cancel(value) { oppositeCancel = value; },
            });
            if (beforeAdaptation) controller.error(reason);
            const duplex = Duplex.fromWeb({ readable: source, writable });
            const errors: unknown[] = [];
            duplex.on('error', error => errors.push(error));
            const closed = new Promise<void>(resolve => duplex.once('close', resolve));
            try {
                if (!beforeAdaptation) controller.error(reason);
                await withTimeout(closed, 1000, `${side} failure`);
                deepStrictEqual(errors, [reason]);
                strictEqual(duplex.errored, reason);
                strictEqual(duplex.destroyed, true);
                if (side === 'readable') strictEqual(oppositeAbort, reason);
                else strictEqual(oppositeCancel, reason);
            } finally {
                duplex.destroy();
            }
        }
    }
});
