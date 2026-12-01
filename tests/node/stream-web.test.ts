import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import { Duplex, isDisturbed, Readable, Writable } from 'node:stream';
import * as web from 'node:stream/web';
import { setImmediate } from 'node:timers';
import { decodeUtf8 } from '../_helpers/bytes.ts';

type StreamWebExtensions = typeof web & {
    readableFromWeb(stream: ReadableStream, options?: { objectMode?: boolean }): Readable;
    readableToWeb(stream: Readable): ReadableStream;
    writableFromWeb(stream: WritableStream): Writable;
    writableToWeb(stream: Writable): WritableStream;
    duplexFromWeb(stream: TransformStream | { readable: ReadableStream; writable: WritableStream }, options?: { objectMode?: boolean }): Duplex;
};

const streamWeb = web as StreamWebExtensions;

Deno.test('stream.web: exports Web Stream constructors from global scope', () => {
    strictEqual(web.ReadableStream, globalThis.ReadableStream);
    strictEqual(web.WritableStream, globalThis.WritableStream);
    strictEqual(web.TransformStream, globalThis.TransformStream);
    strictEqual(web.ReadableStreamDefaultReader, globalThis.ReadableStreamDefaultReader);
    strictEqual(web.WritableStreamDefaultWriter, globalThis.WritableStreamDefaultWriter);
    strictEqual(web.ByteLengthQueuingStrategy, globalThis.ByteLengthQueuingStrategy);
    strictEqual(web.CountQueuingStrategy, globalThis.CountQueuingStrategy);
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

Deno.test('stream.web: readableToWeb converts Node Readable to Web ReadableStream', async () => {
    const webReadable = streamWeb.readableToWeb(Readable.from([Buffer.from('x'), Buffer.from('y')]));
    ok(webReadable instanceof ReadableStream);
    strictEqual(await new Response(webReadable).text(), 'xy');
});

Deno.test('stream.web: writableFromWeb forwards Node writes into Web WritableStream', async () => {
    const chunks: string[] = [];
    const nodeWritable = streamWeb.writableFromWeb(new WritableStream({
        write(chunk) {
            chunks.push(decodeUtf8(chunk as Uint8Array));
        },
    }));

    await new Promise<void>((resolve, reject) => {
        nodeWritable.end(Buffer.from('done'), (err?: Error | null) => err ? reject(err) : resolve());
    });

    deepStrictEqual(chunks, ['done']);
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
        const ended = new Promise<Error | null | undefined>(resolve => nodeStream.end('done', error => {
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

Deno.test('stream.web: writableToWeb forwards Web writes into Node Writable', async () => {
    const chunks: string[] = [];
    const nodeWritable = new Writable({
        write(chunk, _encoding, callback) {
            chunks.push(decodeUtf8(chunk));
            callback();
        },
    });

    const writer = streamWeb.writableToWeb(nodeWritable).getWriter();
    await writer.write(new Uint8Array([0x41]));
    await writer.write(Buffer.from('b'));
    await writer.close();

    deepStrictEqual(chunks, ['A', 'b']);
});

Deno.test('stream upstream: Writable.toWeb waits for delayed Node write callbacks', async () => {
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
    await ReadableStream.from(['line1', 'line2', 'line3'])
        .pipeThrough(new TextEncoderStream())
        .pipeTo(webWritable);

    deepStrictEqual(chunks, ['line1', 'line2', 'line3']);
});

Deno.test('stream.web: duplexFromWeb bridges a TransformStream', async () => {
    const transform = new TransformStream({
        transform(chunk, controller) {
            controller.enqueue(String(chunk).toUpperCase());
        },
    });
    const duplex = streamWeb.duplexFromWeb(transform, { objectMode: true });
    const chunks: string[] = [];

    await new Promise<void>((resolve, reject) => {
        duplex.on('data', chunk => chunks.push(String(chunk)));
        duplex.on('end', resolve);
        duplex.on('error', reject);
        duplex.write('a');
        duplex.end('b');
    });

    deepStrictEqual(chunks, ['A', 'B']);
});
