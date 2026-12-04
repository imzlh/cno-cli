import { strictEqual, ok } from 'node:assert';
import * as repl from 'node:repl';
import { PassThrough } from 'node:stream';

async function withRepl(run: (session: {
    input: PassThrough;
    server: repl.REPLServer;
    readOutput(): string;
}) => void | Promise<void>): Promise<void> {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (chunk) => {
        text += chunk.toString();
    });
    const server = repl.start({ input, output, terminal: false, prompt: 'p> ' });
    try {
        await run({ input, server, readOutput: () => text });
    } finally {
        server.close();
    }
}

Deno.test('repl: start returns REPLServer with configured prompt', () => withRepl(({ server }) => {
    strictEqual(server.getPrompt(), 'p> ');
}));

Deno.test('repl: displayPrompt writes prompt to supplied output', () => withRepl(async ({ server, readOutput }) => {
    server.displayPrompt();
    await new Promise((resolve) => setTimeout(resolve, 20));
    strictEqual(readOutput(), 'p> p> ');
}));

Deno.test('repl: input expression is evaluated and printed', () => withRepl(async ({ input, readOutput }) => {
    input.write('1 + 2\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    strictEqual(readOutput(), 'p> 3\np> ');
}));

Deno.test('repl: defineCommand stores metadata and action can write to output and redisplay prompt', () => withRepl(async ({ server, input, readOutput }) => {
    server.defineCommand('test', {
        help: 'test cmd',
        action() {
            this.output.write('hello\n');
            this.displayPrompt();
        },
    });
    const commands = Reflect.get(server, 'commands') as Record<string, { help: unknown }>;
    strictEqual(commands.test.help, 'test cmd');
    input.write('.test\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    strictEqual(readOutput(), 'p> hello\np> ');
}));

Deno.test('repl: .help output includes custom command help', () => withRepl(async ({ server, input, readOutput }) => {
    server.defineCommand('test', {
        help: 'help text',
        action() {},
    });
    input.write('.help\n');
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(readOutput().includes('.test    help text'));
}));

Deno.test('repl: evaluating property access prints result and re-prompts', () => withRepl(async ({ input, readOutput }) => {
    input.write('({ a: 1 }).a\n');
    await new Promise((resolve) => setTimeout(resolve, 80));
    strictEqual(readOutput(), 'p> 1\np> ');
}));
