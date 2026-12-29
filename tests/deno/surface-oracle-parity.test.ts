import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { decodeUtf8 } from '../_helpers/bytes.ts';

type DnsQuestion = { name: string; type: number; end: number };

function dnsQuestion(request: Uint8Array): DnsQuestion {
    let cursor = 12;
    const labels: string[] = [];
    while (cursor < request.length) {
        const length = request[cursor++];
        if (length === 0) {
            if (cursor + 4 > request.length) return { name: '', type: -1, end: request.length };
            const type = (request[cursor] << 8) | request[cursor + 1];
            return { name: labels.join('.'), type, end: cursor + 4 };
        }
        if (cursor + length > request.length) return { name: '', type: -1, end: request.length };
        labels.push(decodeUtf8(request.subarray(cursor, cursor + length)));
        cursor += length;
    }
    return { name: '', type: -1, end: request.length };
}

function dnsNoAnswer(request: Uint8Array, question: DnsQuestion): Uint8Array {
    if (question.type < 0) return request;
    const response = request.slice(0, question.end);
    const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
    // NXDOMAIN for the missing name; NOERROR with an empty answer for the
    // existing name without the requested record type.
    view.setUint16(2, question.name === 'empty.cno-oracle.test' ? 0x8180 : 0x8183);
    view.setUint16(6, 0);
    view.setUint16(8, 0);
    view.setUint16(10, 0);
    return response;
}

async function withDnsFixture(run: (port: number, queries: DnsQuestion[]) => Promise<void>): Promise<void> {
    const socket = Deno.listenDatagram({ transport: 'udp', hostname: '127.0.0.1', port: 0 });
    const queries: DnsQuestion[] = [];
    let running = true;
    const pump = (async () => {
        while (running) {
            try {
                const [request, remote] = await socket.receive();
                const question = dnsQuestion(request);
                queries.push(question);
                await socket.send(dnsNoAnswer(request, question), remote);
            } catch (error) {
                if (running) throw error;
                return;
            }
        }
    })();
    try {
        const address = socket.addr;
        if (!('port' in address)) throw new Error('UDP fixture did not bind an Internet address');
        await Promise.race([run(address.port, queries), pump]);
    } finally {
        running = false;
        socket.close();
        await pump;
    }
}

