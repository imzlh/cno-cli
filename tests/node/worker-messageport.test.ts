import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { MessageChannel, MessagePort, receiveMessageOnPort } from 'node:worker_threads';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';

async function withMessageChannel<T>(fn: (channel: MessageChannel) => T | Promise<T>): Promise<T> {
    const channel = new MessageChannel();
    try {
        return await fn(channel);
    } finally {
        channel.port1.close();
        channel.port2.close();
    }
}

Deno.test('worker_threads upstream: receiveMessageOnPort drains started and unstarted independent queues', () => {
    const channels = [new MessageChannel(), new MessageChannel(), new MessageChannel()];
    try {
        strictEqual(receiveMessageOnPort(channels[0].port2), undefined);
        for (const { port2 } of channels.slice(1)) port2.start();

        for (const { port1 } of channels) {
            port1.postMessage({ first: true });
            port1.postMessage({ second: true });
        }

        for (const { port2 } of channels) {
            strictEqual(receiveMessageOnPort(port2)?.message.first, true);
            strictEqual(receiveMessageOnPort(port2)?.message.second, true);
            strictEqual(receiveMessageOnPort(port2), undefined);
        }
    } finally {
        for (const { port1, port2 } of channels) {
            port1.close();
            port2.close();
        }
    }
});

