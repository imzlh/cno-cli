import { deepStrictEqual, strictEqual, ok, rejects } from 'node:assert';
import { once } from 'node:events';
import * as readline from 'node:readline';
import * as readlinePromises from 'node:readline/promises';
import { PassThrough, Readable, Writable } from 'node:stream';
import { withTimeout } from '../_helpers/timeout';

Deno.test('readline: createInterface emits lines through both input forms', async () => {
    for (const { source, expected, positional } of [
        { source: 'a\nb\nc\n', expected: ['a', 'b', 'c'], positional: true },
        { source: 'a\r\nb\nlast', expected: ['a', 'b', 'last'], positional: false },
    ]) {
        const input = Readable.from([source]);
        const rl = positional ? readline.createInterface(input) : readline.createInterface({ input, crlfDelay: Infinity });
        const lines: string[] = [];
        rl.on('line', (line) => lines.push(line));
        await withTimeout(once(rl, 'close'));
        deepStrictEqual(lines, expected);
        rl.close();
    }
});

Deno.test('readline/promises: question aborts with Node AbortError shape and reason', async () => {
    for (const alreadyAborted of [true, false]) {
        const input = new PassThrough();
        const controller = new AbortController();
        const reason = new Error('cancel question');
        if (alreadyAborted) controller.abort(reason);
        const rl = readlinePromises.createInterface({ input, terminal: false });
        try {
            const pending = rl.question('prompt> ', { signal: controller.signal });
            if (!alreadyAborted) controller.abort(reason);
            await rejects(pending, error => {
                ok(error instanceof Error);
                strictEqual(error.constructor.name, 'AbortError');
                strictEqual(error.name, 'AbortError');
                strictEqual((error as Error & { code?: string }).code, 'ABORT_ERR');
                strictEqual(error.message, 'The operation was aborted');
                strictEqual(Object.hasOwn(error, 'cause'), true);
                strictEqual((error as Error & { cause?: unknown }).cause, reason);
                return true;
            });
            strictEqual(rl.listenerCount('line'), 0);
            if (!alreadyAborted) {
                const next = rl.question('next> ');
                input.write('answer\n');
                strictEqual(await next, 'answer');
            }
        } finally {
            rl.close();
            input.destroy();
        }
    }
});

Deno.test('readline/promises: question rejects after close', async () => {
    const input = new PassThrough();
    const rl = readlinePromises.createInterface({ input, terminal: false });
    rl.close();
    try {
        await rejects(rl.question('prompt> '), error => {
            strictEqual((error as Error & { code?: string }).code, 'ERR_USE_AFTER_CLOSE');
            strictEqual((error as Error).message, 'readline was closed');
            return true;
        });
    } finally {
        input.destroy();
    }
});

Deno.test('readline: question writes prompt to provided output', async () => {
    let out = '';
    const input = Readable.from(['answer\n']);
    const output = new Writable({ write(c: Buffer, _e, cb) { out += c.toString(); cb(); } });
    const rl = readline.createInterface({ input, output, terminal: false });
    const answer = await new Promise<string>((resolve) => rl.question('prompt> ', resolve));
    rl.close();
    strictEqual(answer, 'answer');
    strictEqual(out, 'prompt> ');
});

Deno.test('readline: pause and resume update input state and emit once per transition', () => {
    const input = new PassThrough();
    const rl = readline.createInterface({ input, terminal: false });
    const events: string[] = [];
    rl.on('pause', () => events.push('pause'));
    rl.on('resume', () => events.push('resume'));

    strictEqual(input.isPaused(), false);
    rl.pause();
    strictEqual(input.isPaused(), true);
    rl.pause();
    rl.resume();
    strictEqual(input.isPaused(), false);
    rl.resume();
    rl.close();

    strictEqual(events.join(','), 'pause,resume');
});

Deno.test('readline: prompt uses current prompt string in non-terminal mode', () => {
    let out = '';
    const output = new Writable({ write(c: Buffer, _e, cb) { out += c.toString(); cb(); } });
    const rl = readline.createInterface({ input: Readable.from([]), output, prompt: 'p> ', terminal: false });
    try {
        strictEqual(rl.getPrompt(), 'p> ');
        rl.prompt();
        rl.setPrompt('q> ');
        strictEqual(rl.getPrompt(), 'q> ');
        rl.prompt();
        strictEqual(out, 'p> q> ');
    } finally {
        rl.close();
    }
});

