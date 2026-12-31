import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { MessageChannel, MessagePort, receiveMessageOnPort } from 'node:worker_threads';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

async function withMessageChannel(run: (channel: MessageChannel) => void | Promise<void>) {
    const channel = new MessageChannel();
    try {
        await run(channel);
    } finally {
        channel.port1.close();
        channel.port2.close();
    }
}

function nextEvent(port: MessagePort) {
    const { promise, resolve, reject } = Promise.withResolvers<{ data: unknown; ports: MessagePort[] }>();
    port.onmessage = event => resolve({ data: event.data, ports: event.ports });
    port.onmessageerror = reject;
    return withTimeout(promise, 1000, 'MessagePort event');
}

Deno.test('worker_threads: synchronous reads drain independent started and unstarted queues in order', () => {
    const channels = [new MessageChannel(), new MessageChannel()];
    try {
        channels[0].port2.start();
        channels.forEach(({ port1 }, index) => {
            port1.postMessage({ index });
            port1.postMessage(undefined);
        });
        channels.forEach(({ port2 }, index) => {
            deepStrictEqual(receiveMessageOnPort(port2), { message: { index } });
            deepStrictEqual(receiveMessageOnPort(port2), { message: undefined });
            strictEqual(receiveMessageOnPort(port2), undefined);
        });
    } finally {
        for (const { port1, port2 } of channels) {
            port1.close();
            port2.close();
        }
    }
});

Deno.test('worker_threads: addListener starts delivery, off removes only the selected listener', () => withMessageChannel(async ({ port1, port2 }) => {
    const messages: unknown[] = [];
    const removed = () => messages.push('removed');
    port1.addListener('message', value => messages.push(value));
    strictEqual(port1.hasRef(), true);
    port1.on('message', removed);
    port1.on('message', value => messages.push([value, 'second']));
    port1.off('message', removed);
    const delivered = once(port1, 'message');
    port2.postMessage('hi');
    await withTimeout(delivered, 1000, 'ordered delivery');
    deepStrictEqual(messages, ['hi', ['hi', 'second']]);
}));

Deno.test('worker_threads: nested data is snapshotted and Buffer becomes Uint8Array', () => withMessageChannel(({ port1, port2 }) => {
    const shared = { bytes: Buffer.from('abc') };
    port2.postMessage({ nested: [shared], shared });
    shared.bytes.fill(0);
    const { message } = receiveMessageOnPort(port1)!;
    strictEqual(message.nested[0], message.shared);
    const { bytes } = message.shared;
    ok(bytes instanceof Uint8Array);
    strictEqual(Buffer.isBuffer(bytes), false);
    strictEqual(decodeUtf8(bytes), 'abc');
}));

for (const transfer of [false, true]) {
    Deno.test('worker_threads: overlapping views share one ' + (transfer ? 'transferred' : 'cloned') + ' buffer', () => withMessageChannel(({ port1, port2 }) => {
        const buffer = new ArrayBuffer(8);
        const bytes = new Uint8Array(buffer, 1, 3);
        const view = new DataView(buffer, 2, 4);
        bytes.set([5, 6, 7]);
        const unused = new ArrayBuffer(4);
        port2.postMessage({ bytes, view }, transfer ? [buffer, unused] : []);
        strictEqual(buffer.byteLength, transfer ? 0 : 8);
        strictEqual(unused.byteLength, transfer ? 0 : 4);
        const { message } = receiveMessageOnPort(port1)!;
        deepStrictEqual(Object.keys(message).sort(), ['bytes', 'view']);
        ok(message.bytes instanceof Uint8Array);
        ok(message.view instanceof DataView);
        strictEqual(message.bytes.buffer, message.view.buffer);
        ok(message.bytes.buffer !== buffer);
        strictEqual(message.bytes.buffer.byteLength, 8);
        strictEqual(message.bytes.byteOffset, 1);
        deepStrictEqual([...message.bytes], [5, 6, 7]);
        strictEqual(message.view.byteOffset, 2);
        strictEqual(message.view.byteLength, 4);
        strictEqual(message.view.getUint16(0), 0x0607);
        message.view.setUint8(0, 9);
        strictEqual(message.bytes[1], 9);
        if (!transfer) strictEqual(bytes[1], 6);
    }));
}

