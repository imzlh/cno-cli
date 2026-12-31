import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { connect, type Socket } from 'node:net';
import { setImmediate } from 'node:timers';
import { DebuggerDomain } from '../../src/inspector/domains/debugger';
import { registerProtocolHandlers } from '../../src/inspector/domains/protocol';
import { RuntimeDomain } from '../../src/inspector/domains/runtime';
import type { CDPMessage } from '../../src/inspector/shared/cdp';
import { CdpChannel, handleDevToolsConnection } from '../../src/inspector/worker/connection';
import { CDPDispatcher } from '../../src/inspector/worker/dispatcher';
import { startServer } from '../../src/inspector/worker/server';
import { createConnectionDeps } from '../_helpers/cdp-connection';
import { SocketReader } from '../_helpers/network';
import { withTimeout } from '../_helpers/timeout';

const algorithm = import.meta.use('algorithm');
const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);

function encodeFrame(command: object | string): Buffer {
    const body = Buffer.from(typeof command === 'string' ? command : JSON.stringify(command));
    const size = body.length;
    const header = size < 126 ? 2 : size < 65536 ? 4 : 10;
    const frame = Buffer.alloc(header + 4 + size);
    frame[0] = 0x81;
    frame[1] = 0x80 | (header === 2 ? size : header === 4 ? 126 : 127);
    if (header === 4) frame.writeUInt16BE(size, 2);
    if (header === 10) frame.writeUInt32BE(size, 6);
    frame.set(mask, header);
    algorithm.wsMaskInto(body, mask, frame, header + 4);
    return frame;
}

class WireClient {
    private readonly reader: SocketReader;

    constructor(readonly socket: Socket) {
        this.reader = new SocketReader(socket);
    }

    async upgrade(url: URL): Promise<void> {
        this.socket.write([
            'GET ' + url.pathname + url.search + ' HTTP/1.1',
            'Host: ' + url.host,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13', '', '',
        ].join('\r\n'));
        const head = await this.reader.readUntil(Buffer.from('\r\n\r\n'));
        ok(head.toString().startsWith('HTTP/1.1 101'), head.toString());
    }

    async frame(opcode: number): Promise<Buffer> {
        const header = await this.reader.read(2);
        strictEqual(header[0], 0x80 | opcode);
        let size = header[1]!;
        ok(size < 128, 'server frames must not be masked');
        if (size === 126) size = (await this.reader.read(2)).readUInt16BE();
        else if (size === 127) size = Number((await this.reader.read(8)).readBigUInt64BE());
        return this.reader.read(size);
    }

    async receive(): Promise<CDPMessage> {
        return JSON.parse((await this.frame(1)).toString());
    }

    async enableRuntime(): Promise<void> {
        this.socket.write(encodeFrame({ id: 2, method: 'Runtime.enable' }));
        strictEqual((await this.receive()).method, 'Runtime.executionContextCreated');
        deepStrictEqual(await this.receive(), { id: 2, result: {} });
    }
}

type SessionTest = (client: WireClient, open: () => Promise<WireClient>, detached: Promise<void>) => Promise<void>;

function wireTest(name: string, run: SessionTest): void {
    Deno.test({ name: 'cdp wire: ' + name, timeout: 25_000 }, async () => {
        const dispatcher = new CDPDispatcher();
        const channel = new CdpChannel();
        const deps = createConnectionDeps(channel, dispatcher);
        const detached = Promise.withResolvers<void>();
        deps.rpc.notify = (method, params) => {
            if (method === 'setConnected' && 'connected' in params && !params.connected && params.connectionId === 1) {
                detached.resolve();
            }
        };
        deps.debuggerDomain = new DebuggerDomain(dispatcher, channel.emit, deps.rpc);
        deps.runtimeDomain = new RuntimeDomain(dispatcher, channel.emit, deps.rpc);
        registerProtocolHandlers(dispatcher, deps.rpc);
        const server = await startServer({
            port: 0, host: '127.0.0.1', entryUrl: 'file:///test/entry.ts',
            onConnect: socket => handleDevToolsConnection(socket, deps),
        });
        const sockets: Socket[] = [];
        const open = async () => {
            const url = new URL(server.wsUrl);
            const socket = connect({ host: url.hostname, port: Number(url.port) });
            sockets.push(socket);
            const client = new WireClient(socket);
            await client.upgrade(url);
            return client;
        };
        try {
            await withTimeout(open().then(client => run(client, open, detached.promise)), 20_000, name);
        } finally {
            for (const socket of sockets) socket.destroy();
            server.close();
        }
    });
}

