/** Supported task syntax; unsupported forms return null for platform-shell fallback. */

export type TaskOperator = '&&' | '||' | ';';
export type RedirectOp = '>' | '>>';

export interface TaskRedirect {
    op: RedirectOp;
    /** Unexpanded target word; expanded at exec time. */
    target: Word;
}

export interface TaskCommand {
    /** Unexpanded words; expanded at exec time so env is honoured. */
    words: Word[];
    redirect?: TaskRedirect;
}

/** One pipeline (`a | b | c`) plus the operator joining it to the next. */
export interface TaskPipeline {
    commands: TaskCommand[];
    op?: TaskOperator;
}

export type WordPart =
    | { kind: 'lit'; value: string }
    | { kind: 'var'; name: string; quoted: boolean };

export interface Word {
    parts: WordPart[];
    /** True when the word contained a quote, so `''` survives as an empty arg. */
    quoted: boolean;
}

const VAR_START = /[A-Za-z_]/;
const VAR_CHAR = /[A-Za-z0-9_]/;

/** Characters that put a script outside the supported subset. */
function isUnsupportedBare(ch: string): boolean {
    return ch === '`' || ch === '*' || ch === '?' || ch === '[' || ch === '<';
}

type TaskToken =
    | { kind: 'word'; word: Word }
    | { kind: 'op'; op: TaskOperator | '|' | RedirectOp }
    | { kind: 'newline' };

/**
 * Lex a script into an ordered stream of words and operators.
 * Returns null when the script leaves the supported subset.
 */
function lex(script: string): TaskToken[] | null {
    const tokens: TaskToken[] = [];

    let parts: WordPart[] = [];
    let quoted = false;
    let started = false;
    let lit = '';

    const pushLit = () => {
        if (lit) {
            parts.push({ kind: 'lit', value: lit });
            lit = '';
        }
    };
    const endWord = () => {
        pushLit();
        if (started) tokens.push({ kind: 'word', word: { parts, quoted } });
        parts = [];
        quoted = false;
        started = false;
    };
    const pushOp = (op: TaskOperator | '|' | RedirectOp) => {
        endWord();
        tokens.push({ kind: 'op', op });
    };

    let i = 0;
    while (i < script.length) {
        const ch = script.charAt(i);

        // Single quotes: everything literal until the closing quote.
        if (ch === "'") {
            started = true;
            quoted = true;
            i++;
            const close = script.indexOf("'", i);
            if (close === -1) return null; // unterminated
            lit += script.slice(i, close);
            i = close + 1;
            continue;
        }

        // Double quotes: $VAR expands; \" \\ \$ escape; other backslashes literal.
        if (ch === '"') {
            started = true;
            quoted = true;
            i++;
            let closed = false;
            while (i < script.length) {
                const c = script.charAt(i);
                if (c === '"') { closed = true; i++; break; }
                if (c === '\\') {
                    const next = script.charAt(i + 1);
                    if (next === '\n' || next === '\r' && script.charAt(i + 2) === '\n') {
                        i += next === '\n' ? 2 : 3;
                        continue;
                    }
                    if (next === '"' || next === '\\' || next === '$' || next === '`') {
                        lit += next;
                        i += 2;
                        continue;
                    }
                    lit += '\\';
                    i++;
                    continue;
                }
                if (c === '`') return null;
                if (c === '$') {
                    const read = readVar(script, i);
                    if (read === null) return null;      // $( … ) — unsupported
                    if (read === undefined) { lit += '$'; i++; continue; }  // literal $
                    pushLit();
                    parts.push({ kind: 'var', name: read.name, quoted: true });
                    i = read.next;
                    continue;
                }
                lit += c;
                i++;
            }
            if (!closed) return null; // unterminated
            continue;
        }

        if (ch === '\\') {
            const next = script.charAt(i + 1);
            if (next === '') return null;
            if (next === '\n' || next === '\r' && script.charAt(i + 2) === '\n') {
                i += next === '\n' ? 2 : 3;
                continue;
            }
            started = true;
            lit += next;
            i += 2;
            continue;
        }

        if (ch === '#' && !started) {
            while (i < script.length && script.charAt(i) !== '\n') i++;
            continue;
        }

        if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && script.charAt(i + 1) !== '\n') return null;
            endWord();
            tokens.push({ kind: 'newline' });
            i += ch === '\r' ? 2 : 1;
            continue;
        }

        if (ch === '$') {
            const read = readVar(script, i);
            if (read === null) return null;
            if (read === undefined) { started = true; lit += '$'; i++; continue; }
            started = true;
            pushLit();
            parts.push({ kind: 'var', name: read.name, quoted: false });
            i = read.next;
            continue;
        }

        // Operators (only outside quotes).
        const two = script.slice(i, i + 2);
        if (two === '&&' || two === '||') { pushOp(two); i += 2; continue; }
        if (two === '>>') { pushOp('>>'); i += 2; continue; }
        if (ch === ';') { pushOp(';'); i++; continue; }
        if (ch === '|') { pushOp('|'); i++; continue; }
        if (ch === '>') { pushOp('>'); i++; continue; }
        // Lone `&` is a background job — outside the subset.
        if (ch === '&') return null;

        if (isUnsupportedBare(ch)) return null;
        // Leading `~` is home expansion — outside the subset.
        if (ch === '~' && !started) return null;

        if (ch === ' ' || ch === '\t') {
            endWord();
            i++;
            continue;
        }

        started = true;
        lit += ch;
        i++;
    }
    endWord();
    return tokens;
}

