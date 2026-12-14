import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import * as http from 'node:http';
import * as net from 'node:net';

function trackedSignal() {
    const controller = new AbortController();
    const signal = controller.signal;
    const listeners = new Set<EventListenerOrEventListenerObject>();
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (...[type, listener, options]: Parameters<AbortSignal['addEventListener']>) => {
        if (type === 'abort' && listener) listeners.add(listener);
        add(type, listener, options);
    };
    signal.removeEventListener = (...[type, listener, options]: Parameters<AbortSignal['removeEventListener']>) => {
        if (type === 'abort' && listener) listeners.delete(listener);
        remove(type, listener, options);
    };
    return { controller, signal, listeners };
}

Deno.test('net: destroying a socket releases its constructor AbortSignal listener', async () => {
    const { signal, listeners } = trackedSignal();
    const socket = new net.Socket({ signal });
    const closed = new Promise<void>((resolve) => socket.once('close', resolve));
    socket.destroy();
    await closed;
    strictEqual(listeners.size, 0);
});

Deno.test('net: a failed lookup releases its connect AbortSignal listener', async () => {
    const { signal, listeners } = trackedSignal();
    const socket = new net.Socket();
    const error = Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' });
    socket.on('error', (seen: NodeJS.ErrnoException) => strictEqual(seen.code, error.code));
    const closed = new Promise<void>((resolve) => socket.once('close', resolve));
    const options: net.TcpSocketConnectOpts & { signal: AbortSignal } = {
        host: 'cleanup.invalid', port: 80, signal,
        lookup: (_host, _options, callback) => queueMicrotask(() => callback(error, '', 4)),
    };
    socket.connect(options);
    await closed;
    strictEqual(listeners.size, 0);
});

Deno.test('net: a pre-aborted constructor signal emits AbortError then close', async () => {
    const controller = new AbortController();
    controller.abort();
    const socket = new net.Socket({ signal: controller.signal });
    const events: string[] = [];
    socket.on('error', (error: NodeJS.ErrnoException) => events.push(error.code!));
    await new Promise<void>((resolve) => socket.once('close', () => {
        events.push('close');
        resolve();
    }));
    deepStrictEqual(events, ['ABORT_ERR', 'close']);
});

