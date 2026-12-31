import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';

Deno.test({
    name: 'deno process: status is stable and post-exit lifecycle calls are deterministic',
    timeout: 10000,
    fn: async () => {
        const child = new Deno.Command(Deno.execPath(), {
            args: ['eval', 'Deno.exit(4)'],
            stdin: 'null',
            stdout: 'null',
            stderr: 'null',
        }).spawn();
        child.unref();
        child.unref();
        child.ref();
        child.ref();
        const status = child.status;
        strictEqual(child.status, status);
        deepStrictEqual(await status, { code: 4, success: false, signal: null });
        deepStrictEqual(await child.status, { code: 4, success: false, signal: null });
        child.unref();
        child.ref();
        throws(() => child.kill(), /already terminated/);
        await child[Symbol.asyncDispose]();
    },
});

Deno.test('deno process: status maps native wait failures and keeps promise identity', async () => {
    const proc = import.meta.use('process');
    const nativeError = import.meta.use('error');
    const descriptor = Object.getOwnPropertyDescriptor(proc, 'spawn')!;
    const waitFailure = nativeError.Error(nativeError.errno.EBADF);
    Object.defineProperty(proc, 'spawn', {
        configurable: true,
        value: () => ({
            pid: 0,
            wait: () => Promise.reject(waitFailure),
            kill() { throw new Error('finished process must not be signalled'); },
        }),
    });
    try {
        const child = new Deno.Command(Deno.execPath(), {
            stdin: 'null',
            stdout: 'null',
            stderr: 'null',
        }).spawn();
        const status = child.status;
        strictEqual(child.status, status);
        await rejects(status, Deno.errors.BadResource);
        strictEqual(child.status, status);
        throws(() => child.kill(), /already terminated/);
        await rejects(child[Symbol.asyncDispose](), Deno.errors.BadResource);
    } finally {
        Object.defineProperty(proc, 'spawn', descriptor);
    }
});

Deno.test('deno process: outputSync classifies launch failures by native code, not text', () => {
    const proc = import.meta.use('process');
    const nativeError = import.meta.use('error');
    const descriptor = Object.getOwnPropertyDescriptor(proc, 'spawnSync')!;
    const command = new Deno.Command(Deno.execPath());
    const unrelated = new Error('fixture mentioning ENOENT');
    const missing = nativeError.Error(nativeError.errno.ENOENT);
    try {
        for (const returnsError of [false, true]) {
            for (const failure of [unrelated, missing]) {
                Object.defineProperty(proc, 'spawnSync', {
                    ...descriptor,
                    value: () => {
                        if (!returnsError) throw failure;
                        return { error: failure };
                    },
                });
                throws(() => command.outputSync(), error => failure === unrelated
                    ? error === unrelated
                    : error instanceof Deno.errors.NotFound);
            }
        }
    } finally {
        Object.defineProperty(proc, 'spawnSync', descriptor);
    }
});
