import { deepStrictEqual, strictEqual, ok, rejects } from 'node:assert';
import * as readline from 'node:readline';
import * as readlinePromises from 'node:readline/promises';
import { PassThrough, Readable, Writable } from 'node:stream';

Deno.test('readline: createInterface emits lines through both input forms', async () => {
    for (const { source, expected, positional } of [
        { source: 'a\nb\nc\n', expected: ['a', 'b', 'c'], positional: true },
        { source: 'a\r\nb\nlast', expected: ['a', 'b', 'last'], positional: false },
    ]) {
        const input = Readable.from([source]);
        const rl = positional ? readline.createInterface(input) : readline.createInterface({ input, crlfDelay: Infinity });
        const lines: string[] = [];
        rl.on('line', (line) => lines.push(line));
        await new Promise<void>((resolve) => rl.on('close', () => resolve()));
        deepStrictEqual(lines, expected);
        rl.close();
    }
});

Deno.test('readline: question resolves with answer', async () => {
    const input = Readable.from(['my-answer\n']);
    const rl = readline.createInterface(input);
    const answer = await new Promise<string>((resolve) => {
        rl.question('prompt> ', resolve);
    });
    rl.close();
    strictEqual(answer, 'my-answer');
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

Deno.test('readline: prompt uses current prompt string in non-terminal mode', async () => {
    let out = '';
    const output = new Writable({ write(c: Buffer, _e, cb) { out += c.toString(); cb(); } });
    const rl = readline.createInterface({ input: Readable.from([]), output, prompt: 'p> ', terminal: false });
    try {
        strictEqual(rl.getPrompt(), 'p> ');
        rl.prompt();
        rl.setPrompt('q> ');
        strictEqual(rl.getPrompt(), 'q> ');
        rl.prompt();
        await new Promise((r) => setTimeout(r, 0));
        strictEqual(out, 'p> q> ');
    } finally {
        rl.close();
    }
});

Deno.test('readline: write echoes output and updates line state in terminal mode', async () => {
    let out = '';
    const input = new PassThrough();
    const output = new Writable({ write(chunk: Buffer, _encoding, callback) { out += chunk.toString(); callback(); } });
    const rl = readline.createInterface({ input, output, terminal: true });
    try {
        strictEqual(rl.line, '');
        rl.write('abc');
        await new Promise((resolve) => setTimeout(resolve, 20));
        strictEqual(rl.line, 'abc');
        strictEqual(out, 'abc');
    } finally {
        rl.close();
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