/**
 * Read a `$NAME` reference at `i`.
 * Returns the name and next index, `undefined` for a literal `$`
 * (including deno's literal `${...}`), or null for unsupported `$(`.
 */
function readVar(script: string, i: number): { name: string; next: number } | undefined | null {
    const next = script.charAt(i + 1);
    if (next === '(') return null;          // command substitution
    if (next === '{') return undefined;     // deno leaves ${FOO} literal
    if (!VAR_START.test(next)) return undefined;
    let j = i + 1;
    while (j < script.length && VAR_CHAR.test(script.charAt(j))) j++;
    return { name: script.slice(i + 1, j), next: j };
}

/**
 * Parse a task script into pipelines. Returns null when the script uses
 * syntax outside the supported subset — the caller must then fall back.
 */
export function parseTaskScript(script: string): TaskPipeline[] | null {
    const tokens = lex(script);
    if (!tokens || !tokens.some((token) => token.kind === 'word')) return null;

    const pipelines: TaskPipeline[] = [];
    let commands: TaskCommand[] = [];
    let current: TaskCommand = { words: [] };
    let pendingRedirect: RedirectOp | null = null;

    const endCommand = (): boolean => {
        if (pendingRedirect) return false;         // dangling `>`
        if (!current.words.length && !current.redirect) return false;
        commands.push(current);
        current = { words: [] };
        return true;
    };
    const endPipeline = (op?: TaskOperator): boolean => {
        if (!endCommand()) return false;
        pipelines.push(op ? { commands, op } : { commands });
        commands = [];
        return true;
    };

    let previousOperator: TaskOperator | '|' | RedirectOp | undefined;
    for (const token of tokens) {
        if (token.kind === 'newline') {
            if (pendingRedirect) return null;
            if (current.words.length || current.redirect) {
                if (!endPipeline(';')) return null;
                previousOperator = ';';
            }
            continue;
        }
        if (token.kind === 'op') {
            // Two operators in a row (`a && && b`) are outside the subset.
            if (previousOperator) return null;
            previousOperator = token.op;
            if (token.op === '>' || token.op === '>>') {
                if (pendingRedirect) return null;
                pendingRedirect = token.op;
            } else if (token.op === '|') {
                if (!endCommand()) return null;
            } else if (!endPipeline(token.op)) return null;
            continue;
        }
        previousOperator = undefined;
        const word = token.word;
        if (pendingRedirect) {
            if (current.redirect) return null;      // two redirects on one command
            current.redirect = { op: pendingRedirect, target: word };
            pendingRedirect = null;
            continue;
        }
        current.words.push(word);
    }

    if (pendingRedirect) return null;
    if (current.words.length || current.redirect) {
        if (!endPipeline()) return null;
    } else if (commands.length || previousOperator !== ';') return null;
    delete pipelines[pipelines.length - 1]!.op;
    return pipelines;
}

/** Expand one word to zero or more arguments (unquoted `$VAR` word-splits). */
export function expandWord(word: Word, env: Record<string, string | undefined>): string[] {
    let currentArg = '';
    let hasArg = word.quoted;
    const out: string[] = [];

    for (const part of word.parts) {
        if (part.kind === 'lit') {
            currentArg += part.value;
            hasArg = true;
            continue;
        }
        const value = env[part.name] ?? '';
        if (part.quoted) {
            currentArg += value;
            hasArg = true;
            continue;
        }
        // Unquoted expansion: split on whitespace, like deno.
        const pieces = value.split(/[ \t\n\r]+/);
        for (let p = 0; p < pieces.length; p++) {
            const piece = pieces[p] ?? '';
            if (p === 0) {
                currentArg += piece;
                if (piece) hasArg = true;
                continue;
            }
            if (hasArg || currentArg) out.push(currentArg);
            currentArg = piece;
            hasArg = piece.length > 0;
        }
    }
    if (hasArg || currentArg) out.push(currentArg);
    return out;
}

/** Expand a command's words into a concrete argv. */
export function expandArgv(cmd: TaskCommand, env: Record<string, string | undefined>): string[] {
    const argv: string[] = [];
    for (const word of cmd.words) argv.push(...expandWord(word, env));
    return argv;
}

/** Expand a redirect target; null when it does not resolve to exactly one path. */
export function expandRedirectTarget(
    redirect: TaskRedirect,
    env: Record<string, string | undefined>,
): string | null {
    const parts = expandWord(redirect.target, env);
    return parts.length === 1 ? parts[0] ?? null : null;
}
