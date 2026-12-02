import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import * as dns from 'node:dns';
import * as dnsp from 'node:dns/promises';

// --- 1. lookup localhost returns loopback ------------------------------------

Deno.test('dns: lookup localhost returns loopback', async () => {
    const r = await new Promise<{ address: string; family: number }>((resolve, reject) => {
        dns.lookup('localhost', (err, address, family) => {
            if (err) reject(err); else resolve({ address, family });
        });
    });
    ok(r.address === '127.0.0.1' || r.address === '::1', `expected loopback, got ${r.address}`);
    ok(r.family === 4 || r.family === 6);
});

// --- 2. lookupSync returns address ------------------------------------------

Deno.test('dns: lookupSync localhost returns loopback', () => {
    const r = dns.lookupSync('localhost');
    ok(typeof r === 'string' || Array.isArray(r));
});

Deno.test('dns: lookupSync localhost with all=true returns address objects', () => {
    const entries = dns.lookupSync('localhost', { all: true });
    ok(Array.isArray(entries));
    ok(entries.length > 0);
    ok(typeof entries[0]!.address === 'string');
    ok(entries[0]!.family === 4 || entries[0]!.family === 6);
});

// --- 3. promises.lookup -----------------------------------------------------

Deno.test('dns.promises.lookup returns address+family', async () => {
    const r = await dnsp.lookup('localhost');
    ok(typeof r.address === 'string' && r.address.length > 0);
    ok(r.family === 4 || r.family === 6);
});

// --- 4. lookup localhost with all=true returns address objects --------------

Deno.test('dns: lookup localhost with all=true returns address objects', async () => {
    const entries = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        dns.lookup('localhost', { all: true }, (err, addresses) => {
            if (err) reject(err);
            else resolve(addresses);
        });
    });
    ok(Array.isArray(entries));
    ok(entries.length > 0);
    ok(typeof entries[0]!.address === 'string');
    ok(entries[0]!.family === 4 || entries[0]!.family === 6);
});

// --- 5. getServers / setServers round-trip ---------------------------------

Deno.test('dns: getServers and setServers round-trip loopback server list', () => {
    const previous = dns.getServers();
    try {
        ok(Array.isArray(previous));
        dns.setServers(['127.0.0.1']);
        strictEqual(dns.getServers().join(','), '127.0.0.1');
    } finally {
        dns.setServers(previous);
    }
});

// --- 6. Resolver setServers/getServers -------------------------------------

Deno.test('dns: Resolver getServers reflects setServers', () => {
    const resolver = new dns.Resolver();
    resolver.setServers(['127.0.0.1']);
    strictEqual(resolver.getServers().join(','), '127.0.0.1');
});

// --- 7. promises Resolver setServers/getServers -----------------------------

Deno.test('dns.promises: Resolver getServers reflects setServers', () => {
    const resolver = new dnsp.Resolver();
    resolver.setServers(['127.0.0.1']);
    strictEqual(resolver.getServers().join(','), '127.0.0.1');
});

Deno.test('dns.promises: independent server entry points share callback API state', () => {
    const marker = Symbol('server-entry');
    for (const name of ['getServers', 'setServers'] as const) {
        try {
            strictEqual(Reflect.set(dns[name], marker, true), true, name);
            strictEqual(Object.hasOwn(dnsp[name], marker), false, name);
        } finally {
            Reflect.deleteProperty(dns[name], marker);
        }
    }
    const previous = dns.getServers();
    try {
        dnsp.setServers(['127.0.0.1']);
        strictEqual(dnsp.getServers().join(','), '127.0.0.1');
        strictEqual(dns.getServers().join(','), '127.0.0.1');
    } finally {
        dns.setServers(previous);
    }
});

Deno.test('dns: lookup accepts numeric family and rejects invalid family', async () => {
    const ipv4 = await new Promise<{ address: string; family: number }>((resolve, reject) => {
        dns.lookup('127.0.0.1', 4, (err, address, family) => {
            if (err) reject(err);
            else resolve({ address, family });
        });
    });
    strictEqual(ipv4.address, '127.0.0.1');
    strictEqual(ipv4.family, 4);

    const ipv6 = await dnsp.lookup('::1', 6);
    strictEqual(Array.isArray(ipv6), false);
    strictEqual((ipv6 as { address: string; family: number }).address, '::1');
    strictEqual((ipv6 as { address: string; family: number }).family, 6);

    throws(() => dns.lookup('localhost', 5, () => {}), TypeError);
    throws(() => dns.lookup('localhost', true as unknown as dns.LookupOptions, () => {}), TypeError);
    throws(() => dns.lookupSync('localhost', { family: 5 }), TypeError);
    throws(() => dnsp.lookup('localhost', 5), TypeError);
});

