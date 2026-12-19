/**
 * net.Server / net.Socket lifetime + half-open regressions.
 * Every expectation below was measured against real Node v24.18 first.
 */
import { strictEqual, ok } from 'node:assert';
import * as net from 'node:net';
import process from 'node:process';
import { close as closeServer, listenPort as listen } from '../_helpers/network';
import { withTimeout } from '../_helpers/timeout.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({
    name: "net: server.listen(p) then server.on('listening') still fires",
    timeout: 10000,
}, async () => {
    // `listen()` used to emit 'listening' INLINE, so this idiom — attaching the
    // handler on the line after listen() — never fired at all.
    const server = net.createServer();
    try {
        server.listen(0, '127.0.0.1');
        const listening = new Promise<void>((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        await withTimeout(listening, 2000, 'listening event did not fire after listen returned');
        strictEqual(server.listening, true);
    } finally {
        await closeServer(server);
    }
});

Deno.test({
    name: 'net: listen callback does not run before listen() returns',
    timeout: 10000,
}, async () => {
    const server = net.createServer();
    const order: string[] = [];
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => { order.push('listen-cb'); resolve(); });
        order.push('after-listen-returns');
    });
    strictEqual(order.join(','), 'after-listen-returns,listen-cb');
    await closeServer(server);
});

Deno.test({
    name: 'net: repeated listen/close rounds driven by await all complete',
    timeout: 15000,
}, async () => {
    // A close-cb resolving a promise whose continuation opened the next server
    // used to lose the second round entirely and abort the process.
    const closed: number[] = [];
    for (let i = 0; i < 3; i++) {
        const server = net.createServer();
        await listen(server);
        await closeServer(server);
        closed.push(i);
    }
    strictEqual(closed.join(','), '0,1,2');
});

Deno.test({
    name: 'net: allowHalfOpen=false flushes a write made from the end handler',
    timeout: 10000,
}, async () => {
    // THE DATA-LOSS CASE. Node treats allowHalfOpen:false as "auto-end after the
    // 'end' handler has run", so a farewell written from 'end' is delivered.
    // cno used to call end() inline, flipping `writable` false first, and the
    // peer silently received "" instead of the payload.
    let writableAtEnd = false;
    let writeAccepted = false;
    const server = net.createServer({ allowHalfOpen: false }, (socket) => {
        socket.resume();
        socket.on('error', () => { /* ignore */ });
        socket.on('end', () => {
            writableAtEnd = socket.writable;
            writeAccepted = socket.write('AFTER-END');
            socket.end();
        });
    });
    const port = await listen(server);

    const received = await new Promise<string>((resolve, reject) => {
        const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        let seen = '';
        client.on('data', (chunk) => { seen += chunk.toString(); });
        client.on('end', () => resolve(seen));
        client.on('error', reject);
        client.on('connect', () => client.end('HELLO'));
    });

    strictEqual(writableAtEnd, true);
    strictEqual(writeAccepted, true);
    strictEqual(received, 'AFTER-END');
    await closeServer(server);
});

Deno.test({
    name: 'net: a peer reset emits exactly one string-coded error then close',
    timeout: 10000,
}, async () => {
    // A fatal read error used to be emitted bare and left the socket open, so it
    // re-fired dozens of times — later ones raw native objects whose `.code` was
    // the NUMBER -4047 — and 'close' never arrived at all.
    const server = net.createServer((socket) => {
        socket.on('error', () => { /* ignore */ });
        // resetAndDestroy sends a TCP RST. destroy() alone races libuv's graceful
        // shutdown-and-drain and can degrade into a clean FIN (client EOF, no
        // error), which would make this assertion test a kernel timing race.
        setTimeout(() => socket.resetAndDestroy(), 60);
    });
    const port = await listen(server);

    const result = await new Promise<{ codes: unknown[]; hadError: boolean }>((resolve) => {
        const client = net.connect(port, '127.0.0.1');
        const codes: unknown[] = [];
        client.on('error', (err: NodeJS.ErrnoException) => codes.push(err.code));
        client.on('close', (hadError: boolean) => resolve({ codes, hadError }));
        client.on('connect', () => {
            const chunk = Buffer.alloc(64 * 1024, 0x61);
            const pump = (): void => {
                if (client.destroyed) return;
                client.write(chunk);
                setTimeout(pump, 10);
            };
            pump();
        });
    });

    strictEqual(result.codes.length, 1);
    strictEqual(result.codes[0], 'ECONNRESET');
    strictEqual(result.hadError, true);
    await closeServer(server);
});

Deno.test({
    name: "net: destroy(err) then attaching 'error' synchronously still catches it",
    timeout: 10000,
}, async () => {
    // Node defers the emit to nextTick precisely so this works; emitting inline
    // made the listener miss it.
    const server = net.createServer((socket) => socket.on('error', () => { /* ignore */ }));
    const port = await listen(server);

    const caughtOnNextTick = await new Promise<boolean>((resolve) => {
        const client = net.connect(port, '127.0.0.1');
        client.on('connect', () => {
            client.destroy(Object.assign(new Error('boom'), { code: 'EBOOM' }));
            client.once('error', () => resolve(true));
            process.nextTick(() => resolve(false));
        });
    });

    strictEqual(caughtOnNextTick, true, 'the error must be emitted before the following nextTick callback');
    await closeServer(server);
});