Deno.test('worker_threads upstream: addListener starts a MessagePort', async () => {
    strictEqual(MessagePort.prototype.addListener, MessagePort.prototype.on);
    const { port1, port2 } = new MessageChannel();
    try {
        const got = new Promise<unknown>((resolve) => {
            port2.addListener('message', resolve);
        });
        strictEqual(port2.hasRef(), true);
        port1.postMessage('via-add-listener');
        strictEqual(await got, 'via-add-listener');
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test('worker_threads upstream: MessagePort.off removes a message listener', async () => {
    strictEqual(MessagePort.prototype.off, MessagePort.prototype.removeListener);
    const { port1, port2 } = new MessageChannel();
    try {
        const messages: unknown[] = [];
        const removed = (message: unknown) => messages.push(['removed', message]);
        const kept = (message: unknown) => {
            messages.push(message);
            port1.close();
            port2.close();
        };
        port1.on('message', removed);
        port1.on('message', kept);
        port1.off('message', removed);
        port2.postMessage('Hello World!');
        await new Promise((resolve) => port1.on('close', resolve));
        deepStrictEqual(messages, ['Hello World!']);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test('worker_threads: postMessage clones nested objects', () => withMessageChannel(async ({ port1, port2 }) => {
    ok(port1 instanceof MessagePort);
    ok(port2 instanceof MessagePort);
    const got = new Promise<any>((resolve) => { port2.onmessage = (e) => resolve(e.data); });
    port1.postMessage({ deep: { arr: [1, 2, { x: 'y' }] } });
    const msg = await got;
    strictEqual(msg.deep.arr[2].x, 'y');
}));

Deno.test('worker_threads: receiveMessageOnPort clones Buffer payloads as Uint8Array', () => withMessageChannel(({ port1, port2 }) => {
    port2.postMessage(Buffer.from('abc'));
    const msg = receiveMessageOnPort(port1);
    ok(msg);
    ok(msg!.message instanceof Uint8Array);
    ok(!Buffer.isBuffer(msg!.message));
    strictEqual(decodeUtf8(msg!.message as Uint8Array), 'abc');
}));

Deno.test('worker_threads: postMessage transfer detaches source ArrayBuffer', () => withMessageChannel(async ({ port1, port2 }) => {
    const buffer = new ArrayBuffer(4);
    new Uint8Array(buffer).set([1, 2, 3, 4]);
    const got = new Promise<Uint8Array>((resolve) => {
        port1.on('message', (value) => resolve(value as Uint8Array));
    });
    port2.postMessage(new Uint8Array(buffer), [buffer]);
    const received = await got;
    ok(received instanceof Uint8Array);
    strictEqual(received.length, 4);
    strictEqual(received[2], 3);
    strictEqual(buffer.byteLength, 0);
}));

Deno.test('worker_threads: postMessage transfer preserves typed array view metadata', () => withMessageChannel(async ({ port1, port2 }) => {
    const buffer = new ArrayBuffer(8);
    const view = new Uint8Array(buffer, 2, 3);
    view.set([5, 6, 7]);
    const got = new Promise<Uint8Array>((resolve) => {
        port1.on('message', (value) => resolve((value as { view: Uint8Array }).view));
    });
    port2.postMessage({ view }, [buffer]);
    const received = await got;
    ok(received instanceof Uint8Array);
    strictEqual(received.byteOffset, 2);
    strictEqual(received.length, 3);
    strictEqual(received[1], 6);
    strictEqual(received.buffer.byteLength, 8);
    strictEqual(buffer.byteLength, 0);
}));

Deno.test('worker_threads: postMessage transfer preserves shared backing buffer across views', () => withMessageChannel(async ({ port1, port2 }) => {
    const buffer = new ArrayBuffer(8);
    const a = new Uint8Array(buffer, 0, 4);
    const b = new Uint8Array(buffer, 2, 4);
    a.set([1, 2, 3, 4]);
    b.set([5, 6], 2);
    const got = new Promise<{ a: Uint8Array; b: Uint8Array }>((resolve) => {
        port1.on('message', (value) => resolve(value as { a: Uint8Array; b: Uint8Array }));
    });
    port2.postMessage({ a, b }, [buffer]);
    const received = await got;
    strictEqual(received.a.buffer, received.b.buffer);
    strictEqual(received.a.byteOffset, 0);
    strictEqual(received.b.byteOffset, 2);
    strictEqual(received.b[3], 6);
    strictEqual(buffer.byteLength, 0);
}));

Deno.test('worker_threads: postMessage transfer preserves DataView metadata', () => withMessageChannel(async ({ port1, port2 }) => {
    const buffer = new ArrayBuffer(8);
    const view = new DataView(buffer, 2, 4);
    view.setUint16(0, 0xabcd);
    const got = new Promise<DataView>((resolve) => {
        port1.on('message', (value) => resolve((value as { view: DataView }).view));
    });
    port2.postMessage({ view }, [buffer]);
    const received = await got;
    ok(received instanceof DataView);
    strictEqual(received.byteOffset, 2);
    strictEqual(received.byteLength, 4);
    strictEqual(received.getUint16(0), 0xabcd);
    strictEqual(received.buffer.byteLength, 8);
    strictEqual(buffer.byteLength, 0);
}));

Deno.test('worker_threads: transfer-only ArrayBuffer detaches without payload reference', () => withMessageChannel(async ({ port1, port2 }) => {
    const buffer = new ArrayBuffer(4);
    new Uint8Array(buffer).set([1, 2, 3, 4]);
    const got = new Promise<any>((resolve) => {
        port1.on('message', (value) => resolve(value));
    });
    port2.postMessage({ tag: 'buffer-only' }, [buffer]);
    strictEqual(buffer.byteLength, 0);
    const received = await got;
    strictEqual(received.tag, 'buffer-only');
    strictEqual('buffer' in received, false);
}));

Deno.test('worker_threads: postMessage preserves shared backing buffer without transfer', () => withMessageChannel(async ({ port1, port2 }) => {
    const buffer = new ArrayBuffer(8);
    const a = new Uint8Array(buffer, 0, 4);
    const b = new Uint8Array(buffer, 2, 4);
    a.set([1, 2, 3, 4]);
    b.set([5, 6], 2);
    const got = new Promise<{ a: Uint8Array; b: Uint8Array }>((resolve) => {
        port1.on('message', (value) => resolve(value as { a: Uint8Array; b: Uint8Array }));
    });
    port2.postMessage({ a, b });
    const received = await got;
    ok(received.a instanceof Uint8Array);
    ok(received.b instanceof Uint8Array);
    strictEqual(received.a.buffer, received.b.buffer);
    ok(received.a.buffer !== buffer);
    strictEqual(received.a.byteOffset, 0);
    strictEqual(received.b.byteOffset, 2);
    strictEqual(received.b[3], 6);
    strictEqual(buffer.byteLength, 8);
}));

Deno.test('worker_threads: ArrayBuffer view is not transferable', () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const buffer = new ArrayBuffer(4);
        const view = new Uint8Array(buffer);
        throws(
            () => port2.postMessage({ view }, [view]),
            { name: 'DataCloneError' },
            'typed array views must not be accepted as transfer entries',
        );
        strictEqual(buffer.byteLength, 4);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test('worker_threads: duplicate transfer list throws before detach', () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const buffer = new ArrayBuffer(4);
        throws(
            () => port2.postMessage({ buffer }, [buffer, buffer]),
            { name: 'DataCloneError' },
            'duplicate transfer list entries must throw',
        );
        strictEqual(buffer.byteLength, 4);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test('worker_threads: MessagePort without transfer list is rejected', () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    try {
        throws(
            () => main.port2.postMessage({ port: extra.port1 }),
            { name: 'DataCloneError' },
            'MessagePort must be listed in transfer list',
        );
        strictEqual(extra.port1.postMessage('still-open'), true);
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port1.close();
        extra.port2.close();
    }
});

Deno.test('worker_threads: duplicate MessagePort transfer throws before detach', () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    try {
        throws(
            () => main.port2.postMessage({ port: extra.port1 }, [extra.port1, extra.port1]),
            { name: 'DataCloneError' },
            'duplicate transferred MessagePort must throw',
        );
        strictEqual(extra.port1.postMessage('still-open'), true);
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port1.close();
        extra.port2.close();
    }
});

Deno.test('worker_threads: transferred MessagePort cannot be transferred again', async () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    const moved: MessagePort[] = [];
    try {
        const got = new Promise<void>((resolve) => {
            main.port1.onmessage = (event) => {
                moved.push((event.data as { port: MessagePort }).port);
                resolve();
            };
        });
        main.port2.postMessage({ port: extra.port1 }, [extra.port1]);
        await got;

        throws(() => main.port2.postMessage({ port: extra.port1 }, [extra.port1]), 'already transferred source port must not be transferable again');
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port2.close();
        for (const port of moved) port.close();
    }
});

Deno.test('worker_threads: postMessage can transfer a MessagePort', async () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    try {
        const got = new Promise<string>((resolve) => {
            main.port1.on('message', (value) => {
                const transferredPort = (value as { port: MessagePort }).port;
                transferredPort.on('message', (message) => {
                    transferredPort.close();
                    resolve(message as string);
                });
                transferredPort.start();
                extra.port2.postMessage('hello');
            });
        });
        main.port2.postMessage({ port: extra.port1 }, [extra.port1]);
        strictEqual(await got, 'hello');
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port2.close();
    }
});

Deno.test('worker_threads: MessagePort transfer moves pending queues without inheriting dispatch state', async () => {
    for (const started of [false, true]) {
        const main = new MessageChannel();
        const queued = new MessageChannel();
        let transferred: MessagePort | undefined;
        try {
            if (started) {
                queued.port2.start();
                queued.port2.ref();
            }
            queued.port1.postMessage('queued-before-transfer');
            const received = new Promise<MessagePort>((resolve) => {
                main.port1.onmessage = (event) => resolve((event.data as { port: MessagePort }).port);
            });
            main.port2.postMessage({ port: queued.port2 }, [queued.port2]);
            transferred = await withTimeout(received, 1000, 'transferred port was not delivered');
            strictEqual(transferred.hasRef(), false);
            await new Promise((resolve) => setTimeout(resolve, 0));
            const got = new Promise<string>((resolve) => {
                transferred!.onmessage = (message) => resolve(message.data as string);
            });
            strictEqual(await withTimeout(got, 1000, 'transferred port lost its queued message'),
                'queued-before-transfer');
        } finally {
            transferred?.close();
            main.port1.close();
            main.port2.close();
            queued.port1.close();
            queued.port2.close();
        }
    }
    const main = new MessageChannel();
    const source = new MessageChannel();
    const messages: string[] = [];
    let transferred: MessagePort | undefined;
    try {
        const moved = new Promise<MessagePort>((resolve) => {
            main.port1.onmessage = (event) => resolve((event.data as { port: MessagePort }).port);
        });
        source.port2.onmessage = (event) => {
            messages.push('source:' + event.data);
            if (event.data === 'first') main.port2.postMessage({ port: source.port2 }, [source.port2]);
        };
        source.port1.postMessage('first');
        source.port1.postMessage('second');
        transferred = await withTimeout(moved, 1000, 'draining port was not transferred');
        const drained = new Promise<void>((resolve) => {
            transferred!.onmessage = (event) => {
                messages.push('receiver:' + event.data);
                resolve();
            };
        });
        await withTimeout(drained, 1000, 'transferred drain did not resume');
        deepStrictEqual(messages, ['source:first', 'receiver:second']);
    } finally {
        transferred?.close();
        main.port1.close();
        main.port2.close();
        source.port1.close();
        source.port2.close();
    }
});

Deno.test('worker_threads: transfer list MessagePort appears in event.ports without payload reference', async () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    const moved: MessagePort[] = [];
    try {
        const got = new Promise<string>((resolve) => {
            main.port1.onmessage = (event) => {
                strictEqual((event.data as any).tag, 'transfer-only');
                strictEqual(event.ports?.length, 1);
                moved.push(event.ports![0]);
                event.ports![0].onmessage = (message) => resolve(message.data as string);
                extra.port2.postMessage('from-other-end');
            };
        });
        main.port2.postMessage({ tag: 'transfer-only' }, [extra.port1]);
        strictEqual(extra.port1.postMessage('after-transfer'), undefined);
        strictEqual(await got, 'from-other-end');
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port2.close();
        for (const port of moved) port.close();
    }
});

Deno.test('worker_threads: onmessage event exposes transferred ports in order', async () => {
    const main = new MessageChannel();
    const first = new MessageChannel();
    const second = new MessageChannel();
    const moved: MessagePort[] = [];
    try {
        const got = new Promise<string[]>((resolve) => {
            const replies: string[] = [];
            main.port1.onmessage = (event) => {
                strictEqual(event.ports?.length, 2);
                strictEqual((event.data as any).first, event.ports![0]);
                strictEqual((event.data as any).second, event.ports![1]);
                moved.push(event.ports![0], event.ports![1]);
                event.ports![0].onmessage = (message) => {
                    replies.push(message.data as string);
                    if (replies.length === 2) resolve(replies);
                };
                event.ports![1].onmessage = (message) => {
                    replies.push(message.data as string);
                    if (replies.length === 2) resolve(replies);
                };
                first.port2.postMessage('first');
                second.port2.postMessage('second');
            };
        });
        const transfer = [first.port1, second.port1];
        main.port2.postMessage({
            get first() { transfer.reverse(); return first.port1; },
            second: second.port1,
        }, transfer);
        strictEqual((await got).sort().join(','), 'first,second');
    } finally {
        main.port1.close();
        main.port2.close();
        first.port2.close();
        second.port2.close();
        for (const port of moved) port.close();
    }
});

Deno.test({ name: 'worker_threads: port.close fires close', timeout: 10000 }, async () => {
    const { port1 } = new MessageChannel();
    try {
        const closed = new Promise<void>((resolve) => port1.once('close', resolve));
        port1.close();
        await withTimeout(closed, 1000, 'MessagePort close event was not emitted');
    } finally {
        port1.close();
    }
});

Deno.test({ name: 'worker_threads: postMessage to closed port returns true without leaking transferred ports', timeout: 10000 }, async () => {
    const { port1, port2 } = new MessageChannel();
    const transferred = new MessageChannel();
    try {
        port2.close();
        strictEqual(port1.postMessage('to-closed'), true);

        const peerClosed = new Promise<void>((resolve) => {
            transferred.port2.once('close', resolve);
        });
        strictEqual(port1.postMessage({ port: transferred.port1 }, [transferred.port1]), true);
        await withTimeout(peerClosed, 1000, 'discarded transferred port did not close its peer');
        strictEqual(transferred.port1.postMessage('after-transfer'), undefined);
    } finally {
        port1.close();
        port2.close();
        transferred.port1.close();
        transferred.port2.close();
    }
});

Deno.test('worker_threads: on("message") receives values after start()', async () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const got = new Promise<number>((resolve) => {
            port1.on('message', (value) => resolve(value as number));
        });
        port1.start();
        port2.postMessage(123);
        strictEqual(await got, 123);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test('worker_threads upstream: MessagePort.on invokes all message listeners in order', async () => {
    const { port1, port2 } = new MessageChannel();
    try {
        const output: string[] = [];
        const done = new Promise<void>((resolve) => {
            port1.on('message', (value) => output.push(value as string));
            port1.on('message', (value) => output.push(`${value as string}:two`));
            port1.on('message', (value) => {
                output.push(`${value as string}:three`);
                resolve();
            });
        });
        port2.postMessage('hi');
        await done;
        strictEqual(output.join(','), 'hi,hi:two,hi:three');
    } finally {
        port1.close();
        port2.close();
    }
});
