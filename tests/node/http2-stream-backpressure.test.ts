import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { ClientHttp2Stream, ServerHttp2Stream } from '../../cno/src/node/http2/stream.ts';
import { withTimeout } from '../_helpers/timeout.ts';

function protocolStream() {
    const writes: Array<PromiseWithResolvers<void>> = [];
    const writeChunks: Uint8Array[] = [];
    const ends: Array<PromiseWithResolvers<void>> = [];
    const finalStarted = Promise.withResolvers<void>();
    const responses: unknown[] = [];
    let localEnded = false;
    let errorListener: ((error: Error) => void) | undefined;
    let closeListener: (() => void) | undefined;
    const stream = {
        id: 1,
        get localEnded() { return localEnded; },
        whenError(listener: (error: Error) => void) { errorListener = listener; },
        whenClosed(listener: () => void) { closeListener = listener; return () => {}; },
        whenHeaders() {},
        async *bodyChunks() {},
        writeData(data: Uint8Array) {
            const pending = Promise.withResolvers<void>();
            writes.push(pending);
            writeChunks.push(data.slice());
            return pending.promise;
        },
        end() {
            localEnded = true;
            const pending = Promise.withResolvers<void>();
            ends.push(pending);
            finalStarted.resolve();
            return pending.promise;
        },
        waitForLocalEnd() {
            return ends.at(-1)?.promise ?? Promise.resolve();
        },
        respond(headers: unknown, endStream: boolean) {
            responses.push(headers);
            localEnded = endStream;
        },
        abort() {},
    };
    return {
        stream,
        writes,
        writeChunks,
        ends,
        finalStarted: finalStarted.promise,
        responses,
        peerError(error: Error) { errorListener?.(error); },
        peerClose() { closeListener?.(); },
    };
}

Deno.test('http2: client stream write and final callbacks wait for protocol output', async () => {
    const protocol = protocolStream();
    const stream = new ClientHttp2Stream(protocol.stream as never, 'POST');
    let writeComplete = false;
    const write = Promise.withResolvers<void>();
    stream.write('request', error => {
        if (error) write.reject(error);
        else {
            writeComplete = true;
            write.resolve();
        }
    });
    await Promise.resolve();
    strictEqual(writeComplete, false);
    protocol.writes[0]!.resolve();
    await write.promise;

    let endComplete = false;
    const end = Promise.withResolvers<void>();
    stream.end(error => {
        if (error) end.reject(error);
        else {
            endComplete = true;
            end.resolve();
        }
    });
    await Promise.resolve();
    strictEqual(endComplete, false);
    protocol.ends[0]!.resolve();
    await end.promise;
});

