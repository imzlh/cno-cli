import { strictEqual, ok, match, deepStrictEqual, throws } from 'node:assert';
import * as console_ from 'node:console';
import { Console } from 'node:console';
import process from 'node:process';
import { Writable } from 'node:stream';
import vm from 'node:vm';

async function captureWarnings(fn: () => void): Promise<string[]> {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on('warning', onWarning);
    try {
        fn();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return warnings;
    } finally {
        process.off('warning', onWarning);
    }
}

function captureOutput(): { stream: Writable; read: () => string } {
    let output = '';
    return {
        stream: new Writable({
            write(chunk: Buffer, _encoding, callback) {
                output += chunk.toString();
                callback();
            },
        }),
        read: () => output,
    };
}

function discardOutput(): Writable {
    return new Writable({ write(_chunk: Buffer, _encoding, callback) { callback(); } });
}

Deno.test('console: Console is callable without new', () => {
    strictEqual(console_.Console, Console);
    const CallableConsole = Console as unknown as (stream: NodeJS.WritableStream | { stdout: NodeJS.WritableStream }) => InstanceType<typeof Console>;
    for (const useOptions of [false, true]) {
        const stdout = captureOutput();
        const c = CallableConsole(useOptions ? { stdout: stdout.stream } : stdout.stream);
        ok(c instanceof Console);
        c.log('called');
        strictEqual(stdout.read(), 'called\n');
    }
});

Deno.test('console: log/info go to stdout, warn/error go to stderr', () => {
    const stdout = captureOutput();
    const stderr = captureOutput();
    const c = new Console(stdout.stream, stderr.stream);
    c.log('L');
    c.info('I');
    c.warn('W');
    c.error('E');
    ok(stdout.read().includes('L'), 'log must go to stdout');
    ok(stdout.read().includes('I'), 'info must go to stdout');
    ok(stderr.read().includes('W'), 'warn must go to stderr');
    ok(stderr.read().includes('E'), 'error must go to stderr');
});

Deno.test('console: assert only writes when assertion is false', () => {
    const stderr = captureOutput();
    const c = new Console(discardOutput(), stderr.stream);
    c.assert(true, 'should-not-appear');
    c.assert(false, 'must-appear');
    ok(!stderr.read().includes('should-not-appear'));
    ok(stderr.read().includes('must-appear'));
});

Deno.test('console: named and default counters increment and reset', () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    for (const label of ['a', undefined]) {
        c.count(label);
        c.count(label);
        c.countReset(label);
        c.count(label);
    }
    strictEqual(stdout.read(), 'a: 1\na: 2\na: 1\ndefault: 1\ndefault: 2\ndefault: 1\n');
});

Deno.test('console: named and default timers log elapsed time and extra arguments', async () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    c.time('t');
    c.time();
    await new Promise((r) => setTimeout(r, 20));
    c.timeLog('t', 'mid');
    c.timeEnd('t');
    c.timeLog();
    c.timeEnd();
    match(stdout.read(), /^t: \d+\.\d+ms mid\nt: \d+\.\d+ms\ndefault: \d+\.\d+ms\ndefault: \d+\.\d+ms\n$/);
});

Deno.test('console: inspectOptions reach each formatter without a separate key probe', () => {
    const stdout = captureOutput();
    const c = new Console({ stdout: stdout.stream, stderr: stdout.stream, inspectOptions: { depth: 0 } });
    for (const method of ['log', 'error', 'warn', 'dir'] as const) c[method]({ a: { b: 1 } });
    strictEqual(stdout.read(), '{ a: [Object] }\n'.repeat(4));

    for (const inherited of [false, true]) {
        const options = Object.defineProperty({}, 'numericSeparator', { value: true });
        const target = captureOutput();
        const numeric = new Console({ stdout: target.stream, inspectOptions: inherited ? Object.create(options) : options });
        for (const method of ['log', 'error', 'warn'] as const) numeric[method]('%d %i %f %s', 1234567, 1234567, 12345.6789, 1234567n);
        strictEqual(target.read(), '1_234_567 1_234_567 12_345.678_9 1_234_567n\n'.repeat(3));

        const reason = Object.freeze({ numericOption: true });
        const failing = Object.defineProperty({}, 'numericSeparator', { get() { throw reason; } });
        const console = new Console({ stdout: discardOutput(), inspectOptions: inherited ? Object.create(failing) : failing });
        let caught = false;
        try { console.log('%d', 1234567); }
        catch (error) { caught = true; strictEqual(error, reason); }
        strictEqual(caught, true);
    }

    const options: { numericSeparator?: boolean } = {};
    const dynamicOutput = captureOutput();
    const dynamic = new Console({ stdout: dynamicOutput.stream, inspectOptions: options });
    dynamic.log('%d', 1234567);
    options.numericSeparator = true;
    dynamic.log('%d', 1234567);
    delete options.numericSeparator;
    dynamic.log('%d', 1234567);
    strictEqual(dynamicOutput.read(), '1234567\n1_234_567\n1234567\n');

    const reason = Object.freeze({ keys: true });
    let keyProbes = 0;
    const plainOutput = captureOutput();
    const plain = new Console({ stdout: plainOutput.stream, inspectOptions: new Proxy({}, {
        ownKeys() { keyProbes++; throw reason; },
    }) });
    plain.log('plain');
    strictEqual(plainOutput.read(), 'plain\n');
    strictEqual(keyProbes, 0);
    let caught = false;
    try { plain.log({ inspected: true }); }
    catch (error) { caught = true; strictEqual(error, reason); }
    strictEqual(caught, true);
    strictEqual(keyProbes, 1);
});

