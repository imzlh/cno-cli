import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import { withTimeout } from '../_helpers/timeout.ts';

async function assertNoMessage(port: MessagePort, send: () => void, label: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let listener: EventListener | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            listener = (event) => reject(new Error(`${label}: received unexpected message ${String((event as MessageEvent).data)}`));
            port.addEventListener('message', listener);
            port.start();
            timer = setTimeout(resolve, 100);
            send();
        });
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (listener) port.removeEventListener('message', listener);
    }
}

// ============================================================================
// MessageChannel / MessagePort
// ============================================================================

// --- 2. two-way messaging -------------------------------------------------

Deno.test('MessageChannel: two-way messaging', async () => {
    const { port1, port2 } = new MessageChannel();
    const reply = withTimeout(new Promise<any>((resolve) => {
        port1.onmessage = (ev) => resolve(ev.data);
        port2.onmessage = (ev) => port2.postMessage({ echo: ev.data });
        port1.postMessage('hi');
    }), 3000, 'MessageChannel two-way reply');
    try {
        const r = await reply;
        strictEqual(r.echo, 'hi');
    } finally {
        port1.close();
        port2.close();
    }
});

// --- 4. onmessage vs addEventListener both work ---------------------------

Deno.test('MessageChannel: onmessage and addEventListener both fire', async () => {
    const { port1, port2 } = new MessageChannel();
    let viaOn = 0, viaAdd = 0;
    let onData: unknown;
    let addData: unknown;
    const both = new Promise<void>((resolve) => {
        port2.onmessage = (event) => {
            onData = event.data;
            viaOn++;
            if (viaOn === 1 && viaAdd === 1) resolve();
        };
        port2.addEventListener('message', (event) => {
            addData = event.data;
            viaAdd++;
            if (viaOn === 1 && viaAdd === 1) resolve();
        });
    });
    try {
        port1.postMessage('x');
        await withTimeout(both, 3000, 'MessageChannel message listeners');
        strictEqual(viaOn, 1);
        strictEqual(viaAdd, 1);
        strictEqual(onData, 'x');
        strictEqual(addData, 'x');
    } finally {
        port1.close();
        port2.close();
    }
});

// --- 5. close() detaches the port -----------------------------------------

Deno.test('MessageChannel: postMessage on a closed port is a no-op', async () => {
    const { port1, port2 } = new MessageChannel();
    try {
        port1.close();
        strictEqual(port1.postMessage('b'), undefined);
    } finally {
        port1.close();
        port2.close();
    }
});

// --- 6. start() flushes queued messages -----------------------------------

Deno.test('MessageChannel: start flushes queued messages', async () => {
    const { port1, port2 } = new MessageChannel();
    const got = withTimeout(new Promise<string>((resolve) => {
        // post before onmessage is set; start() should still deliver
        port1.postMessage('queued');
        port2.onmessage = (ev) => resolve(ev.data);
        port2.start();
    }), 3000, 'MessageChannel queued message');
    try {
        strictEqual(await got, 'queued');
    } finally {
        port1.close();
        port2.close();
    }
});

for (const options of [false, true]) {
    Deno.test(`MessageChannel: ArrayBuffer transfer accepts ${options ? 'options object' : 'transfer list'}`, async () => {
        const { port1, port2 } = new MessageChannel();
        const ab = new Uint8Array([1, 2, 3]).buffer;
        try {
            const got = new Promise<{ buf: ArrayBuffer }>((resolve) => {
                port2.onmessage = (ev) => resolve(ev.data);
            });
            if (options) port1.postMessage({ buf: ab }, { transfer: [ab] });
            else port1.postMessage({ buf: ab }, [ab]);
            const data = await got;
            ok(data.buf instanceof ArrayBuffer);
            deepStrictEqual(new Uint8Array(data.buf), new Uint8Array([1, 2, 3]));
            strictEqual(ab.byteLength, 0);
        } finally {
            port1.close();
            port2.close();
        }
    });
}

Deno.test('MessageChannel: transfer-only ArrayBuffer detaches without payload reference', async () => {
    const { port1, port2 } = new MessageChannel();
    const ab = new ArrayBuffer(4);
    new Uint8Array(ab).set([1, 2, 3, 4]);
    try {
        const got = new Promise<any>((resolve) => {
            port2.onmessage = (ev) => resolve(ev.data);
        });
        port1.postMessage({ tag: 'buffer-only' }, [ab]);
        strictEqual(ab.byteLength, 0);
        const data = await got;
        strictEqual(data.tag, 'buffer-only');
        strictEqual('buffer' in data, false);
    } finally {
        port1.close();
        port2.close();
    }
});

Deno.test('MessageChannel: postMessage preserves shared backing buffer without transfer', async () => {
    const { port1, port2 } = new MessageChannel();
    const ab = new ArrayBuffer(8);
    const a = new Uint8Array(ab, 0, 4);
    const b = new Uint8Array(ab, 2, 4);
    a.set([1, 2, 3, 4]);
    b.set([5, 6], 2);
    try {
        const got = new Promise<any>((resolve) => {
            port2.onmessage = (ev) => resolve(ev.data);
        });
        port1.postMessage({ a, b });
        const data = await got;
        ok(data.a instanceof Uint8Array);
        ok(data.b instanceof Uint8Array);
        strictEqual(data.a.buffer, data.b.buffer);
        ok(data.a.buffer !== ab);
        strictEqual(data.a.byteOffset, 0);
        strictEqual(data.b.byteOffset, 2);
        strictEqual(data.b[3], 6);
        strictEqual(ab.byteLength, 8);
    } finally {
        port1.close();
        port2.close();
    }
});

