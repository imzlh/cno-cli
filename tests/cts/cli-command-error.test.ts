import { strictEqual } from 'node:assert';
import { CliCommandError, commandErrorInfo } from '../../src/command-error.ts';

Deno.test('cli command error preserves the original error and display context', () => {
    const original = new Error('entry failed');
    const error = new CliCommandError(original, '<eval>');

    const info = commandErrorInfo(error);
    strictEqual(info.error, original);
    strictEqual(info.context, '<eval>');
});
