import { strictEqual } from 'node:assert';
import { ClientHttp2Stream, ServerHttp2Stream } from '../../cno/src/node/http2/stream.ts';

function protocolStream() {
    const writes: Array<PromiseWithResolvers<void>> = [];
    const ends: Array<PromiseWithResolvers<void>> = [];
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
        writeData() {
            const pending = Promise.withResolvers<void>();
            writes.push(pending);
            return pending.promise;
        },
        end() {
            localEnded = true;
            const pending = Promise.withResolvers<void>();
            ends.push(pending);
            return pending.promise;
        },
        waitForLocalEnd() {
            return ends.at(-1)?.promise ?? Promise.resolve();
        },
        respond(_headers: unknown, endStream: boolean) { localEnded = endStream; },
        abort() {},
    };
    return {
        stream,
        writes,
        ends,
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
