// Derived from Deno upstream unit/signal_test.ts public signal semantics.
import { strictEqual } from 'node:assert';
import { decodeUtf8 } from '../_helpers/bytes.ts';

async function runSignalEval(source: string, expected: string): Promise<void> {
    const output = await new Deno.Command(Deno.execPath(), { args: ['eval', source] }).output();
    strictEqual(output.code, 0, decodeUtf8(output.stderr));
    strictEqual(output.signal, null);
    strictEqual(decodeUtf8(output.stdout), expected);
}

Deno.test({
    name: 'deno signal upstream: repeated signals preserve listener uniqueness, re-registration and order',
    ignore: Deno.build.os === 'windows',
    timeout: 10000,
}, async () => {
    await runSignalEval(`
        const deadline = setTimeout(() => {
            console.error('signal test timed out');
            Deno.exit(70);
        }, 1500);
        let received;
        const send = signal => new Promise(resolve => {
            received = resolve;
            Deno.kill(Deno.pid, signal);
        });
        try {
            let count = 0;
            const listener = () => { count++; received(); };
            Deno.addSignalListener('SIGUSR1', listener);
            Deno.addSignalListener('SIGUSR1', listener);
            for (let attempt = 0; attempt < 3; attempt++) await send('SIGUSR1');
            Deno.removeSignalListener('SIGUSR1', listener);
            Deno.addSignalListener('SIGUSR1', listener);
            Deno.removeSignalListener('SIGUSR1', listener);
            Deno.addSignalListener('SIGUSR1', listener);
            await send('SIGUSR1');
            Deno.removeSignalListener('SIGUSR1', listener);

            let text = '';
            const first = () => { text += '0'; received(); };
            const second = () => { text += '1'; };
            Deno.addSignalListener('SIGUSR2', first);
            Deno.addSignalListener('SIGUSR2', second);
            await send('SIGUSR2');
            Deno.removeSignalListener('SIGUSR2', second);
            await send('SIGUSR2');
            Deno.removeSignalListener('SIGUSR2', first);
            console.log(count, text);
        } finally {
            clearTimeout(deadline);
        }
    `, '4 010\n');
});

Deno.test({
    name: 'deno signal upstream: subprocess can exit while listening',
    timeout: 10000,
}, async () => {
    await runSignalEval("Deno.addSignalListener('SIGINT', () => {})", '');
});
