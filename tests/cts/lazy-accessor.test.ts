import { ok, strictEqual, throws } from 'node:assert';
import { defineLazy } from '../../cno/src/utils/lazy-accessor.ts';

Deno.test('lazy accessors: registration starts the shared load', async () => {
    const target: Record<string, unknown> = {};
    let loads = 0;
    class Command {}
    const loading = defineLazy(target, [{ name: 'Command', kind: 'ctor' }], async () => {
        loads++;
        return new Map([['Command', Command]]);
    });
    strictEqual(loads, 1);
    strictEqual(typeof target.Command, 'function');
    strictEqual(loads, 1);
    await loading;
    strictEqual(target.Command, Command);
});

Deno.test('lazy accessors: saved constructors and subclasses adopt methods when loading finishes', async () => {
    const target: Record<string, unknown> = {};
    const values = Promise.withResolvers<ReadonlyMap<string, unknown>>();
    const loading = defineLazy(target, [{ name: 'Command', kind: 'ctor' }], () => values.promise);
    class Command {
        static ready = true;
        #value: number;
        constructor(value: number) { this.#value = value; }
        output(): number { return this.#value; }
    }
    const SavedCommand = target.Command as typeof Command;
    class CustomCommand extends SavedCommand {
        doubled(): number { return super.output() * 2; }
    }
    throws(() => new SavedCommand(1), /still loading/);
    values.resolve(new Map([['Command', Command]]));
    await loading;

    strictEqual(SavedCommand.prototype.output, Command.prototype.output);
    strictEqual(SavedCommand.ready, true);
    const saved = new SavedCommand(7);
    strictEqual(saved.output(), 7);
    ok(saved instanceof SavedCommand);
    ok(saved instanceof Command);
    const custom = new CustomCommand(9);
    strictEqual(custom.doubled(), 18);
    ok(custom instanceof CustomCommand);
    ok(custom instanceof SavedCommand);
    ok(custom instanceof Command);
});

Deno.test('lazy accessors: module assignments do not prevent saved constructors from adopting', async () => {
    const target: Record<string, unknown> = {};
    const values = Promise.withResolvers<ReadonlyMap<string, unknown>>();
    const loading = defineLazy(target, [{ name: 'Socket', kind: 'ctor' }], () => values.promise);
    class Socket {
        static OPEN = 1;
        send(): string { return 'sent'; }
    }
    const SavedSocket = target.Socket as typeof Socket;
    target.Socket = Socket;
    values.resolve(new Map([['Socket', Socket]]));
    await loading;
    strictEqual(SavedSocket.OPEN, 1);
    strictEqual(new SavedSocket().send(), 'sent');
});

Deno.test('lazy accessors: separate loads on one owner retain earlier constructors and functions', async () => {
    const target: Record<string, unknown> = {};
    const first = Promise.withResolvers<ReadonlyMap<string, unknown>>();
    const second = Promise.withResolvers<ReadonlyMap<string, unknown>>();
    class Command { output(): string { return 'first'; } }
    class Socket { send(): string { return 'second'; } }
    const loadingFirst = defineLazy(target, [
        { name: 'Command', kind: 'ctor' }, { name: 'read', kind: 'fn' },
    ], () => first.promise);
    const loadingSecond = defineLazy(target, [{ name: 'Socket', kind: 'ctor' }], () => second.promise);
    const SavedCommand = target.Command as typeof Command;
    const savedRead = target.read as () => string;
    const SavedSocket = target.Socket as typeof Socket;
    first.resolve(new Map<string, unknown>([['Command', Command], ['read', () => 'read']]));
    await loadingFirst;
    second.resolve(new Map([['Socket', Socket]]));
    await loadingSecond;
    strictEqual(new SavedCommand().output(), 'first');
    strictEqual(savedRead(), 'read');
    strictEqual(new SavedSocket().send(), 'second');
});
