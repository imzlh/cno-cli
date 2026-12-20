// Parity assertions measured two-column against deno 2.9.3
// (stable, release, x86_64-pc-windows-msvc; v8 14.9.207.2-rusty; typescript 6.0.3),
// both runtimes invoked with `run -A`. Every expectation below was observed
// IDENTICAL in deno 2.9.3 and cno, so each one is a regression guard rather than a
// restatement of cno's own behaviour.
//
// Tests marked `ignore: true` carry the deno-correct expectation for a defect that
// is still open; the comment above each names the defect. They are inert today and
// must be un-ignored by whoever lands the corresponding fix.
import { ok, rejects, strictEqual, throws } from 'node:assert';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

async function nextFsEvent(
    watcher: Deno.FsWatcher,
    predicate: (event: Deno.FsEvent) => boolean,
    description: string,
    timeout = 3000,
): Promise<Deno.FsEvent> {
    const iterator = watcher[Symbol.asyncIterator]();
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        const result = await withTimeout(iterator.next(), remaining, description);
        ok(!result.done, `watcher closed before ${description}`);
        if (predicate(result.value)) return result.value;
    }
    throw new Error(`timed out waiting for ${description}`);
}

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
        labels.push(new TextDecoder().decode(request.subarray(cursor, cursor + length)));
        cursor += length;
    }
    return { name: '', type: -1, end: request.length };
}

