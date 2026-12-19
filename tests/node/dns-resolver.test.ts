import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import * as dns from 'node:dns';
import * as dnsp from 'node:dns/promises';
import { concatBytes as joinBytes } from '../_helpers/bytes';

function u16(value: number): Uint8Array {
    const result = new Uint8Array(2);
    new DataView(result.buffer).setUint16(0, value);
    return result;
}

function u32(value: number): Uint8Array {
    const result = new Uint8Array(4);
    new DataView(result.buffer).setUint32(0, value);
    return result;
}

function dnsName(value: string): Uint8Array {
    const labels = value ? value.split('.') : [];
    const parts = labels.map(label => joinBytes([new Uint8Array([label.length]), new TextEncoder().encode(label)]));
    return joinBytes([...parts, new Uint8Array([0])]);
}

function answer(type: number, data: Uint8Array, ttl = 321): Uint8Array {
    return joinBytes([
        new Uint8Array([0xc0, 0x0c]), u16(type), u16(1), u32(ttl), u16(data.length), data,
    ]);
}

function ipv4(): Uint8Array {
    return new Uint8Array([203, 0, 113, 7]);
}

function ipv6(): Uint8Array {
    return new Uint8Array([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7]);
}

function txt(): Uint8Array {
    return joinBytes([new Uint8Array([5]), new TextEncoder().encode('hello'), new Uint8Array([5]), new TextEncoder().encode('world')]);
}

function naptr(): Uint8Array {
    return joinBytes([u16(1), u16(2), new Uint8Array([1]), new TextEncoder().encode('U'), new Uint8Array([3]), new TextEncoder().encode('SIP'), new Uint8Array([0]), dnsName('replacement.fixture')]);
}

function soa(): Uint8Array {
    return joinBytes([dnsName('ns.fixture'), dnsName('hostmaster.fixture'), u32(1), u32(2), u32(3), u32(4), u32(5)]);
}

function srv(): Uint8Array {
    return joinBytes([u16(1), u16(2), u16(443), dnsName('service.fixture')]);
}

function caa(): Uint8Array {
    return joinBytes([new Uint8Array([128, 5]), new TextEncoder().encode('issue'), new TextEncoder().encode('ca.fixture')]);
}

function readQuestion(packet: Uint8Array): { name: string; questionEnd: number; type: number } {
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    let offset = 12;
    const labels: string[] = [];
    while (offset < packet.length && packet[offset] !== 0) {
        const length = packet[offset++];
        labels.push(new TextDecoder().decode(packet.slice(offset, offset + length)));
        offset += length;
    }
    offset++;
    const type = view.getUint16(offset);
    return { name: labels.join('.'), questionEnd: offset + 4, type };
}

function makeResponse(request: Uint8Array): Uint8Array {
    const question = readQuestion(request);
    const records: Uint8Array[] = [];
    if (question.name === 'slow.test') return new Uint8Array();
    let flags = 0x8180;
    if (question.name === 'missing.test') flags = 0x8183;
    else if (question.name === 'empty.test') flags = 0x8180;
    else if (question.name === 'malformed.test') records.push(answer(16, new Uint8Array([5, 65])));
    else if (question.type === 1) records.push(answer(1, ipv4(), question.name === 'high-ttl.test' ? 0xffffffff : 321));
    else if (question.type === 28) records.push(answer(28, ipv6()));
    else if (question.type === 5) records.push(answer(5, dnsName('alias.fixture')));
    else if (question.type === 2) records.push(answer(2, dnsName('ns.fixture')));
    else if (question.type === 12) records.push(answer(12, dnsName('ptr.fixture')));
    else if (question.type === 15) records.push(answer(15, joinBytes([u16(10), dnsName('mail.fixture')])));
    else if (question.type === 16) records.push(answer(16, txt()));
    else if (question.type === 6) records.push(answer(6, soa()));
    else if (question.type === 33) records.push(answer(33, srv()));
    else if (question.type === 35) records.push(answer(35, naptr()));
    else if (question.type === 257) records.push(answer(257, caa()));
    else if (question.type === 255) records.push(answer(1, ipv4()), answer(16, txt()), answer(257, caa()));

    const header = new Uint8Array(12);
    header.set(request.slice(0, 2), 0);
    const view = new DataView(header.buffer);
    view.setUint16(2, flags);
    view.setUint16(4, 1);
    view.setUint16(6, records.length);
    return joinBytes([header, request.slice(12, question.questionEnd), ...records]);
}