Deno.test({ name: 'deno oracle: a caught spawn failure still exits cleanly', timeout: 30000 }, async () => {
    const child = await new Deno.Command(Deno.execPath(), {
        args: ['eval', 'try { await new Deno.Command("definitely-not-a-real-binary-cno-oracle").output(); } catch { /* handled */ }'],
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    strictEqual(child.code, 0);
    strictEqual(child.success, true);
});

Deno.test({
    name: 'deno oracle: clearEnv clears the async child env as thoroughly as the sync one',
    ignore: Deno.build.os !== 'windows',
    timeout: 20000,
}, async () => {
    const names = (bytes: Uint8Array) =>
        decodeUtf8(bytes)
            .split(/\r?\n/)
            .map((line) => line.split('=')[0])
            .filter((name) => name.length > 0)
            .map((name) => name.toUpperCase())
            .sort();

    const parentKey = `CNO_CLEAR_ENV_PARENT_${Deno.pid}_${Date.now()}`;
    const childKey = `CNO_CLEAR_ENV_CHILD_${Deno.pid}_${Date.now()}`;
    Deno.env.set(parentKey, 'must-not-inherit');
    try {
        for (const env of [undefined, { [childKey]: 'explicit' }]) {
            const options = { args: ['/c', 'set'], clearEnv: true, env };
            const asyncOutput = await new Deno.Command('cmd', options).output();
            const syncOutput = new Deno.Command('cmd', options).outputSync();
            for (const output of [asyncOutput, syncOutput]) {
                strictEqual(output.success, true, decodeUtf8(output.stderr));
                if (env) {
                    const assignments = decodeUtf8(output.stdout).toUpperCase().split(/\r?\n/);
                    ok(assignments.includes(childKey + '=EXPLICIT'));
                }
            }
            const asyncNames = names(asyncOutput.stdout);
            deepStrictEqual(asyncNames, names(syncOutput.stdout));
            strictEqual(asyncNames.includes(parentKey), false);
        }
    } finally {
        Deno.env.delete(parentKey);
    }
});

// Both NXDOMAIN and an existing name without the requested record type map to
// Deno.errors.NotFound. Other resolver failures retain their original errors.
Deno.test({ name: 'deno oracle: resolveDns raises NotFound when there are no records', timeout: 20000 }, async () => {
    await withDnsFixture(async (port, queries) => {
        const nameServer = { ipAddr: '127.0.0.1', port };
        await rejects(
            () => Deno.resolveDns('missing.cno-oracle.test', 'A', { nameServer }),
            Deno.errors.NotFound,
        );
        await rejects(
            () => Deno.resolveDns('empty.cno-oracle.test', 'CNAME', { nameServer }),
            Deno.errors.NotFound,
        );
        ok(
            queries.some(({ name, type }) => name === 'missing.cno-oracle.test' && type === 1),
            `fixture did not receive the missing-name A query: ${JSON.stringify(queries)}`,
        );
        ok(
            queries.some(({ name, type }) => name === 'empty.cno-oracle.test' && type === 5),
            `fixture did not receive the empty-answer CNAME query: ${JSON.stringify(queries)}`,
        );
    });
});

Deno.test('deno oracle: Deno.build target metadata is frozen and read-only', () => {
    const expectedVendor = Deno.build.os === 'windows'
        ? 'pc'
        : Deno.build.os === 'darwin' ? 'apple' : 'unknown';
    strictEqual(Deno.build.vendor, expectedVendor);
    strictEqual(
        Deno.build.target,
        [Deno.build.arch, Deno.build.vendor, Deno.build.os, Deno.build.env]
            .filter((value) => value !== undefined)
            .join('-'),
    );
    strictEqual(Object.isFrozen(Deno.build), true);
});

Deno.test('deno oracle: listen rejects out-of-range ports instead of wrapping them', () => {
    for (const port of [70000, 65536, -1, 4294967296]) {
        throws(() => Deno.listen({ hostname: '127.0.0.1', port }).close(), RangeError, `port ${port} must be rejected`);
    }
    for (const port of [1.5, NaN]) {
        throws(() => Deno.listen({ hostname: '127.0.0.1', port }).close(), TypeError, `port ${port} must be rejected`);
    }
    throws(() => Deno.listenTls({ hostname: '127.0.0.1', port: 70000, cert: '', key: '' }).close(), RangeError);
});

Deno.test({ name: 'deno oracle: Deno.inspect honours its documented options', ignore: true }, () => {
    strictEqual(Deno.inspect('hi'), '"hi"');
    strictEqual(Deno.inspect({ b: 'x' }), '{ b: "x" }');
    strictEqual(Deno.inspect({ b: 1, a: 2 }, { sorted: true }), '{ a: 2, b: 1 }');
    strictEqual(
        Deno.inspect(Object.defineProperty({}, 'g', { get: () => 5, enumerable: true }), { getters: true }),
        '{ g: [Getter: 5] }',
    );
    ok(!Deno.inspect({ a: { b: { c: { d: 1 } } } }).includes('[Object]'));
});

// A/AAAA queries without an explicit name server use the system resolver so hosts-file
// names are resolved consistently with other application networking APIs.
Deno.test({ name: 'deno oracle: resolveDns resolves hosts-file names like localhost', timeout: 20000 }, async () => {
    const records = await Deno.resolveDns('localhost', 'A');
    ok(Array.isArray(records), 'resolveDns must return an array');
    ok(records.length > 0, 'localhost must resolve to at least one address');
});
