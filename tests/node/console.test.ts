import { strictEqual, ok, match } from 'node:assert';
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

Deno.test('console: Console is callable without new', async () => {
    strictEqual(console_.Console, Console);
    const stdout = captureOutput();
    const CallableConsole = Console as unknown as (stream: NodeJS.WritableStream) => InstanceType<typeof Console>;
    const c = CallableConsole(stdout.stream);
    ok(c instanceof Console);
    strictEqual(Console.name, 'Console');
    c.log('called');
    await new Promise((resolve) => setTimeout(resolve, 10));
    strictEqual(stdout.read(), 'called\n');
});

Deno.test('console: log/info go to stdout, warn/error go to stderr', async () => {
    const stdout = captureOutput();
    const stderr = captureOutput();
    const c = new Console(stdout.stream, stderr.stream);
    c.log('L');
    c.info('I');
    c.warn('W');
    c.error('E');
    await new Promise((r) => setTimeout(r, 10));
    ok(stdout.read().includes('L'), 'log must go to stdout');
    ok(stdout.read().includes('I'), 'info must go to stdout');
    ok(stderr.read().includes('W'), 'warn must go to stderr');
    ok(stderr.read().includes('E'), 'error must go to stderr');
});

Deno.test('console: assert only writes when assertion is false', async () => {
    const stderr = captureOutput();
    const c = new Console(discardOutput(), stderr.stream);
    c.assert(true, 'should-not-appear');
    c.assert(false, 'must-appear');
    await new Promise((r) => setTimeout(r, 10));
    ok(!stderr.read().includes('should-not-appear'));
    ok(stderr.read().includes('must-appear'));
});

Deno.test('console: named and default counters increment and reset', async () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    for (const label of ['a', undefined]) {
        c.count(label);
        c.count(label);
        c.countReset(label);
        c.count(label);
    }
    await new Promise((r) => setTimeout(r, 10));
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
    await new Promise((r) => setTimeout(r, 10));
    match(stdout.read(), /^t: \d+\.\d+ms mid\nt: \d+\.\d+ms\ndefault: \d+\.\d+ms\ndefault: \d+\.\d+ms\n$/);
});

Deno.test('console: dir inspects object', async () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    c.dir({ a: 1 });
    await new Promise((r) => setTimeout(r, 10));
    ok(stdout.read().includes('a: 1') || stdout.read().includes("'a'") || stdout.read().includes('a:'));
});

Deno.test('console: table renders rows', async () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    c.table([{ a: 1, b: 2 }]);
    await new Promise((r) => setTimeout(r, 10));
    ok(stdout.read().includes('1') && stdout.read().includes('2'));
});

Deno.test('console: group and groupCollapsed honor nested indentation and groupEnd', async () => {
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
        await new Promise((r) => setTimeout(r, 10));
        const indent = ' '.repeat(groupIndentation);
        strictEqual(stdout.read(), `G\n${indent}H\n${indent}${indent}x\n${indent}inner\nouter\n`);
    }
});

Deno.test('console: single-stream constructor routes error output to the same stream', async () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream);
    c.error('e');
    await new Promise((r) => setTimeout(r, 10));
    strictEqual(stdout.read(), 'e\n');
});

Deno.test('console: countReset missing label emits process warning', async () => {
    const c = new Console(discardOutput());
    const warnings = await captureWarnings(() => c.countReset('missing-count'));
    ok(warnings.some((message) => message.includes("Count for 'missing-count' does not exist")));
});

Deno.test('console: duplicate time and missing time labels emit process warnings', async () => {
    const c = new Console(discardOutput());
    const warnings = await captureWarnings(() => {
        c.time('dup-time');
        c.time('dup-time');
        c.timeEnd('dup-time');
        c.timeEnd('dup-time');
        c.timeLog('missing-time-log');
    });

    ok(warnings.some((message) => message.includes("Label 'dup-time' already exists for console.time()")));
    ok(warnings.some((message) => message.includes("No such label 'dup-time' for console.timeEnd()")));
    ok(warnings.some((message) => message.includes("No such label 'missing-time-log' for console.timeLog()")));
});

Deno.test('console: ignoreErrors suppresses write errors', async () => {
    const stdout = new Writable({
        write(_c: Buffer, _e, cb) { cb(new Error('write-fail')); },
    });
    const stderr = new Writable({ write(_c: Buffer, _e, cb) { cb(); } });
    const c = new Console(stdout, stderr, true);
    c.log('x');
    await new Promise((r) => setTimeout(r, 10));
});

Deno.test('console: trace includes message and Trace prefix', async () => {
    // Node's console.trace writes to stderr (verified against v24.18), not stdout.
    const stderr = captureOutput();
    const c = new Console(discardOutput(), stderr.stream);
    c.trace('marker');
    await new Promise((r) => setTimeout(r, 10));
    ok(stderr.read().includes('marker'));
    ok(stderr.read().includes('Trace'));
});

Deno.test('console: clear writes terminal clear escape sequence', async () => {
    const stdout = captureOutput();
    const c = new Console(stdout.stream, discardOutput());
    c.clear();
    await new Promise((r) => setTimeout(r, 10));
    strictEqual(stdout.read(), '\x1b[2J\x1b[0;0H\n');
});

Deno.test('console upstream: formats cross-realm built-in objects', async () => {
    const stdout = captureOutput();
    const c = new Console({ stdout: stdout.stream, stderr: stdout.stream, colorMode: false });
    const values = vm.runInNewContext(`[
        new Map([["x", 1]]),
        new Set(["a", "b"]),
        new Date("2018-12-10T02:26:59.002Z"),
        new Error("cross realm"),
    ]`) as unknown[];

    for (const value of values) c.log(value);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // util.inspect spacing/quoting, as real Node emits it (verified v24.18).
    ok(stdout.read().includes("Map(1) { 'x' => 1 }"));
    ok(stdout.read().includes("Set(2) { 'a', 'b' }"));
    ok(stdout.read().includes('2018-12-10T02:26:59.002Z'));
    ok(stdout.read().includes('Error: cross realm'));
});