function unsupportedSocketBind(error: unknown): boolean {
    const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
    return code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'ENOTSUP';
}

function probeDnsFixture(): boolean {
    let socket: Deno.DatagramConn;
    try {
        socket = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
    } catch (error) {
        if (unsupportedSocketBind(error)) return false;
        throw error;
    }
    socket.close();
    return true;
}

const DNS_FIXTURE_AVAILABLE = probeDnsFixture();

interface FixtureServer {
    port: number;
    pump: Promise<void>;
    close: () => void;
    requestCount: () => number;
}

async function startServer(respond = true): Promise<FixtureServer> {
    const socket = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
    let running = true;
    let requests = 0;
    const pump = (async () => {
        while (running) {
            try {
                const [request, remote] = await socket.receive();
                requests++;
                const response = makeResponse(request);
                if (respond && response.length > 0) await socket.send(response, remote);
            } catch (error) {
                if (running) throw error;
                return;
            }
        }
    })();
    return {
        port: socket.addr.port,
        pump,
        requestCount: () => requests,
        close: () => { running = false; socket.close(); },
    };
}

async function withServer(run: (server: FixtureServer) => Promise<void>): Promise<void> {
    const server = await startServer();
    try {
        await Promise.race([run(server), server.pump]);
    } finally {
        server.close();
        await server.pump;
    }
}

Deno.test({ name: 'dns Resolver uses its configured IPv4 port and shapes common records', ignore: !DNS_FIXTURE_AVAILABLE, timeout: 10000 }, async () => {
    const previous = dns.getServers();
    try {
        await withServer(async server => {
            const resolver = new dnsp.Resolver({ timeout: 500 });
            resolver.setServers([`127.0.0.1:${server.port}`]);
            strictEqual(resolver.getServers()[0], `127.0.0.1:${server.port}`);
            deepStrictEqual(dns.getServers(), previous);

            deepStrictEqual(await resolver.resolve4('fixture.test', { ttl: true }), [{ address: '203.0.113.7', ttl: 321 }]);
            deepStrictEqual(await resolver.resolve4('high-ttl.test', { ttl: true }), [{ address: '203.0.113.7', ttl: 0xffffffff }]);
            deepStrictEqual(await resolver.resolve6('fixture.test'), ['2001:db8::7']);
            deepStrictEqual(await resolver.resolveCname('fixture.test'), ['alias.fixture']);
            deepStrictEqual(await resolver.resolveMx('fixture.test'), [{ priority: 10, exchange: 'mail.fixture' }]);
            deepStrictEqual(await resolver.resolveNs('fixture.test'), ['ns.fixture']);
            deepStrictEqual(await resolver.resolveTxt('fixture.test'), [['hello', 'world']]);
            deepStrictEqual(await resolver.resolveCaa('fixture.test'), [{ critical: 128, issue: 'ca.fixture' }]);
            deepStrictEqual(await resolver.resolveAny('fixture.test'), [
                { type: 'A', address: '203.0.113.7', ttl: 321 },
                { type: 'TXT', entries: ['hello', 'world'] },
                { type: 'CAA', critical: 128, issue: 'ca.fixture' },
            ]);
            deepStrictEqual(await resolver.reverse('192.0.2.1'), ['ptr.fixture']);

            await rejects(resolver.resolve4('missing.test'), { code: 'ENOTFOUND', syscall: 'queryA' });
            await rejects(resolver.resolve4('empty.test'), { code: 'ENODATA' });
            await rejects(resolver.resolveTxt('malformed.test'), { code: 'EBADRESP' });
        });
    } finally {
        dns.setServers(previous);
    }
});

Deno.test({ name: 'dns Resolver cancel and timeout settle promises', ignore: !DNS_FIXTURE_AVAILABLE, timeout: 10000 }, () => withServer(async server => {
    const resolver = new dnsp.Resolver({ timeout: 30 });
    resolver.setServers([`127.0.0.1:${server.port}`]);
    const cancelled = resolver.resolve4('slow.test');
    resolver.cancel();
    await rejects(cancelled, { code: 'ECANCELLED' });
    await rejects(resolver.resolve4('slow.test'), { code: 'ETIMEOUT' });
}));