for (const [name, options, payload, detachedMessage] of [
    ['transferring MessagePort moves the endpoint', false, 'hello', 'transferred source port must be detached'],
    ['transfer options object can move MessagePort', true, 'from-options', 'source port must be detached after options transfer'],
] as const) {
    Deno.test(`MessageChannel: ${name}`, async () => {
        const main = new MessageChannel();
        const extra = new MessageChannel();
        let moved: MessagePort | null = null;
        try {
            const got = new Promise<string>((resolve) => {
                main.port2.onmessage = (ev) => {
                    strictEqual(ev.ports.length, 1);
                    strictEqual(ev.data.port, ev.ports[0]);
                    moved = ev.data.port;
                    ok(moved instanceof MessagePort);
                    moved.onmessage = (message) => resolve(message.data);
                    extra.port2.postMessage(payload);
                };
            });
            if (options) main.port1.postMessage({ port: extra.port1 }, { transfer: [extra.port1] });
            else {
                throws(() => main.port1.postMessage({ port: extra.port1 }), 'MessagePort must be listed in transfer list');
                throws(() => main.port1.postMessage({ port: extra.port1 }, [extra.port1, extra.port1]), 'duplicate transferred MessagePort must throw');
                main.port1.postMessage({ port: extra.port1 }, [extra.port1]);
            }
            strictEqual(await got, payload);
            await assertNoMessage(extra.port2, () => extra.port1.postMessage('after-transfer'), detachedMessage);
            throws(() => main.port1.postMessage({ port: extra.port1 }, [extra.port1]), 'already transferred source port must not be transferable again');
        } finally {
            main.port1.close();
            main.port2.close();
            extra.port1.close();
            extra.port2.close();
            moved?.close();
        }
    });
}

Deno.test('MessageChannel: transfer list MessagePort appears in event.ports without payload reference', async () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    let moved: MessagePort | null = null;
    try {
        const got = new Promise<string>((resolve) => {
            main.port2.onmessage = (event) => {
                strictEqual(event.data.tag, 'transfer-only');
                strictEqual(event.ports.length, 1);
                moved = event.ports[0];
                ok(moved instanceof MessagePort);
                moved.onmessage = (message) => resolve(message.data);
                extra.port2.postMessage('from-other-end');
            };
        });
        main.port1.postMessage({ tag: 'transfer-only' }, [extra.port1]);
        strictEqual(
            extra.port1.postMessage('after-transfer'),
            undefined,
            'transferred source port must ignore later messages',
        );
        strictEqual(await got, 'from-other-end');
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port2.close();
        moved?.close();
    }
});

Deno.test('MessageChannel: transferring multiple MessagePorts preserves event.ports order', async () => {
    const main = new MessageChannel();
    const first = new MessageChannel();
    const second = new MessageChannel();
    const moved: MessagePort[] = [];
    try {
        const got = new Promise<string[]>((resolve) => {
            const replies: string[] = [];
            main.port2.onmessage = (event) => {
                strictEqual(event.ports.length, 2);
                strictEqual(event.data.first, event.ports[0]);
                strictEqual(event.data.second, event.ports[1]);
                moved.push(event.ports[0], event.ports[1]);
                event.ports[0].onmessage = (message) => {
                    replies.push(message.data);
                    if (replies.length === 2) resolve(replies);
                };
                event.ports[1].onmessage = (message) => {
                    replies.push(message.data);
                    if (replies.length === 2) resolve(replies);
                };
                first.port2.postMessage('first');
                second.port2.postMessage('second');
            };
        });
        main.port1.postMessage({ first: first.port1, second: second.port1 }, [first.port1, second.port1]);
        deepStrictEqual((await got).sort(), ['first', 'second']);
    } finally {
        main.port1.close();
        main.port2.close();
        first.port2.close();
        second.port2.close();
        for (const port of moved) port.close();
    }
});

Deno.test('MessageChannel: queued transfer keeps MessagePort in event.ports', async () => {
    const main = new MessageChannel();
    const extra = new MessageChannel();
    let moved: MessagePort | null = null;
    try {
        main.port1.postMessage('queued-before-transfer');
        main.port1.postMessage({ port: extra.port1 }, [extra.port1]);
        const got = new Promise<string>((resolve) => {
            main.port2.addEventListener('message', (event) => {
                if (!event.ports.length) return;
                moved = event.ports[0];
                moved.onmessage = (message) => resolve(message.data);
                extra.port2.postMessage('queued-port');
            });
        });
        strictEqual(await got, 'queued-port');
    } finally {
        main.port1.close();
        main.port2.close();
        extra.port2.close();
        moved?.close();
    }
});

// --- 9. multiple messages are delivered in order -------------------------

Deno.test('MessageChannel: messages delivered in order', async () => {
    const { port1, port2 } = new MessageChannel();
    const out: number[] = [];
    const all = withTimeout(new Promise<void>((resolve) => {
        port2.onmessage = (ev) => {
            out.push(ev.data);
            if (out.length === 5) resolve();
        };
        for (let i = 0; i < 5; i++) port1.postMessage(i);
    }), 3000, 'MessageChannel ordered messages');
    try {
        await all;
        deepStrictEqual(out, [0, 1, 2, 3, 4]);
    } finally {
        port1.close();
        port2.close();
    }
});