Deno.test('http2: client and server streams preserve byte views and reject invalid chunks', async () => {
    const foreignViews = runInNewContext(`[
        new Uint8Array([0, 0x41, 0x42, 0]).subarray(1, 3),
        new Uint16Array(new Uint8Array([0, 0, 0x51, 0x52, 0, 0]).buffer, 2, 1),
        new DataView(new Uint8Array([0, 0x61, 0x62, 0]).buffer, 1, 2),
    ]`) as unknown[];
    strictEqual(foreignViews[0] instanceof Uint8Array, false);
    const validChunks: Array<{ chunk: unknown; bytes: number[] }> = [
        { chunk: 'text', bytes: [0x74, 0x65, 0x78, 0x74] },
        { chunk: new Uint8Array([0, 0x61, 0x62, 0]).subarray(1, 3), bytes: [0x61, 0x62] },
        { chunk: new Uint16Array(new Uint8Array([0, 0, 0x12, 0x34, 0, 0]).buffer, 2, 1), bytes: [0x12, 0x34] },
        { chunk: new DataView(new Uint8Array([0, 0x20, 0x30, 0]).buffer, 1, 2), bytes: [0x20, 0x30] },
        { chunk: foreignViews[0], bytes: [0x41, 0x42] },
        { chunk: foreignViews[1], bytes: [0x51, 0x52] },
        { chunk: foreignViews[2], bytes: [0x61, 0x62] },
    ];
    if (typeof SharedArrayBuffer === 'function') {
        const shared = new Uint8Array(new SharedArrayBuffer(5), 1, 3);
        shared.set([0x71, 0x72, 0x73]);
        validChunks.push({ chunk: shared, bytes: [0x71, 0x72, 0x73] });
    }
    const invalidChunks = [
        [null, 'ERR_STREAM_NULL_VALUES'],
        [undefined, 'ERR_INVALID_ARG_TYPE'],
        [1, 'ERR_INVALID_ARG_TYPE'],
        [{ value: 1 }, 'ERR_INVALID_ARG_TYPE'],
        [new ArrayBuffer(2), 'ERR_INVALID_ARG_TYPE'],
    ] as const;

    for (const Stream of [ClientHttp2Stream, ServerHttp2Stream]) {
        const protocol = protocolStream();
        const stream = Stream === ClientHttp2Stream
            ? new ClientHttp2Stream(protocol.stream as never, 'POST')
            : new ServerHttp2Stream(protocol.stream as never);
        try {
            let invalidCallbacks = 0;
            for (const [chunk, code] of invalidChunks) {
                const completion = new Promise<Error | null | undefined>(resolve => {
                    stream._write(chunk, 'buffer', resolve);
                });
                const error = await withTimeout(completion, 1000, 'invalid HTTP/2 protocol chunk') as
                    (Error & { code?: string }) | null | undefined;
                strictEqual(error?.code, code);
                throws(() => stream.write(chunk, () => { invalidCallbacks++; }), { code });
                if (chunk !== null && chunk !== undefined) {
                    throws(() => stream.end(chunk, () => { invalidCallbacks++; }), { code });
                }
            }
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            strictEqual(invalidCallbacks, 0);
            strictEqual(protocol.writeChunks.length, 0);
            strictEqual(protocol.responses.length, 0);
            strictEqual(stream.writableEnded, false);
            strictEqual(stream.destroyed, false);

            for (const direct of [true, false]) {
                for (const { chunk, bytes } of validChunks) {
                    const index = protocol.writes.length;
                    let completed = false;
                    const completion = Promise.withResolvers<void>();
                    const callback = (error?: Error | null) => {
                        completed = true;
                        if (error) completion.reject(error);
                        else completion.resolve();
                    };
                    if (direct) stream._write(chunk, 'buffer', callback);
                    else stream.write(chunk, callback);
                    await Promise.resolve();
                    strictEqual(protocol.writeChunks.length, index + 1);
                    deepStrictEqual(Array.from(protocol.writeChunks[index]!), bytes);
                    strictEqual(completed, false);
                    protocol.writes[index]!.resolve();
                    await withTimeout(completion.promise, 1000, 'HTTP/2 physical chunk completion');
                }
            }
            if (Stream === ServerHttp2Stream) strictEqual(protocol.responses.length, 1);
            const index = protocol.writes.length;
            let ended = false;
            const completion = Promise.withResolvers<void>();
            stream.end(foreignViews[2], () => { ended = true; completion.resolve(); });
            deepStrictEqual(Array.from(protocol.writeChunks[index]!), [0x61, 0x62]);
            strictEqual(protocol.ends.length, 0);
            protocol.writes[index]!.resolve();
            await withTimeout(protocol.finalStarted, 1000, 'HTTP/2 final output submission');
            strictEqual(ended, false);
            protocol.ends[0]!.resolve();
            await withTimeout(completion.promise, 1000, 'HTTP/2 final output completion');
            strictEqual(stream.writableFinished, true);
        } finally {
            stream.destroy();
        }
    }
});

Deno.test('http2: server stream write and final callbacks wait for protocol output', async () => {
    const protocol = protocolStream();
    const stream = new ServerHttp2Stream(protocol.stream as never);
    let writeComplete = false;
    const write = Promise.withResolvers<void>();
    stream.write('response', error => {
        if (error) write.reject(error);
        else {
            writeComplete = true;
            write.resolve();
        }
    });
    await Promise.resolve();
    strictEqual(writeComplete, false);
    protocol.writes[0]!.resolve();
    await write.promise;

    let endComplete = false;
    const end = Promise.withResolvers<void>();
    stream.end(error => {
        if (error) end.reject(error);
        else {
            endComplete = true;
            end.resolve();
        }
    });
    await Promise.resolve();
    strictEqual(endComplete, false);
    protocol.ends[0]!.resolve();
    await end.promise;
});