Deno.test('readline: terminal input echoes pasted text and publishes the completed line before reentry', () => {
    let out = '';
    const input = new PassThrough();
    const output = new Writable({ write(chunk: Buffer, _encoding, callback) { out += chunk.toString(); callback(); } });
    const rl = readline.createInterface({ input, output, terminal: true });
    try {
        const lines: string[] = [];
        rl.on('line', line => {
            lines.push(line);
            strictEqual(rl.line, '');
            strictEqual(rl.cursor, 0);
        });
        rl.write('abc');
        strictEqual(rl.line, 'abc');
        input.emit('data', Buffer.from('😀\r'));
        input.emit('data', Buffer.from('\nnext\npartial'));
        deepStrictEqual(lines, ['abc😀', 'next']);
        strictEqual(out, 'abc😀\r\nnext\r\npartial');
        strictEqual(rl.line, 'partial');
    } finally {
        rl.close();
        input.destroy();
        output.destroy();
    }
});

Deno.test('readline: close is idempotent and removes input listeners', () => {
    const input = new PassThrough();
    const rl = readline.createInterface({ input, terminal: false });
    let closed = 0;
    rl.on('close', () => { closed++; });
    const inputEvents = ['data', 'end', 'close', 'error'];

    for (const event of inputEvents) ok(input.listenerCount(event) > 0);

    rl.close();
    rl.close();

    strictEqual(closed, 1);
    for (const event of inputEvents) strictEqual(input.listenerCount(event), 0);
});

Deno.test('readline: clear helpers write ANSI control sequences', async () => {
    let out = '';
    const output = new Writable({ write(c: Buffer, _e, cb) { out += c.toString(); cb(); } });

    await new Promise<void>((resolve) => readline.clearLine(output, 0, resolve));
    await new Promise<void>((resolve) => readline.clearScreenDown(output, resolve));
    await new Promise<void>((resolve) => readline.cursorTo(output, 3, undefined, resolve));
    await new Promise<void>((resolve) => readline.moveCursor(output, -2, 1, resolve));

    strictEqual(out, '\x1b[2K\x1b[0J\x1b[4G\x1b[2D\x1b[1B');
});

Deno.test('readline upstream: callback and promises interfaces iterate exact input lines', async () => {
    for (const createInterface of [readline.createInterface, readlinePromises.createInterface]) {
        for (const { chunks, expected } of [
            { chunks: ['\n    l1\n', '    l2\n    l3\n'], expected: ['', '    l1', '    l2', '    l3'] },
            { chunks: ['\n    l1\n', '    l2\n    l3\nlast'], expected: ['', '    l1', '    l2', '    l3', 'last'] },
        ]) {
            const rl = createInterface({ input: Readable.from(chunks) });
            const lines: string[] = [];
            for await (const line of rl) lines.push(line);
            deepStrictEqual(lines, expected);
        }
    }
});

Deno.test('readline: one iterator applies backpressure and return settles pending reads', async () => {
    const input = new PassThrough();
    const reader = readline.createInterface({ input });
    try {
        const iterator = reader[Symbol.asyncIterator]();
        strictEqual(reader[Symbol.asyncIterator](), iterator);
        reader.write('line\n'.repeat(1024));
        strictEqual(input.isPaused(), false);
        reader.write('last\n');
        strictEqual(input.isPaused(), true);
        for (let index = 0; index < 1024; index++) strictEqual((await iterator.next()).value, 'line');
        strictEqual(input.isPaused(), true);
        strictEqual((await iterator.next()).value, 'last');
        strictEqual(input.isPaused(), false);
        const pending = Promise.all([iterator.next(), iterator.next()]);
        await iterator.return!();
        deepStrictEqual(await withTimeout(pending), [{ value: undefined, done: true }, { value: undefined, done: true }]);
        strictEqual(reader.listenerCount('line'), 0);
        strictEqual(reader.listenerCount('error'), 0);
        strictEqual(reader[Symbol.asyncIterator](), iterator);
    } finally {
        reader.close();
        input.destroy();
    }
});