Deno.test({
    name: 'net: write() returns false at the high-water mark and drain follows',
    timeout: 15000,
}, async () => {
    const server = net.createServer((socket) => {
        socket.pause();
        setTimeout(() => socket.resume(), 200);
    });
    const port = await listen(server);

    const result = await new Promise<{ sawFalse: boolean; drained: boolean }>((resolve) => {
        const client = net.connect(port, '127.0.0.1');
        client.on('connect', () => {
            const chunk = Buffer.alloc(65536, 0x41);
            let sawFalse = false;
            for (let i = 0; i < 64 && !sawFalse; i++) {
                if (!client.write(chunk)) sawFalse = true;
            }
            let drained = false;
            client.once('drain', () => { drained = true; });
            setTimeout(() => {
                client.destroy();
                resolve({ sawFalse, drained });
            }, 1200);
        });
    });

    ok(result.sawFalse, 'write() must return false at the high-water mark');
    ok(result.drained, "'drain' must follow a false write()");
    await closeServer(server);
});

Deno.test({
    name: 'net: listen() rejects out-of-range ports instead of silently misbinding',
    timeout: 10000,
}, async () => {
    // cno performed NO port validation, so the value reached bind() and was
    // silently coerced: listen(-1) bound 65535, listen(1.5) bound 1, and
    // listen(65536)/listen(NaN) bound an arbitrary ephemeral port. A server
    // that asked for one port and quietly listens on another is a security bug.
    for (const bad of [-1, 65536, 1.5, NaN, Infinity]) {
        const server = net.createServer();
        let code: string | undefined;
        try {
            server.listen(bad, '127.0.0.1');
        } catch (err) {
            code = (err as NodeJS.ErrnoException).code;
        }
        strictEqual(code, 'ERR_SOCKET_BAD_PORT', `listen(${String(bad)}) must throw`);
        try { server.close(); } catch { /* never listened */ }
    }
});

Deno.test({
    name: 'net: listen() accepts a numeric string port (process.env.PORT form)',
    timeout: 10000,
}, async () => {
    // Every string used to be treated as a pipe path, so listen('8080') bound a
    // pipe literally named "8080" and failed EACCES — breaking the extremely
    // common `server.listen(process.env.PORT)`, since env vars are strings.
    const probe = net.createServer();
    const free = await listen(probe);
    await closeServer(probe);

    const server = net.createServer();
    const bound = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(String(free), '127.0.0.1', () => {
            resolve((server.address() as net.AddressInfo).port);
        });
    });
    strictEqual(bound, free);
    await closeServer(server);
});

Deno.test({
    name: 'net: listen(undefined) binds an ephemeral port rather than hanging',
    timeout: 10000,
}, async () => {
    // listen(undefined) / listen(null) used to do nothing at all: no
    // 'listening', no 'error', a silent hang. Node binds an ephemeral port.
    const server = net.createServer();
    try {
        const bound = await withTimeout(new Promise<number>((resolve, reject) => {
            server.once('error', reject);
            server.listen(undefined, '127.0.0.1', () => {
                resolve((server.address() as net.AddressInfo).port);
            });
        }), 3000, 'listen(undefined) never settled');
        ok(bound > 0, 'must bind a real ephemeral port');
    } finally {
        if (server.listening) await closeServer(server);
    }
});

Deno.test({
    name: 'net: an explicit numeric-looking path stays a pipe, not a TCP port',
    timeout: 10000,
}, async () => {
    // Guards the numeric-string coercion added for listen('8080'): it must not
    // reach an explicit `path`, or listen({path:'0'}) would silently bind an
    // ephemeral TCP port instead of a pipe named "0". Use a private cwd because
    // a successful POSIX bind creates a filesystem socket at this relative path.
    await withTempDir('net-numeric-path', async (root) => {
        const previousCwd = Deno.cwd();
        const server = net.createServer();
        try {
            Deno.chdir(root);
            const outcome = await withTimeout(new Promise<{ kind: 'error'; code?: string } | { kind: 'listening' }>((resolve) => {
                server.once('error', error => resolve({ kind: 'error', code: error.code }));
                server.once('listening', () => resolve({ kind: 'listening' }));
                server.listen({ path: '0' });
            }), 2500, "listen({ path: '0' }) did not emit error or listening");
            if (Deno.build.os === 'windows') {
                strictEqual(outcome.kind, 'error', 'an unqualified Windows pipe path must not become TCP port 0');
                if (outcome.kind === 'error') strictEqual(outcome.code, 'EACCES');
            } else {
                strictEqual(outcome.kind, 'listening', 'a POSIX pipe path should bind successfully');
                strictEqual(server.address(), '0', 'an explicit pipe path must remain a string address');
            }
        } finally {
            try {
                if (server.listening) await closeServer(server);
            } finally {
                Deno.chdir(previousCwd);
            }
        }
    });
});
