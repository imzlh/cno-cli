import { strictEqual, ok } from 'node:assert';
import * as repl from 'node:repl';
import { PassThrough } from 'node:stream';

async function withRepl(run: (session: {
    input: PassThrough;
    server: repl.REPLServer;
    readOutput(): string;
    waitForOutput(predicate: (output: string) => boolean, description: string): Promise<void>;
}) => void | Promise<void>): Promise<void> {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (chunk) => {
        text += chunk.toString();
    });
    const server = repl.start({ input, output, terminal: false, prompt: 'p> ' });
    const readOutput = () => text;
    const waitForOutput = (predicate: (output: string) => boolean, description: string) => {
        if (predicate(text)) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
            const finish = (error?: Error) => {
                clearTimeout(timeout);
                output.off('data', check);
                if (error) reject(error);
                else resolve();
            };
            const check = () => {
                if (predicate(text)) finish();
            };
            const timeout = setTimeout(() => {
                finish(new Error(`timed out waiting for ${description}; output=${JSON.stringify(text)}`));
            }, 1000);
            output.on('data', check);
            check();
        });
    };
    try {
        await run({ input, server, readOutput, waitForOutput });
    } finally {
        server.close();
    }
}

Deno.test('repl: start returns REPLServer with configured prompt', () => withRepl(({ server }) => {
    strictEqual(server.getPrompt(), 'p> ');
}));

Deno.test('repl: displayPrompt writes prompt to supplied output', () => withRepl(async ({ server, readOutput, waitForOutput }) => {
    server.displayPrompt();
    await waitForOutput(output => output === 'p> p> ', 'two prompts');
    strictEqual(readOutput(), 'p> p> ');
}));

Deno.test('repl: input expression is evaluated and printed', () => withRepl(async ({ input, readOutput, waitForOutput }) => {
    input.write('1 + 2\n');
    await waitForOutput(output => output === 'p> 3\np> ', 'evaluated expression and next prompt');
    strictEqual(readOutput(), 'p> 3\np> ');
}));

Deno.test('repl: defineCommand stores metadata and action can write to output and redisplay prompt', () => withRepl(async ({ server, input, readOutput, waitForOutput }) => {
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
    await waitForOutput(output => output === 'p> hello\np> ', 'custom command output and next prompt');
    strictEqual(readOutput(), 'p> hello\np> ');
}));

Deno.test('repl: .help output includes custom command help', () => withRepl(async ({ server, input, readOutput, waitForOutput }) => {
    server.defineCommand('test', {
        help: 'help text',
        action() {},
    });
    input.write('.help\n');
    await waitForOutput(output => output.includes('.test    help text'), 'custom .help entry');
    ok(readOutput().includes('.test    help text'));
}));

Deno.test('repl: evaluating property access prints result and re-prompts', () => withRepl(async ({ input, readOutput, waitForOutput }) => {
    input.write('({ a: 1 }).a\n');
    await waitForOutput(output => output === 'p> 1\np> ', 'property result and next prompt');
    strictEqual(readOutput(), 'p> 1\np> ');
}));