Deno.test({ name: 'dns callback Resolver uses per-instance server', ignore: !DNS_FIXTURE_AVAILABLE }, () => withServer(async server => {
    const resolver = new dns.Resolver({ timeout: 500 });
    resolver.setServers([`127.0.0.1:${server.port}`]);
    const value = await new Promise<string[]>((resolve, reject) => {
        resolver.resolveCname('fixture.test', (error, names) => error ? reject(error) : resolve(names));
    });
    deepStrictEqual(value, ['alias.fixture']);
    await new Promise<void>((resolve, reject) => {
        resolver.resolve('fixture.test', undefined as unknown as 'A', (error, addresses) => {
            if (error) reject(error);
            else {
                deepStrictEqual(addresses, ['203.0.113.7']);
                resolve();
            }
        });
    });
}));

Deno.test('dns Resolver with no servers reports the native c-ares error', async () => {
    const resolver = new dnsp.Resolver();
    resolver.setServers([]);
    await rejects(resolver.resolve4('localhost'), error => {
        strictEqual((error as NodeJS.ErrnoException).code, 'UNKNOWN_ARES_ERROR');
        strictEqual((error as NodeJS.ErrnoException).errno, undefined);
        strictEqual((error as NodeJS.ErrnoException).syscall, 'queryA');
        return true;
    });
});

Deno.test('dns global empty server list remains empty like Node', async () => {
    const nativeDns = import.meta.use('dns');
    const previous = dns.getServers();
    const nativeServers = Object.getOwnPropertyDescriptor(nativeDns, '__default_dnssrv');
    const nativeQuery = Object.getOwnPropertyDescriptor(nativeDns, 'query');
    let queryCalled = false;

    try {
        Object.defineProperty(nativeDns, '__default_dnssrv', {
            configurable: true,
            value: ['192.0.2.53'],
        });
        Reflect.set(nativeDns, 'query', async () => {
            queryCalled = true;
            return [{ type: nativeDns.A, address: '203.0.113.7', ttl: 60 }];
        });
        dns.setServers([]);

        deepStrictEqual(dns.getServers(), []);
        await rejects(dnsp.resolve4('fixture.test'), {
            code: 'UNKNOWN_ARES_ERROR',
            syscall: 'queryA',
        });
        strictEqual(queryCalled, false, 'an empty global server list must not restore the system servers');
    } finally {
        dns.setServers(previous);
        if (nativeServers) Object.defineProperty(nativeDns, '__default_dnssrv', nativeServers);
        else Reflect.deleteProperty(nativeDns, '__default_dnssrv');
        if (nativeQuery) Object.defineProperty(nativeDns, 'query', nativeQuery);
        else Reflect.deleteProperty(nativeDns, 'query');
    }
});

Deno.test({ name: 'dns Resolver uses backup servers and configured tries', ignore: !DNS_FIXTURE_AVAILABLE, timeout: 10000 }, async () => {
    const silent = await startServer(false);
    let responding: FixtureServer | undefined;
    try {
        responding = await startServer();
        const run = async () => {
            const failover = new dnsp.Resolver({ timeout: 20, tries: 1, maxTimeout: 20 });
            failover.setServers([
                `127.0.0.1:${silent.port}`,
                `127.0.0.1:${responding!.port}`,
            ]);
            deepStrictEqual(await failover.resolve4('fixture.test'), ['203.0.113.7']);
            strictEqual(silent.requestCount(), 1);
            strictEqual(responding!.requestCount(), 1);

            const retries = new dnsp.Resolver({ timeout: 10, tries: 2, maxTimeout: 10 });
            retries.setServers([`127.0.0.1:${silent.port}`]);
            await rejects(retries.resolve4('slow.test'), { code: 'ETIMEOUT' });
            strictEqual(silent.requestCount(), 3);
        };
        await Promise.race([run(), silent.pump, responding.pump]);
    } finally {
        silent.close();
        responding?.close();
        await Promise.all([silent.pump, ...(responding ? [responding.pump] : [])]);
    }
});