Deno.test('console: inspectOptions.compact reaches console.log', () => {
    const stdout = captureOutput();
    new Console({ stdout: stdout.stream, stderr: stdout.stream, inspectOptions: { compact: false } })
        .log({ a: 1, b: 2 });
    strictEqual(stdout.read().trimEnd(), '{\n  a: 1,\n  b: 2\n}');
});

Deno.test('console: no inspectOptions still formats at node defaults', () => {
    const stdout = captureOutput();
    new Console({ stdout: stdout.stream, stderr: stdout.stream }).log({ a: { b: { c: { d: 1 } } } });
    strictEqual(stdout.read().trimEnd(), '{ a: { b: { c: [Object] } } }');
});

Deno.test('console: instance methods have node descriptors and remain bound when detached', () => {
    const stdout = captureOutput();
    const c = new Console({ stdout: stdout.stream, stderr: stdout.stream });
    ok(c instanceof Console);
    deepStrictEqual(Object.getOwnPropertyDescriptor(c, 'log'), {
        value: c.log, enumerable: true, writable: true, configurable: true,
    });
    const { log } = c;
    log('detached');
    strictEqual(stdout.read().trimEnd(), 'detached');
});

Deno.test('console: missing or non-writable streams throw ERR_CONSOLE_WRITABLE_STREAM', () => {
    const expect = (fn: () => unknown) => throws(fn, (error: Error & { code?: string }) => {
        strictEqual(error.name, 'TypeError');
        strictEqual(error.code, 'ERR_CONSOLE_WRITABLE_STREAM');
        return true;
    });
    expect(() => new Console({} as never));
    expect(() => new Console(undefined as never));
    expect(() => new (Console as never as new () => unknown)());
    expect(() => new Console({ stdout: {} } as never));
    expect(() => new Console({ stdout: captureOutput().stream, stderr: {} } as never));
});

Deno.test('console: group and groupCollapsed honor nested indentation and groupEnd', () => {
    for (const [method, groupIndentation] of [['group', 2], ['group', 4], ['groupCollapsed', 2]] as const) {
        const stdout = captureOutput();
        const stderr = method === 'groupCollapsed' ? stdout.stream : discardOutput();
        const c = new Console({ stdout: stdout.stream, stderr, ignoreErrors: false, groupIndentation, colorMode: false });
        c[method]('G');
        c[method]('H');
        c.log('x');
        c.groupEnd();
        c.log('inner');
        c.groupEnd();
        c.log('outer');
        const indent = ' '.repeat(groupIndentation);
        strictEqual(stdout.read(), `G\n${indent}H\n${indent}${indent}x\n${indent}inner\nouter\n`);
    }
});

Deno.test('console: single-stream constructor routes error output to the same stream', () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream);
    c.error('e');
    strictEqual(stdout.read(), 'e\n');
});

Deno.test('console: missing count and duplicate or missing time labels emit process warnings', async () => {
    const c = new Console(discardOutput());
    const warnings = await captureWarnings(() => {
        c.countReset('missing-count');
        c.time('dup-time');
        c.time('dup-time');
        c.timeEnd('dup-time');
        c.timeEnd('dup-time');
        c.timeLog('missing-time-log');
    });

    ok(warnings.some((message) => message.includes("Count for 'missing-count' does not exist")));
    ok(warnings.some((message) => message.includes("Label 'dup-time' already exists for console.time()")));
    ok(warnings.some((message) => message.includes("No such label 'dup-time' for console.timeEnd()")));
    ok(warnings.some((message) => message.includes("No such label 'missing-time-log' for console.timeLog()")));
});

Deno.test('console: ignoreErrors suppresses write errors', async () => {
    const stdout = new Writable({
        write(_c: Buffer, _e, cb) { cb(new Error('write-fail')); },
    });
    const c = new Console(stdout, discardOutput(), true);
    c.log('x');
    await new Promise((r) => setTimeout(r, 10));
});

Deno.test('console: trace includes message and Trace prefix', () => {
    // Node's console.trace writes to stderr (verified against v24.18), not stdout.
    const stderr = captureOutput();
    const c = new Console(discardOutput(), stderr.stream);
    c.trace('marker');
    ok(stderr.read().includes('marker'));
    ok(stderr.read().includes('Trace'));
});

Deno.test('console: clear writes terminal clear escape sequence', () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    c.clear();
    strictEqual(stdout.read(), '\x1b[2J\x1b[0;0H\n');
});

Deno.test('console upstream: formats cross-realm built-in objects', () => {
    const stdout = captureOutput();
    const c = new Console({ stdout: stdout.stream, stderr: stdout.stream, colorMode: false });
    const values = vm.runInNewContext(`[
        new Map([["x", 1]]),
        new Set(["a", "b"]),
        new Date("2018-12-10T02:26:59.002Z"),
        new Error("cross realm"),
    ]`) as unknown[];

    for (const value of values) c.log(value);

    // util.inspect spacing/quoting, as real Node emits it (verified v24.18).
    ok(stdout.read().includes("Map(1) { 'x' => 1 }"));
    ok(stdout.read().includes("Set(2) { 'a', 'b' }"));
    ok(stdout.read().includes('2018-12-10T02:26:59.002Z'));
    ok(stdout.read().includes('Error: cross realm'));
});