Deno.test('dns: callback lookup accepts family names but promises lookup rejects them', async () => {
    throws(() => dnsp.lookup('127.0.0.1', { family: 'IPv4' }), TypeError);
    const result = await new Promise<{ address: string; family: number }>((resolve, reject) => {
        dns.lookup('::1', { family: 'IPv6' }, (error, address, family) => {
            if (error) reject(error); else resolve({ address, family });
        });
    });
    deepStrictEqual(result, { address: '::1', family: 6 });
});

Deno.test('dns: lookup returns literal IPs regardless of requested family', async () => {
    deepStrictEqual(await dnsp.lookup('127.0.0.1', { family: 6 }), { address: '127.0.0.1', family: 4 });
    deepStrictEqual(await dnsp.lookup('::1', { family: 4, all: true }), [{ address: '::1', family: 6 }]);

    let synchronous = true;
    const callbackResult = await new Promise<{ address: string; family: number }>((resolve, reject) => {
        dns.lookup('127.0.0.1', { family: 6 }, (error, address, family) => {
            strictEqual(synchronous, false);
            if (error) reject(error); else resolve({ address, family });
        });
        synchronous = false;
    });
    deepStrictEqual(callbackResult, { address: '127.0.0.1', family: 4 });
});

Deno.test('dns: rejects invalid rrtype instead of silently querying A', async () => {
    throws(() => dns.resolve('localhost', 'BAD' as 'A', () => {}), TypeError);
    await rejects(() => dnsp.resolve('localhost', 'BAD'), TypeError);
});

Deno.test('dns: resolve failure callback receives only the error', async () => {
    const args = await new Promise<unknown[]>((resolve) => {
        dns.resolve('definitely-missing.invalid', (...callbackArgs) => resolve(callbackArgs));
    });
    strictEqual(args.length, 1);
    strictEqual((args[0] as NodeJS.ErrnoException).code, 'ENOTFOUND');
});

Deno.test('dns: validates servers and supports ipv6first result order', () => {
    const previousServers = dns.getServers();
    const previousOrder = dns.getDefaultResultOrder();
    try {
        throws(() => dns.setServers('127.0.0.1' as unknown as string[]), TypeError);
        throws(() => dns.setServers([1 as unknown as string]), TypeError);
        throws(() => dns.setServers(['bad host']), TypeError);
        throws(() => dns.setServers(['127.0.0.1:abc']), TypeError);
        dns.setServers(['127.0.0.1:53', '[::1]:53']);
        strictEqual(dns.getServers().join(','), '127.0.0.1,::1');

        const resolver = new dns.Resolver();
        throws(() => resolver.setServers(['bad host']), TypeError);

        dns.setDefaultResultOrder('ipv6first');
        strictEqual(dns.getDefaultResultOrder(), 'ipv6first');
        dnsp.setDefaultResultOrder('verbatim');
        strictEqual(dnsp.getDefaultResultOrder(), 'verbatim');
        throws(() => dns.setDefaultResultOrder('bad' as 'verbatim'), TypeError);
    } finally {
        dns.setServers(previousServers);
        dns.setDefaultResultOrder(previousOrder);
    }
});

Deno.test('dns: validates IPv6 zone identifiers using Node characters', () => {
    const previousServers = dns.getServers();
    try {
        for (const zone of ['bad space', '/', 'eth_0']) {
            throws(() => dns.setServers([`fe80::1%${zone}`]), { code: 'ERR_INVALID_IP_ADDRESS' });
            throws(() => dns.lookupService(`fe80::1%${zone}`, 80, () => {}), { code: 'ERR_INVALID_ARG_VALUE' });
            throws(() => dnsp.lookupService(`fe80::1%${zone}`, 80), { code: 'ERR_INVALID_ARG_VALUE' });
        }

        // Node accepts letters, digits, hyphen, dot and colon in a zone ID.
        dns.setServers(['[fe80::1%eth0]:5353', '[fe80::1%en-0.1:2]:5354']);
    } finally {
        dns.setServers(previousServers);
    }
});

// --- 8. lookupService uses local service database ---------------------------

Deno.test('dns: lookupService resolves service name for local address', async () => {
    let synchronous = true;
    const result = await new Promise<{ host: string; service: string }>((resolve, reject) => {
        dns.lookupService('127.0.0.1', 80, (err, host, service) => {
            strictEqual(synchronous, false);
            if (err) reject(err);
            else resolve({ host, service });
        });
        synchronous = false;
    });
    ok(typeof result.host === 'string' && result.host.length > 0);
    strictEqual(result.service, 'http');
});

