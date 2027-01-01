import { COLOR } from './types';
import { JSColorizer } from './colorizer';
import { CompletionEngine } from './completion';
import { HistoryStore } from './history';
import { openReplOutput, type ReplOutputHandle } from './file-stdio';
import { EditorAction, LineEditor, type LineEditorHost } from './line-editor';
import { readEnv } from '../../env';
import { joinPaths } from '../../../cts/src/utils/path';

const os = import.meta.use('os');
const streams = import.meta.use('streams');
const engine = import.meta.use('engine');
const console = import.meta.use('console');
const sfs = import.meta.use('fs');
const error = import.meta.use('error');
const text = import.meta.use('text');

// Eval'd REPL code sees the raw native console module, not the webapi facade
// that the inspector console hook patches on globalThis.
Reflect.set(globalThis, 'console', console);

enum EvaluationKind {
    Expression,
    Module,
}

export interface CnoReplOptions {
    /** Transform user input (e.g. TS → JS) before evaluation. Identity if absent. */
    transform?: (code: string) => string;
    /** First-line banner. Default: "cno REPL. enter \".help\" for help.\n" */
    banner?: string;
    /** Primary prompt. Overrides REPL_PS1. */
    ps1?: string;
    /** Continuation prompt. Overrides REPL_PS2. */
    ps2?: string;
    /** SQLite history DB path; each line is written immediately. */
    historyPath?: string;
    /** Cap history length (default 1000). */
    historyLimit?: number;
    /** Optional pre-built store (tests). */
    history?: HistoryStore;
}

