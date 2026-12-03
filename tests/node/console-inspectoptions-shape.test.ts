import { strictEqual, throws, ok, deepStrictEqual } from 'node:assert';
import { Console } from 'node:console';
import { PassThrough } from 'node:stream';

function sink(): { stream: PassThrough; text: () => string } {
    const stream = new PassThrough();
    let buf = '';
    stream.on('data', (d: Buffer) => { buf += d.toString('utf8'); });
    return { stream, text: () => buf };
}

/** Console writes synchronously to a PassThrough, so one tick is enough. */
const flush = () => new Promise<void>((r) => setTimeout(r, 10));

Deno.test('D18: inspectOptions.depth reaches console.log', async () => {
    const { stream, text } = sink();
    new Console({ stdout: stream, stderr: stream, inspectOptions: { depth: 0 } })
        .log({ a: { b: 1 } });
    await flush();
    strictEqual(text().trimEnd(), '{ a: [Object] }');
});

Deno.test('D18: inspectOptions.compact reaches console.log', async () => {
    const { stream, text } = sink();
    new Console({ stdout: stream, stderr: stream, inspectOptions: { compact: false } })
        .log({ a: 1, b: 2 });
    await flush();
    strictEqual(text().trimEnd(), '{\n  a: 1,\n  b: 2\n}');
});

Deno.test('D18: inspectOptions applies to error/warn as well as log', async () => {
    const { stream, text } = sink();
    const c = new Console({ stdout: stream, stderr: stream, inspectOptions: { depth: 0 } });
    c.error({ a: { b: 1 } });
    c.warn({ a: { b: 1 } });
    await flush();
    strictEqual(text().trimEnd(), '{ a: [Object] }\n{ a: [Object] }');
});

Deno.test('D18: no inspectOptions still formats at node defaults', async () => {
    const { stream, text } = sink();
    new Console({ stdout: stream, stderr: stream }).log({ a: { b: { c: { d: 1 } } } });
    await flush();
    // node's default depth is 2, so the 4th level collapses
    strictEqual(text().trimEnd(), '{ a: { b: { c: [Object] } } }');
});

Deno.test('D19: instance methods have node descriptors and remain bound when detached', async () => {
    const { stream, text } = sink();
    const c = new Console({ stdout: stream, stderr: stream });
    ok(c instanceof Console);
    deepStrictEqual(Object.keys(c).sort(), [
        'assert', 'clear', 'count', 'countReset', 'debug', 'dir', 'dirxml', 'error',
        'group', 'groupCollapsed', 'groupEnd', 'info', 'log', 'table', 'time',
        'timeEnd', 'timeLog', 'trace', 'warn',
    ]);
    ok(Object.getOwnPropertyNames(c).includes('_stdout'));
    deepStrictEqual(Object.getOwnPropertyDescriptor(c, 'log'), {
        value: c.log, enumerable: true, writable: true, configurable: true,
    });
    const { log } = c;
    log('detached');
    await flush();
    strictEqual(text().trimEnd(), 'detached');
});

Deno.test('D20: a missing or non-writable stdout throws ERR_CONSOLE_WRITABLE_STREAM', () => {
    const expect = (fn: () => unknown) => throws(fn, (e: Error & { code?: string }) => {
        strictEqual(e.name, 'TypeError');
        strictEqual(e.code, 'ERR_CONSOLE_WRITABLE_STREAM');
        return true;
    });
    expect(() => new Console({} as never));
    expect(() => new Console(undefined as never));
    expect(() => new (Console as never as new () => unknown)());
    expect(() => new Console({ stdout: {} } as never));
    expect(() => new Console({ stdout: new PassThrough(), stderr: {} } as never));
});

Deno.test('D21: Console is callable without new', async () => {
    const { stream, text } = sink();
    const Callable = Console as unknown as (o: { stdout: PassThrough }) => InstanceType<typeof Console>;
    const c = Callable({ stdout: stream });
    ok(c instanceof Console);
    c.log('no-new');
    await flush();
    strictEqual(text().trimEnd(), 'no-new');
});

Deno.test('D22: node:console does not export the ConsoleOptions type as a value', async () => {
    const mod = await import('node:console') as unknown as Record<string, unknown>;
    strictEqual('ConsoleOptions' in mod, false);
});