Deno.test('dns: lookupService promise API and validation match Node', async () => {
    const promiseResult = await dnsp.lookupService('127.0.0.1', 80);
    strictEqual(typeof promiseResult.hostname, 'string');
    strictEqual(promiseResult.service, 'http');
    const invalidAddressValue = {
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_VALUE',
        message: "The argument 'address' is invalid. Received 'not-an-ip'",
    };
    throws(() => dnsp.lookupService('not-an-ip', 80), invalidAddressValue);
    throws(() => dnsp.lookupService('127.0.0.1', 1.5), RangeError);
    throws(() => dns.lookupService('not-an-ip', 80, () => {}), invalidAddressValue);
    throws(() => dns.lookupService('127.0.0.1', 65536, () => {}), RangeError);

    for (const { address, received } of [
        { address: undefined, received: 'undefined' },
        { address: null, received: 'null' },
        { address: 1, received: 'type number (1)' },
        { address: {}, received: 'an instance of Object' },
    ]) {
        const invalidAddress = {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
            message: `The "address" argument must be of type string. Received ${received}`,
        };
        throws(() => Reflect.apply(dns.lookupService, dns, [address, 80, () => {}]), invalidAddress);
        throws(() => Reflect.apply(dnsp.lookupService, dnsp, [address, 80]), invalidAddress);
    }
});

// --- 9. reverse on a known IP -----------------------------------------------

Deno.test('dns.reverse on 127.0.0.1 returns hostnames', async () => {
    let synchronous = true;
    const r = await new Promise<string[]>((resolve, reject) => {
        dns.reverse('127.0.0.1', (err, a) => {
            strictEqual(synchronous, false);
            if (err) reject(err); else resolve(a);
        });
        synchronous = false;
    });
    ok(Array.isArray(r) && r.length >= 0);
});

// --- 10. error codes are exposed --------------------------------------------

Deno.test('dns error codes are defined', () => {
    for (const k of ['NODATA', 'FORMERR', 'SERVFAIL', 'NOTFOUND', 'NOTIMP', 'REFUSED']) {
        ok(typeof (dns as typeof dns & Record<string, string>)[k] === 'string');
        ok(typeof (dnsp as typeof dnsp & Record<string, string>)[k] === 'string');
    }
});

// --- 11. default result order get/set round-trip ---------------------------

Deno.test('dns: getDefaultResultOrder and setDefaultResultOrder round-trip', () => {
    const previous = dns.getDefaultResultOrder();
    const next = previous === 'verbatim' ? 'ipv4first' : 'verbatim';
    try {
        dns.setDefaultResultOrder(next);
        strictEqual(dns.getDefaultResultOrder(), next);
    } finally {
        dns.setDefaultResultOrder(previous);
    }
});

Deno.test('dns: lookup validates boolean and hint options', async () => {
    throws(() => dns.lookup('localhost', { all: 1 as unknown as boolean }, () => {}), TypeError);
    throws(() => dns.lookup('localhost', { verbatim: 'yes' as unknown as boolean }, () => {}), TypeError);
    throws(() => dns.lookup('localhost', { order: 'bad' as 'verbatim' }, () => {}), TypeError);
    throws(() => dns.lookup('localhost', { hints: 1 }, () => {}), TypeError);
    throws(() => dnsp.lookup('localhost', { all: 1 as unknown as boolean }), TypeError);
    deepStrictEqual(
        await dnsp.lookup('127.0.0.1', { hints: dns.V4MAPPED | dns.ADDRCONFIG }),
        { address: '127.0.0.1', family: 4 },
    );
    // Option validation happens before the promise is created, so this throws
    // synchronously in real Node rather than rejecting.
    throws(() => dnsp.lookup('127.0.0.1', { hints: 2 }), TypeError);
    deepStrictEqual(
        await dnsp.lookup('127.0.0.1', { all: null as unknown as boolean, order: null as unknown as 'verbatim' }),
        { address: '127.0.0.1', family: 4 },
    );
});

Deno.test('dns: default and per-call result order affect lookup all', async () => {
    const previous = dns.getDefaultResultOrder();
    try {
        dns.setDefaultResultOrder('ipv4first');
        const ipv4First = await dnsp.lookup('localhost', { all: true });
        ok(Array.isArray(ipv4First));
        strictEqual(ipv4First[0]?.family, 4);

        const ipv6First = await dnsp.lookup('localhost', { all: true, order: 'ipv6first' });
        ok(Array.isArray(ipv6First));
        strictEqual(ipv6First[0]?.family, 6);
    } finally {
        dns.setDefaultResultOrder(previous);
    }
});

Deno.test('dns: Resolver exposes common callback and promise methods', () => {
    const callbackResolver = new dns.Resolver();
    const promiseResolver = new dnsp.Resolver();
    const methods = [
        'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname',
        'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa',
        'resolveSrv', 'resolveTxt', 'reverse', 'cancel',
    ] as const;
    for (const method of methods) {
        strictEqual(typeof callbackResolver[method], 'function', `callback Resolver.${method}`);
        strictEqual(typeof promiseResolver[method], 'function', `promise Resolver.${method}`);
    }
    deepStrictEqual(callbackResolver.getServers(), dns.getServers());
    deepStrictEqual(promiseResolver.getServers(), dns.getServers());
});