for (const transport of ['tcp', 'pipe'] as const) {
    Deno.test({
        name: `net: ${transport} listen signal is released across close and relisten`,
        timeout: 10000,
    }, async () => {
        const directory = transport === 'pipe' ? Deno.makeTempDirSync({ prefix: 'cno-server-signal-' }) : undefined;
        const target: net.ListenOptions = directory
            ? { path: Deno.build.os === 'windows' ? `\\\\.\\pipe\\cno-server-signal-${crypto.randomUUID()}` : `${directory}/server.sock` }
            : { host: '127.0.0.1', port: 0 };
        const constructorSignal = trackedSignal();
        const server = net.createServer({ allowHalfOpen: false, signal: constructorSignal.signal });
        const { signal, listeners } = trackedSignal();

        try {
            strictEqual(constructorSignal.listeners.size, 0);
            for (const invalidSignal of [null, false, 1, {}]) {
                throws(() => server.listen({ ...target, signal: invalidSignal as AbortSignal }), { code: 'ERR_INVALID_ARG_TYPE' });
                strictEqual(server.listening, false);
            }
            const registration = trackedSignal();
            const registrationError = new Error('abort listener registration failed');
            const add = registration.signal.addEventListener;
            registration.signal.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
                add(...args);
                throw registrationError;
            };
            throws(() => server.listen({ ...target, signal: registration.signal }), error => error === registrationError);
            strictEqual(server.listening, false);
            strictEqual(registration.listeners.size, 0);
            strictEqual(server.listenerCount('close'), 0);
            registration.controller.abort();
            for (let round = 0; round < 3; round++) {
                await new Promise<void>((resolve, reject) => {
                    server.once('error', reject);
                    server.listen({ ...target, signal }, () => {
                        server.removeListener('error', reject);
                        resolve();
                    });
                });
                strictEqual(listeners.size, 1);
                await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
                strictEqual(listeners.size, 0);
            }
            const busy = net.createServer();
            try {
                await new Promise<void>((resolve, reject) => {
                    busy.once('error', reject);
                    busy.listen(target, resolve);
                });
                const occupied = transport === 'tcp'
                    ? { host: '127.0.0.1', port: (busy.address() as net.AddressInfo).port }
                    : target;
                const replacement = transport === 'tcp' ? target : { path: `${target.path}-retry` };
                for (const preAborted of [false, true]) {
                    const failedSignal = trackedSignal();
                    if (preAborted) failedSignal.controller.abort();
                    const failed = new Promise<void>(resolve => server.once('error', (error: NodeJS.ErrnoException) => {
                        strictEqual(error.code, 'EADDRINUSE');
                        strictEqual(error.syscall, 'listen');
                        resolve();
                    }));
                    server.listen({ ...occupied, signal: failedSignal.signal });
                    strictEqual(server.listening, false);
                    strictEqual(failedSignal.listeners.size, 0);
                    await new Promise<void>((resolve, reject) => {
                        const onClose = () => reject(new Error('failed listen signal closed the replacement listener'));
                        server.once('close', onClose);
                        server.listen({ ...replacement, signal }, () => {
                            server.removeListener('close', onClose);
                            resolve();
                        });
                    });
                    await failed;
                    strictEqual(listeners.size, 1);
                    failedSignal.controller.abort();
                    strictEqual(server.listening, true);
                    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
                    strictEqual(listeners.size, 0);
                }
            } finally {
                if (busy.listening) await new Promise<void>(resolve => busy.close(() => resolve()));
            }
        } finally {
            if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
            if (directory) Deno.removeSync(directory, { recursive: true });
        }
    });

    Deno.test({
        name: `net: ${transport} listen signal abort closes asynchronously and releases its listener`,
        timeout: 10000,
    }, async () => {
        const directory = transport === 'pipe' ? Deno.makeTempDirSync({ prefix: 'cno-server-abort-' }) : undefined;
        const target: net.ListenOptions = directory
            ? { path: Deno.build.os === 'windows' ? `\\\\.\\pipe\\cno-server-abort-${crypto.randomUUID()}` : `${directory}/server.sock` }
            : { host: '127.0.0.1', port: 0 };

        try {
            for (const preAborted of [false, true]) {
                const { controller, signal, listeners } = trackedSignal();
                if (preAborted) controller.abort();
                const server = net.createServer();
                const events: string[] = [];
                server.on('listening', () => events.push('listening'));
                server.on('close', () => events.push('close'));
                const closed = new Promise<void>((resolve) => server.once('close', resolve));

                try {
                    const listening = preAborted
                        ? undefined
                        : new Promise<void>((resolve, reject) => {
                            server.once('error', reject);
                            server.listen({ ...target, signal }, resolve);
                        });
                    if (preAborted) server.listen({ ...target, signal });
                    strictEqual(events.length, 0);
                    if (listening) {
                        await listening;
                        strictEqual(listeners.size, 1);
                        controller.abort();
                        strictEqual(server.listening, false);
                        deepStrictEqual(events, ['listening']);
                    }
                    await closed;
                    strictEqual(server.listening, false);
                    strictEqual(listeners.size, 0);
                    deepStrictEqual(events, preAborted ? ['close'] : ['listening', 'close']);
                } finally {
                    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
                }
            }
        } finally {
            if (directory) Deno.removeSync(directory, { recursive: true });
        }
    });
}

Deno.test('http: listen abort signal closes the listener and releases its subscription', async () => {
    const { signal, controller, listeners } = trackedSignal();
    const server = http.createServer();
    const listening = new Promise<void>(resolve => server.once('listening', resolve));
    const closed = new Promise<void>(resolve => server.once('close', resolve));
    server.listen({ host: '127.0.0.1', port: 0, signal });
    try {
        await listening;
        strictEqual(listeners.size, 1);
        controller.abort();
        await closed;
        strictEqual(server.listening, false);
        strictEqual(listeners.size, 0);
    } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

for (const send of ['end', 'write', 'flushHeaders'] as const) {
    Deno.test(`http: failed ${send} closes the request and releases its AbortSignal listener`, async () => {
        const { signal, listeners } = trackedSignal();
        const error = Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' });
        const request = http.request({
            host: 'cleanup.invalid', port: 80, agent: false, signal,
            lookup: (_host, _options, callback) => queueMicrotask(() => callback(error, '', 4)),
        });
        const events: string[] = [];
        request.on('error', (seen: NodeJS.ErrnoException) => events.push(seen.code!));
        const closed = new Promise<void>((resolve) => request.once('close', () => {
            events.push('close');
            resolve();
        }));
        if (send === 'flushHeaders') request.flushHeaders();
        else request[send]('payload');
        await closed;
        deepStrictEqual(events, ['ENOTFOUND', 'close']);
        strictEqual(listeners.size, 0);
    });
}