Deno.test('worker_threads: invalid transfer lists leave buffers and ports usable', () => withMessageChannel(async main => {
    await withMessageChannel(({ port1, port2 }) => {
        const buffer = new ArrayBuffer(4);
        const value = { buffer, port: port1 };
        const invalid = { name: 'DataCloneError' };
        throws(() => main.port2.postMessage(value, [buffer]), invalid);
        throws(() => main.port2.postMessage(value, [buffer, buffer, port1]), invalid);
        throws(() => main.port2.postMessage(value, [buffer, port1, port1]), invalid);
        throws(() => Reflect.apply(main.port2.postMessage, main.port2, [value, [buffer, port1, new Uint8Array(buffer)]]), invalid);
        strictEqual(buffer.byteLength, 4);
        strictEqual(receiveMessageOnPort(main.port1), undefined);
        strictEqual(port1.postMessage('still-open'), true);
        deepStrictEqual(receiveMessageOnPort(port2), { message: 'still-open' });
    });
}));

Deno.test('worker_threads: transfer moves pending queues without inheriting dispatch state', () => withMessageChannel(async main => {
    for (const started of [false, true]) {
        await withMessageChannel(async ({ port1, port2 }) => {
            if (started) {
                port2.start();
                port2.ref();
            }
            port1.postMessage('before-transfer');
            const received = nextEvent(main.port1);
            main.port2.postMessage(port2, [port2]);
            const { data: moved } = await received;
            ok(moved instanceof MessagePort);
            try {
                strictEqual(moved.hasRef(), false);
                await tick();
                const [value] = await withTimeout(once(moved, 'message'), 1000, 'queued delivery');
                strictEqual(value, 'before-transfer');
            } finally {
                moved.close();
            }
        });
    }
}));

Deno.test('worker_threads: transfer during dispatch moves the remaining messages', () => withMessageChannel(async main => {
    await withMessageChannel(async ({ port1, port2 }) => {
        const messages: unknown[] = [];
        const received = nextEvent(main.port1);
        port2.onmessage = event => {
            messages.push(event.data);
            if (event.data === 'first') main.port2.postMessage(port2, [port2]);
        };
        port1.postMessage('first');
        port1.postMessage('second');
        const { data: moved } = await received;
        ok(moved instanceof MessagePort);
        try {
            strictEqual((await nextEvent(moved)).data, 'second');
            deepStrictEqual(messages, ['first']);
        } finally {
            moved.close();
        }
    });
}));

Deno.test('worker_threads: event.ports preserves transfer order, including ports absent from data', () => withMessageChannel(async main => {
    const first = new MessageChannel();
    const second = new MessageChannel();
    const transfer = [first.port1, second.port1];
    let moved: MessagePort[] = [];
    try {
        const received = nextEvent(main.port1);
        main.port2.postMessage({ get first() { transfer.reverse(); return first.port1; } }, transfer);
        const event = await received;
        moved = event.ports;
        strictEqual(moved.length, 2);
        const data = event.data as { first: MessagePort };
        strictEqual(data.first, moved[0]);
        deepStrictEqual(Object.keys(data), ['first']);
        strictEqual(second.port1.postMessage('after-transfer'), undefined);
        throws(() => main.port2.postMessage(first.port1, [first.port1]), { name: 'DataCloneError' });
        const replies = moved.map(nextEvent);
        second.port2.postMessage('second');
        first.port2.postMessage('first');
        deepStrictEqual((await Promise.all(replies)).map(reply => reply.data), ['first', 'second']);
    } finally {
        for (const port of [...transfer, first.port2, second.port2, ...moved]) port.close();
    }
}));

Deno.test('worker_threads: sending to a closed peer closes discarded transferred endpoints', () => withMessageChannel(async ({ port1, port2 }) => {
    await withMessageChannel(async transferred => {
        const closed = once(port2, 'close');
        port2.close();
        strictEqual(port1.postMessage('to-closed'), true);
        const discarded = once(transferred.port2, 'close');
        strictEqual(port1.postMessage({ port: transferred.port1 }, [transferred.port1]), true);
        await withTimeout(Promise.all([closed, discarded]), 1000, 'close events');
        strictEqual(transferred.port1.postMessage('after-transfer'), undefined);
    });
}));