wireTest('malformed JSON gets a parse error, not a dropped socket', async client => {
    client.socket.write(encodeFrame('{not json'));
    const reply = await client.receive();
    strictEqual(reply.error?.code, -32700);
    strictEqual(reply.id, null);
    await client.enableRuntime();
});

wireTest('unknown methods and bad params answer per-id', async client => {
    client.socket.write(encodeFrame({ id: 1, method: 'Nope.missing' }));
    client.socket.write(encodeFrame({ id: 2, method: 'Schema.getDomains', params: 'not-an-object' }));
    client.socket.write(encodeFrame({ id: 3 }));
    const codes = new Map<CDPMessage['id'], number | undefined>();
    for (let index = 0; index < 3; index++) {
        const reply = await client.receive();
        codes.set(reply.id, reply.error?.code);
    }
    deepStrictEqual(codes, new Map([[1, -32601], [2, -32602], [3, -32600]]));
});

wireTest('missing and invalid ids are reported, not dropped', async client => {
    for (const id of [undefined, '7', null]) {
        client.socket.write(encodeFrame({ id, method: 'Schema.getDomains' }));
        const reply = await client.receive();
        strictEqual(reply.error?.code, -32600);
        ok(reply.error?.message.toLowerCase().includes('id'));
    }
});

wireTest('coalesced frames dispatch even with duplicate ids', async client => {
    const ids = [11, 12, 11];
    client.socket.write(Buffer.concat(ids.map(id => encodeFrame({ id, method: 'Schema.getDomains' }))));
    const received = [];
    while (received.length < ids.length) {
        const reply = await client.receive();
        ok(reply.result);
        received.push(reply.id);
    }
    deepStrictEqual(received.sort(), [11, 11, 12]);
});

wireTest('a frame split mid-payload is reassembled', async client => {
    const frame = encodeFrame({ id: 9, method: 'Schema.getDomains' });
    client.socket.write(frame.subarray(0, 8), () => {
        setImmediate(() => client.socket.write(frame.subarray(8)));
    });
    const reply = await client.receive();
    strictEqual(reply.id, 9);
    ok(reply.result);
});

wireTest('a 2 MiB frame does not kill the session', async client => {
    client.socket.write(encodeFrame({ id: 21, method: 'Schema.getDomains', params: { pad: 'x'.repeat(2 * 1024 * 1024) } }));
    const reply = await client.receive();
    strictEqual(reply.id, 21);
    ok(reply.result);
    await client.enableRuntime();
});

wireTest('a second client can attach after an abrupt disconnect', async (first, open, detached) => {
    first.socket.write(encodeFrame({ id: 1, method: 'Schema.getDomains' }));
    const reply = await first.receive();
    strictEqual(reply.id, 1);
    const result = reply.result as { domains: { name: string }[] };
    const names = result.domains.map(domain => domain.name);
    ok(names.includes('Runtime'));
    ok(names.includes('Debugger'));
    ok(!names.includes('Page'));
    await first.enableRuntime();
    first.socket.destroy();
    await detached;
    const second = await open();
    await second.enableRuntime();
});

wireTest('a superseding client closes the old socket and gets its own context', async (first, open, detached) => {
    await first.enableRuntime();
    const second = await open();
    await detached;
    await first.frame(8);
    await second.enableRuntime();
});
