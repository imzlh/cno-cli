import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { withTimeout } from '../_helpers/timeout.ts';

function receive(port: MessagePort, send: () => void): Promise<MessageEvent> {
    const { promise, resolve } = Promise.withResolvers<MessageEvent>();
    port.onmessage = resolve;
    send();
    return withTimeout(promise, 3000, 'MessagePort delivery');
}

function closeChannels(...channels: MessageChannel[]) {
    for (const { port1, port2 } of channels) {
        port1.close();
        port2.close();
    }
}

async function checkMoved({ port1, port2 }: MessageChannel, moved: MessagePort) {
    ok(moved instanceof MessagePort);
    const first = await receive(port2, () => {
        strictEqual(port1.postMessage('detached'), undefined);
        moved.postMessage('active');
    });
    strictEqual(first.data, 'active');
    const reply = await receive(moved, () => port2.postMessage('reply'));
    strictEqual(reply.data, 'reply');
}

Deno.test('MessageChannel: both listeners receive one request and a reply travels back', async () => {
    const channel = new MessageChannel();
    const { port1, port2 } = channel;
    const assigned: MessageEvent[] = [];
    const added: MessageEvent[] = [];
    try {
        port2.onmessage = event => {
            assigned.push(event);
            port2.postMessage({ echo: event.data });
        };
        port2.addEventListener('message', event => added.push(event));
        const reply = await receive(port1, () => port1.postMessage('hi'));
        deepStrictEqual(reply.data, { echo: 'hi' });
        strictEqual(assigned.length, 1);
        strictEqual(added.length, 1);
        strictEqual(added[0], assigned[0]);
        port1.close();
        strictEqual(port1.postMessage('closed'), undefined);
    } finally {
        closeChannels(channel);
    }
});

Deno.test('MessageChannel: start flushes queued messages before subsequent posts', async () => {
    const channel = new MessageChannel();
    const { port1, port2 } = channel;
    const seen: number[] = [];
    const done = Promise.withResolvers<void>();
    try {
        port1.postMessage(1);
        port1.postMessage(2);
        port2.addEventListener('message', event => {
            seen.push(event.data);
            if (seen.length === 5) done.resolve();
        });
        port2.start();
        for (const value of [3, 4, 5]) port1.postMessage(value);
        await withTimeout(done.promise);
        deepStrictEqual(seen, [1, 2, 3, 4, 5]);
    } finally {
        closeChannels(channel);
    }
});

Deno.test('MessageChannel: postMessage clones shared views and detaches only transferred buffers', async () => {
    const channel = new MessageChannel();
    const { port1, port2 } = channel;
    try {
        const buffer = new ArrayBuffer(8);
        const first = new Uint8Array(buffer, 0, 4);
        const second = new Uint8Array(buffer, 2, 4);
        first.set([1, 2, 3, 4]);
        second.set([5, 6], 2);
        const { data } = await receive(port2, () => port1.postMessage({ first, second }));
        ok(data.first instanceof Uint8Array && data.second instanceof Uint8Array);
        strictEqual(data.first.buffer, data.second.buffer);
        ok(data.first.buffer !== buffer);
        strictEqual(data.first.byteOffset, 0);
        strictEqual(data.second.byteOffset, 2);
        deepStrictEqual(data.second, Uint8Array.of(3, 4, 5, 6));
        strictEqual(buffer.byteLength, 8);

        for (const options of [false, true]) {
            const source = Uint8Array.of(1, 2, 3).buffer;
            const received = receive(port2, () => {
                if (options) port1.postMessage({ source }, { transfer: [source] });
                else port1.postMessage({ source }, [source]);
            });
            strictEqual(source.byteLength, 0);
            const payload = (await received).data;
            ok(payload.source instanceof ArrayBuffer);
            deepStrictEqual(new Uint8Array(payload.source), Uint8Array.of(1, 2, 3));
        }
        const detached = receive(port2, () => port1.postMessage({ tag: 'buffer-only' }, [buffer]));
        strictEqual(buffer.byteLength, 0);
        deepStrictEqual((await detached).data, { tag: 'buffer-only' });
    } finally {
        closeChannels(channel);
    }
});

Deno.test('structuredClone: self.structuredClone moves a port alongside copied data', async () => {
    const channel = new MessageChannel();
    const original = ['hello world'];
    let moved: MessagePort | undefined;
    try {
        const cloned = self.structuredClone([original, channel.port1] as const, { transfer: [channel.port1] });
        moved = cloned[1];
        ok(cloned[0] !== original);
        deepStrictEqual(cloned[0], original);
        await checkMoved(channel, moved);
    } finally {
        moved?.close();
        closeChannels(channel);
    }
});

for (const mode of ['list', 'options', 'transfer only']) {
    Deno.test('MessageChannel: transferred port moves once (' + mode + ')', async () => {
        const main = new MessageChannel();
        const extra = new MessageChannel();
        const payload = { port: extra.port1 };
        const transfer = [extra.port1];
        const invalid = { name: 'DataCloneError' };
        let moved: MessagePort | undefined;
        try {
            if (mode === 'list') {
                throws(() => main.port1.postMessage(payload), invalid);
                throws(() => main.port1.postMessage(payload, [extra.port1, extra.port1]), invalid);
            }
            const event = await receive(main.port2, () => {
                if (mode === 'options') {
                    let reads = 0;
                    main.port1.postMessage(payload, { get transfer() { reads++; return transfer; } });
                    strictEqual(reads, 1);
                } else main.port1.postMessage(mode === 'list' ? payload : { tag: 'transfer-only' }, transfer);
            });
            moved = event.ports[0];
            strictEqual(event.ports.length, 1);
            if (mode === 'transfer only') deepStrictEqual(event.data, { tag: 'transfer-only' });
            else strictEqual(event.data.port, moved);
            await checkMoved(extra, moved);
            throws(() => main.port1.postMessage(payload, transfer), invalid);
        } finally {
            moved?.close();
            closeChannels(main, extra);
        }
    });
}

Deno.test('MessageChannel: queued transfers preserve event.ports order and peer identity', async () => {
    const main = new MessageChannel();
    const first = new MessageChannel();
    const second = new MessageChannel();
    const seen: MessageEvent[] = [];
    const done = Promise.withResolvers<void>();
    try {
        main.port1.postMessage('before');
        main.port1.postMessage({ first: first.port1, second: second.port1 }, [first.port1, second.port1]);
        main.port2.addEventListener('message', event => {
            seen.push(event);
            if (seen.length === 2) done.resolve();
        });
        main.port2.start();
        await withTimeout(done.promise);
        strictEqual(seen[0].data, 'before');
        strictEqual(seen[0].ports.length, 0);
        const { data, ports } = seen[1];
        strictEqual(ports.length, 2);
        strictEqual(data.first, ports[0]);
        strictEqual(data.second, ports[1]);
        await checkMoved(first, ports[0]);
        await checkMoved(second, ports[1]);
    } finally {
        for (const event of seen) for (const port of event.ports) port.close();
        closeChannels(main, first, second);
    }
});
