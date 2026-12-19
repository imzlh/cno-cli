import { deepStrictEqual, ok, strictEqual } from 'node:assert';

Deno.test({ name: 'zeromq: native addon loads and exposes runtime capabilities', timeout: 30000 }, async () => {
    // Keep the native addon in a child process so a Windows delay-load crash
    // becomes a reportable exit status with the last completed phase instead
    // of taking down the whole test worker. The markers distinguish loading
    // NODE.EXE/N-API from the first native curve operation.
    const source = `
        const mark = value => Deno.stdout.writeSync(new TextEncoder().encode(value + '\\n'));
        mark('before-import');
        const zmq = await import('npm:zeromq');
        mark('after-import');
        const keys = zmq.curveKeyPair();
        mark('after-curve');
        if (keys.publicKey.length !== 40 || keys.secretKey.length !== 40) {
            throw new Error('curveKeyPair returned unexpected key lengths');
        }
    `;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, 25000);
    let result: Deno.CommandOutput;
    try {
        result = await new Deno.Command(Deno.execPath(), {
            args: ['eval', '--no-lock', source],
            stdout: 'piped',
            stderr: 'piped',
            signal: controller.signal,
        }).output();
    } finally {
        clearTimeout(timer);
    }
    const stdout = new TextDecoder().decode(result.stdout);
    const stderr = new TextDecoder().decode(result.stderr);
    ok(!timedOut, 'zeromq child exceeded its 25 second deadline');
    ok(result.success, [
        `zeromq child failed: code=${result.code} signal=${result.signal ?? 'none'}`,
        `last phase=${stdout.trim().split(/\r?\n/).at(-1) ?? 'none'}`,
        stderr.trim(),
    ].filter(Boolean).join('\n'));
    deepStrictEqual(stdout.trim().split(/\r?\n/), ['before-import', 'after-import', 'after-curve']);
});

Deno.test({
    name: 'ffi-napi and ref-napi: call libc and dereference native memory',
    ignore: Deno.build.os !== 'linux',
    timeout: 30000,
}, async () => {
    const ffiMod = await import('npm:ffi-napi');
    const refMod = await import('npm:ref-napi');
    const ffi = ffiMod.default ?? ffiMod;
    const ref = refMod.default ?? refMod;

    const buf = ref.alloc(ref.types.int, 42);
    strictEqual(ref.deref(buf), 42);

    const libc = ffi.Library('libc.so.6', {
        strlen: ['size_t', ['string']],
    });
    strictEqual(Number(libc.strlen('compat')), 6);
});