export class CnoRepl implements LineEditorHost {
    readonly #colorizer = new JSColorizer();
    readonly #completer = new CompletionEngine();
    readonly #history: HistoryStore;
    #config: {
        ps1: string; ps2: string; banner: string;
        showTime: boolean; hexMode: boolean; colors: boolean;
    };
    readonly #editor: LineEditor;
    readonly #transform: (code: string) => string;

    #multilineExpr = '';
    #session?: PromiseWithResolvers<void>;
    #cmdQueue?: Promise<void>;
    #evaluation: CModuleEngine.Evaluation | undefined;
    #lastEmptyCtrlCAt = 0;

    readonly #stdout: ReplOutputHandle;
    readonly #isatty: boolean;
    readonly #stdoutIsatty: boolean;
    #reading = false;
    #sigintHandle: CModuleSignals.SignalHandler | undefined;

    /** Code lines evaluated in this session, for `.save`. */
    #sessionLines: string[] = [];

    constructor(opts: CnoReplOptions = {}) {
        this.#transform = opts.transform ?? (code => code);
        this.#history = opts.history ?? new HistoryStore({
            path: opts.historyPath ?? null,
            limit: opts.historyLimit,
        });
        this.#config = {
            ps1: opts.ps1 ?? readEnv('REPL_PS1') ?? 'cno > ',
            ps2: opts.ps2 ?? readEnv('REPL_PS2') ?? '  ... ',
            banner: opts.banner ?? 'cno REPL. enter ".help" for help.\n',
            showTime: false,
            hexMode: false,
            colors: true,
        };
        this.#stdoutIsatty = os.guessHandle(os.STDOUT_FILENO) === 'tty';
        const output = this.#stdoutIsatty ? new streams.TTY(os.STDOUT_FILENO, false) : undefined;
        this.#stdout = output ?? openReplOutput(os.STDOUT_FILENO);

        this.#isatty = os.guessHandle(os.STDIN_FILENO) === 'tty';
        this.#editor = new LineEditor(this, { tty: this.#isatty, output });
        if (!this.#isatty) {
            console.warn('stdin is not a TTY, some features may not work');
        }

        const sig = import.meta.use('signals');
        let debounce = 0;
        let targetedDebounce = 0;
        this.#sigintHandle = sig.signal(sig.signals.SIGINT, (targeted) => {
            if (!this.#session || targeted !== !!this.#evaluation) return;
            const now = Date.now();
            if (now - (targeted ? targetedDebounce : debounce) < 300) {
                this.cleanup();
                os.exit(130);
                return;
            }
            if (targeted) {
                targetedDebounce = now;
                return;
            }
            debounce = now;
            this.#stopReading();
            this.ctrlC();
            this.#startReading();
        }, true);
        if ((os.platform === 'windows' || os.platform === 'win32') && this.#isatty)
            this.#editor.reapplyCbreak();
    }

    async start(): Promise<void> {
        this.print(this.#config.banner);
        if (this.#isatty) this.print('\x1b[?2004h');
        this.flush();
        const session = this.#session = Promise.withResolvers<void>();
        this.#editor.beginLine();
        this.#readInput();
        return session.promise;
    }

    get config() { return this.#config; }
    get history() { return this.#history; }
    get colorizer() { return this.#colorizer; }
    get completer() { return this.#completer; }
    get multilineText() { return this.#multilineExpr; }

    ctrlC(): void {
        if (this.#evaluation) {
            this.#evaluation.cancel();
            return;
        }
        if (!this.#session) return;
        const hasInput = this.#editor.hasInput || this.#multilineExpr.length > 0;
        const now = Date.now();
        if (!hasInput && now - this.#lastEmptyCtrlCAt < 1000) {
            this.print('\n');
            this.flush();
            this.cleanup();
            os.exit(130);
            return;
        }
        this.#lastEmptyCtrlCAt = hasInput ? 0 : now;
        this.#multilineExpr = '';
        this.#editor.cancelInput(hasInput ? '^C\n' : '^C (again to exit)\n');
    }

    #stopReading(): void {
        if (!this.#reading) return;
        this.#editor.stdin.stopRead();
        this.#reading = false;
    }

    #startReading(): void {
        if (!this.#session || this.#reading || this.#cmdQueue) return;
        this.#reading = true;
        try {
            this.#editor.stdin.startRead();
        } catch (reason) {
            this.#reading = false;
            this.#finishInput(reason);
        }
    }

    #finishInput(reason?: unknown): void {
        if (reason !== undefined && !this.#isTerminalDisconnect(reason)) this.#session?.reject(reason);
        else this.#session?.resolve();
        this.#session = undefined;
    }

    #isTerminalDisconnect(err: unknown): boolean {
        if (!this.#isatty || typeof err !== 'object' || err === null) return false;
        return Reflect.get(err, 'code') === error.errno.EIO;
    }

    #readInput(): void {
        const decoder = new text.Decoder(undefined, { ignoreBOM: true });
        this.#editor.stdin.onread = (res: null | undefined | Uint8Array, err: undefined | CModuleError.Error) => {
            if (!res && err && !this.#isTerminalDisconnect(err)) {
                console.error('Failed to read from console:', err);
                this.cleanup();
                os.exit(1);
                return;
            }
            this.#stopReading();
            const eof = !res;
            const input = res ? decoder.decode(res, { stream: true }) : decoder.decode();
            const pending = (this.#cmdQueue ?? Promise.resolve())
                .then(() => this.#consumeInput(input, eof))
                .catch(reason => this.#printError(reason))
                .finally(() => {
                    if (this.#cmdQueue !== pending) return;
                    this.#cmdQueue = undefined;
                    this.#startReading();
                });
            this.#cmdQueue = pending;
        };
        this.#startReading();
    }

    async #consumeInput(input: string, eof: boolean): Promise<void> {
        if (!this.#session) return;
        for (const line of this.#editor.readInput(input, eof)) {
            if (line === EditorAction.Cancel) {
                this.ctrlC();
                continue;
            }
            if (line === EditorAction.Exit) {
                this.#finishInput();
                this.cleanup();
                return;
            }
            try {
                await this.#handleCommand(line);
            } catch (reason) {
                this.#printError(reason);
            }
            if (!this.#session) return;
            this.#editor.beginLine();
        }
        if (eof) this.#finishInput();
    }

    async #handleCommand(line: string): Promise<void> {
        if (!line) return;
        if (!/^\.[a-z]+\s*$/i.test(line)) this.#history.append(line);
        if (!/^\.[a-z]+(\s|$)/i.test(line)) this.#sessionLines.push(line);
        if (line === '?') {
            this.#showHelp();
            return;
        }

        const directive = line.match(/^\.([a-z]+)\s*/)?.[1];
        if (directive) {
            await this.#handleDirective(directive, line.slice(directive.length + 1));
            return;
        }

        if (this.#multilineExpr) {
            line = this.#multilineExpr + '\n' + line;
        }

        const highlight = this.#colorizer.colorize(line);
        if (!highlight.invalid && highlight.state) {
            this.#multilineExpr = line;
            return;
        }

        this.#multilineExpr = '';

        await this.#evaluate(line);
    }

    async #handleDirective(cmd: string, rest: string): Promise<void> {
        switch (cmd) {
            case 'h': case 'help':
                this.#showHelp();
                return;
            case 'load':
                const file = rest.trim() || 'script.js';
                // The resolver reads a bare specifier as a package name, so make a
                // local path explicitly relative. Extensions are preserved.
                const specifier = /^(?:[a-z][a-z\d+.-]*:|[\\/]|\.\.?[\\/])/i.test(file)
                    ? file
                    : `./${file}`;
                await this.#evaluate(specifier, EvaluationKind.Module);
                return;
            case 'x': this.#config.hexMode = true; return;
            case 'd': this.#config.hexMode = false; return;
            case 't': this.#config.showTime = !this.#config.showTime; return;
            case 'c': case 'clear':
                this.print('\x1b[H\x1b[J');
                this.flush();
                return;
            case 'q': case 'exit':
                this.#finishInput();
                this.cleanup();
                return;
            case 'save': {
                const target = rest.trim();
                if (!target) {
                    this.print('.save requires a filename\n');
                    this.flush();
                    return;
                }
                const body = this.#sessionLines.length
                    ? this.#sessionLines.join('\n') + '\n'
                    : '';
                try {
                    sfs.writeFile(target, engine.encodeString(body));
                    this.print(`Session saved to: ${target}\n`);
                } catch {
                    // node prints exactly this on an unwritable path.
                    this.print(`Failed to save: ${target}\n`);
                }
                this.flush();
                return;
            }
            case 'editor': {
                if (!this.#isatty) {
                    // Without a terminal there is no way to signal ^D distinctly
                    // from EOF, so node also refuses. Say so instead of hanging.
                    this.print('.editor requires a terminal\n');
                    this.flush();
                    return;
                }
                this.#editor.enterEditorMode();
                this.print('// Entering editor mode (^D to finish, ^C to cancel)\n');
                this.flush();
                return;
            }
            case 'u':
                rest = rest.trim();
                Reflect.set(globalThis, rest, import.meta.use(rest));
                return;
            default:
                this.print(`Unknown directive: .${cmd}\n`);
                this.flush();
                return;
        }
    }

    async #evaluate(expr: string, kind = EvaluationKind.Expression): Promise<void> {
        let evaluation: CModuleEngine.Evaluation | undefined;
        try {
            this.#sigintHandle?.ref();
            const expression = kind === EvaluationKind.Expression;
            const code = expression ? () => this.#transform(expr) : `await import(${JSON.stringify(expr)});`;
            const filename = expression ? '<eval>' : joinPaths(os.cwd, '<repl>');
            this.#evaluation = evaluation = engine.createEvaluation();
            const result = (await evaluation.run<unknown>(code, filename)).value;
            if (!expression) return;

            // ANSI color belongs only on a terminal.
            this.#printColor(COLOR.brightWhite);
            this.flush();
            if (this.#config.hexMode && (typeof result === 'number' || typeof result === 'bigint')) {
                const hex = typeof result === 'bigint'
                    ? '0x' + result.toString(16)
                    : '0x' + Math.floor(result).toString(16);
                this.print(hex + (typeof result === 'bigint' ? 'n' : ''));
            } else {
                console.log(result);
            }
            this.#printColor(COLOR.reset);
            this.print('\n');
            this.flush();

            Reflect.set(globalThis, '_', result);
        } catch (e) {
            if (evaluation?.cancelled) {
                this.print('\n^C\n');
                this.flush();
            } else {
                this.#printError(e);
            }
        } finally {
            this.#evaluation = undefined;
            this.#sigintHandle?.unref();
            engine.gc.run();
        }
    }

    #showHelp(): void {
        const sel = (n: boolean) => n ? '*' : ' ';
        console.log(
            `.h, .help   this help\n` +
            `.x         ${sel(this.#config.hexMode)} hexadecimal number display\n` +
            `.d         ${sel(!this.#config.hexMode)} decimal number display\n` +
            `.t         ${sel(this.#config.showTime)} toggle timing display\n` +
            `.u          use a built-in c-module and save it to globalThis\n` +
            `.load       load and evaluate a file in this session\n` +
            `.save       write this session's code to a file\n` +
            `.editor     multi-line editor mode (terminal only)\n` +
            `.c, .clear  clear the terminal\n` +
            `.q, .exit   exit`
        );
    }

    // Accumulate output during an update cycle, flush once at the end.
    #outBuf = '';

    writeSync(data: Uint8Array): void {
        this.#stdout.write(data);
    }

    print(str: string): void {
        this.#outBuf += str;
    }

    flush(): void {
        if (!this.#outBuf) return;
        this.writeSync(engine.encodeString(this.#outBuf));
        this.#outBuf = '';
    }

    #printError(err: unknown): void {
        this.#printColor(COLOR.brightRed);
        if (!(err instanceof Error)) this.print('Throw: ');
        this.flush();
        console.log(err);
        this.#printColor(COLOR.reset);
        this.print('\n');
        this.flush();
    }

    /** Emit an ANSI color escape only to a terminal. */
    #printColor(code: string): void {
        if (this.#stdoutIsatty && this.#config.colors) this.print(code);
    }

    /** Preserve an explicit exit code; otherwise successful REPL exit is zero. */
    #settleExitCode(): void {
        try {
            const proc = Reflect.get(globalThis, 'process');
            if (proc === null || typeof proc !== 'object') return;
            if (Reflect.get(proc, 'exitCode') === undefined) {
                Reflect.set(proc, 'exitCode', 0);
            }
        } catch {
            // Exit-code cleanup is best effort for host-provided process objects.
        }
    }

    cleanup(): void {
        const handle = this.#sigintHandle;
        if (!handle) return;
        this.#sigintHandle = undefined;
        this.#history.close();
        this.#settleExitCode();
        handle.close();
        if (!this.#isatty) return;
        try {
            sfs.write(os.STDOUT_FILENO, engine.encodeString('\x1b[?2004l'));
        } catch {}
        try {
            this.#editor.setTerminalMode(streams.TTY_MODE_NORMAL);
        } catch {}
    }
}