function dnsNoAnswer(request: Uint8Array): Uint8Array {
    const question = dnsQuestion(request);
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
                queries.push(dnsQuestion(request));
                await socket.send(dnsNoAnswer(request), remote);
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

// ---------------------------------------------------------------------------
// Open defects. Each block holds the deno 2.9.3 expectation. Keep genuinely
// unresolved cases ignored, but run a case as soon as its implementation lands.
// ---------------------------------------------------------------------------

// REGRESSION GUARD (was a defect, fixed 2026-08-10): a failed async spawn used to leave
// the uv_process_t linked into the loop handle queue while the fail path in
// circu.js/src/mod_process.c freed the containing struct, so the process segfaulted at
// teardown with exit 139 even though the error had been caught correctly. uv_spawn
// registers the handle via uv__process_init -> uv__handle_init before it can fail, so the
// fail path now hands it to uv_close() instead of tjs__free(). Measured before the fix:
// 13/15 runs exited 139; deno always 0. Verified fixed in the 2026-08-10 12:58 binary.
Deno.test({ name: 'deno oracle: a caught spawn failure still exits cleanly', timeout: 30000 }, async () => {
    const child = await new Deno.Command(Deno.execPath(), {
        args: ['eval', 'try { await new Deno.Command("definitely-not-a-real-binary-cno-oracle").output(); } catch { /* handled */ }'],
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    // The child must exit successfully; this also guards against the historical teardown segfault.
    strictEqual(child.code, 0);
    strictEqual(child.success, true);
});

// Windows-only: clearEnv must prevent inherited variables from reaching children.
Deno.test({
    name: 'deno oracle: clearEnv clears the async child env as thoroughly as the sync one',
    ignore: Deno.build.os !== 'windows',
    timeout: 20000,
}, async () => {
    const names = (bytes: Uint8Array) =>
        new TextDecoder().decode(bytes)
            .split(/\r?\n/)
            .map((line) => line.split('=')[0])
            .filter((name) => name.length > 0)
            .map((name) => name.toUpperCase())
            .sort();

    const parentKey = `CNO_CLEAR_ENV_PARENT_${Deno.pid}_${Date.now()}`;
    const childKey = `CNO_CLEAR_ENV_CHILD_${Deno.pid}_${Date.now()}`;
    Deno.env.set(parentKey, 'must-not-inherit');
    try {
        const asyncOutput = await new Deno.Command('cmd', { args: ['/c', 'set'], clearEnv: true }).output();
        strictEqual(asyncOutput.success, true, new TextDecoder().decode(asyncOutput.stderr));
        const syncOutput = new Deno.Command('cmd', { args: ['/c', 'set'], clearEnv: true }).outputSync();
        strictEqual(syncOutput.success, true,
            `code=${syncOutput.code} signal=${syncOutput.signal ?? 'none'}: ${new TextDecoder().decode(syncOutput.stderr)}`);
        const asyncNames = names(asyncOutput.stdout);
        const syncNames = names(syncOutput.stdout);

        strictEqual(JSON.stringify(asyncNames), JSON.stringify(syncNames));
        strictEqual(asyncNames.includes(parentKey), false, 'async clearEnv must omit a parent-only variable');
        strictEqual(syncNames.includes(parentKey), false, 'sync clearEnv must omit a parent-only variable');

        const explicitEnv = { [childKey]: 'explicit' };
        const explicitAsync = await new Deno.Command('cmd', {
            args: ['/c', 'set'], clearEnv: true, env: explicitEnv,
        }).output();
        strictEqual(explicitAsync.success, true, new TextDecoder().decode(explicitAsync.stderr));
        const explicitSync = new Deno.Command('cmd', {
            args: ['/c', 'set'], clearEnv: true, env: explicitEnv,
        }).outputSync();
        strictEqual(explicitSync.success, true,
            `code=${explicitSync.code} signal=${explicitSync.signal ?? 'none'}: ${new TextDecoder().decode(explicitSync.stderr)}`);
        const explicitAsyncNames = names(explicitAsync.stdout);
        const explicitSyncNames = names(explicitSync.stdout);
        strictEqual(JSON.stringify(explicitAsyncNames), JSON.stringify(explicitSyncNames));
        strictEqual(explicitAsyncNames.includes(childKey), true, 'async clearEnv must keep explicit values');
        strictEqual(explicitSyncNames.includes(childKey), true, 'sync clearEnv must keep explicit values');
        const explicitAssignment = `${childKey}=explicit`.toUpperCase();
        strictEqual(new TextDecoder().decode(explicitAsync.stdout).toUpperCase().split(/\r?\n/).includes(explicitAssignment), true,
            'async clearEnv must preserve the explicit value');
        strictEqual(new TextDecoder().decode(explicitSync.stdout).toUpperCase().split(/\r?\n/).includes(explicitAssignment), true,
            'sync clearEnv must preserve the explicit value');
        strictEqual(explicitAsyncNames.includes(parentKey), false, 'async clearEnv must omit parent-only variables');
        strictEqual(explicitSyncNames.includes(parentKey), false, 'sync clearEnv must omit parent-only variables');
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

Deno.test({ name: 'deno oracle: output() reports spawn failure synchronously', timeout: 20000 }, () => {
    throws(() => {
        // Deliberately not awaited: the throw must happen during the call.
        void new Deno.Command('definitely-not-a-real-binary-cno-oracle').output();
    }, Deno.errors.NotFound);
});

Deno.test({ name: 'deno oracle: watchFs reports create and remove kinds', timeout: 30000 }, async () => {
    await withTempDir('deno-oracle-watch', async (dir) => {
        const expectPathEvent = async (name: string, kind: Deno.FsEvent['kind'], act: () => Promise<void>) => {
            const path = join(dir, name);
            const watcher = Deno.watchFs(dir);
            const readinessPaths = new Set<string>();
            try {
                let isReady = false;
                const ready = nextFsEvent(
                    watcher,
                    event => event.paths.some(eventPath => readinessPaths.has(eventPath)),
                    `watcher readiness for ${name}`,
                ).then(() => { isReady = true; });
                let attempt = 0;
                while (!isReady) {
                    const readyPath = join(dir, `.watch-ready-${name}-${attempt++}`);
                    readinessPaths.add(readyPath);
                    await Deno.writeTextFile(readyPath, 'ready');
                    await Promise.race([ready, new Promise(resolve => setTimeout(resolve, 25))]);
                }
                await ready;
                for (const readyPath of readinessPaths) await Deno.remove(readyPath);
                await act();
                const event = await nextFsEvent(
                    watcher,
                    event => event.kind === kind && event.paths.includes(path),
                    `${kind} event for ${path}`,
                );
                strictEqual(event.kind, kind);
                ok(event.paths.includes(path), `${kind} event should include ${path}`);
            } finally {
                watcher.close();
                for (const readyPath of readinessPaths) {
                    try { await Deno.remove(readyPath); } catch { /* already removed */ }
                }
            }
        };

        await expectPathEvent('made.txt', 'create', async () => {
            await Deno.writeTextFile(join(dir, 'made.txt'), 'a');
        });
        await expectPathEvent('made.txt', 'remove', async () => {
            await Deno.remove(join(dir, 'made.txt'));
        });
    });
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

// DEFECT: Deno.inspect ignores `sorted`, does not label `getters`, leaves a top-level
// string unquoted, quotes with ' instead of ", and defaults to depth 2 rather than 4.
Deno.test({ name: 'deno oracle: Deno.inspect honours its documented options', ignore: true }, () => {
    // A bare string is rendered as its quoted literal.
    strictEqual(Deno.inspect('hi'), '"hi"');
    strictEqual(Deno.inspect({ b: 'x' }), '{ b: "x" }');
    // sorted reorders keys.
    strictEqual(Deno.inspect({ b: 1, a: 2 }, { sorted: true }), '{ a: 2, b: 1 }');
    // getters are labelled rather than silently evaluated.
    strictEqual(
        Deno.inspect(Object.defineProperty({}, 'g', { get: () => 5, enumerable: true }), { getters: true }),
        '{ g: [Getter: 5] }',
    );
    // The default depth reaches four levels.
    ok(!Deno.inspect({ a: { b: { c: { d: 1 } } } }).includes('[Object]'));
});

// A/AAAA queries without an explicit name server use the system resolver so hosts-file
// names are resolved consistently with other application networking APIs.
Deno.test({ name: 'deno oracle: resolveDns resolves hosts-file names like localhost', timeout: 20000 }, async () => {
    const records = await Deno.resolveDns('localhost', 'A');
    ok(Array.isArray(records), 'resolveDns must return an array');
    ok(records.length > 0, 'localhost must resolve to at least one address');
});
