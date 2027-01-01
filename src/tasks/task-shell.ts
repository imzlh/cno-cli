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
    assignment?: string;
    /** True when the word contained a quote, so `''` survives as an empty arg. */
    quoted: boolean;
}

const VAR_START = /[A-Za-z_]/;
const VAR_CHAR = /[A-Za-z0-9_]/;
const ASSIGNMENT_PREFIX = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const FIELD_SEPARATOR = /[ \t\n\r]+/;

function isUnsupportedBare(ch: string): boolean {
    return ch === '`' || ch === '*' || ch === '?' || ch === '[' || ch === '<' || ch === '(' || ch === ')';
}

/** Return null for unsupported syntax so the caller can use the platform shell. */
export function parseTaskScript(script: string): TaskPipeline[] | null {
    const pipelines: TaskPipeline[] = [];
    let commands: TaskCommand[] = [];
    let current: TaskCommand = { words: [] };
    let pendingRedirect: RedirectOp | null = null;
    let previousOperator: TaskOperator | '|' | RedirectOp | undefined;

    const endCommand = (): boolean => {
        if (pendingRedirect || !current.words.length && !current.redirect) return false;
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

    let parts: WordPart[] = [];
    let assignment: string | undefined;
    let quoted = false;
    let escaped = false;
    let started = false;
    let lit = '';
    let quote: "'" | '"' | null = null;

    const pushLit = () => {
        if (lit) {
            if (!quoted && parts.length === 0 && lit.includes('=')) assignment = ASSIGNMENT_PREFIX.exec(lit)?.[1];
            parts.push({ kind: 'lit', value: lit });
            lit = '';
        }
    };
    const endWord = (): boolean => {
        if (!started) return true;
        if (lit === 'if' && parts.length === 0 && !quoted && !escaped
            && current.words.length === 0 && !pendingRedirect) return false;
        pushLit();
        previousOperator = undefined;
        const word: Word = assignment === undefined ? { parts, quoted } : { parts, quoted, assignment };
        if (pendingRedirect) {
            if (current.redirect) return false;
            current.redirect = { op: pendingRedirect, target: word };
            pendingRedirect = null;
        } else current.words.push(word);
        parts = [];
        assignment = undefined;
        quoted = false;
        escaped = false;
        started = false;
        return true;
    };
    const pushOp = (op: TaskOperator | '|' | RedirectOp): boolean => {
        if ((op === '>' || op === '>>') && !quoted && !escaped && parts.length === 0 && /^[0-9]+$/.test(lit)) return false;
        if (!endWord() || previousOperator) return false;
        previousOperator = op;
        if (op === '>' || op === '>>') {
            pendingRedirect = op;
            return true;
        }
        return op === '|' ? endCommand() : endPipeline(op);
    };

    let i = 0;
    while (i < script.length) {
        const ch = script.charAt(i);

        if (quote !== null) {
            if (ch === quote) { quote = null; i++; continue; }
            if (quote === "'") { lit += ch; i++; continue; }
        } else if (ch === "'" || ch === '"') {
            pushLit();
            started = true;
            quoted = true;
            quote = ch;
            i++;
            continue;
        }

        if (ch === '\\') {
            const next = script.charAt(i + 1);
            if (next === '') return null;
            if (next === '\n' || next === '\r' && script.charAt(i + 2) === '\n') {
                i += next === '\n' ? 2 : 3;
                continue;
            }
            if (quote === '"' && next !== '"' && next !== '\\' && next !== '$' && next !== '`') {
                lit += '\\';
                i++;
                continue;
            }
            started = true;
            escaped = true;
            lit += next;
            i += 2;
            continue;
        }

        if (ch === '$') {
            const read = readVar(script, i);
            if (read === null) return null;
            started = true;
            if (read === undefined) { lit += '$'; i++; continue; }
            pushLit();
            parts.push({ kind: 'var', name: read.name, quoted: quote === '"' });
            i = read.next;
            continue;
        }

        if (quote === null) {
            if (ch === '#' && !started) {
                while (i < script.length && script.charAt(i) !== '\n') i++;
                continue;
            }

            if (ch === '\n' || ch === '\r') {
                if (ch === '\r' && script.charAt(i + 1) !== '\n') return null;
                if (!endWord() || pendingRedirect) return null;
                if (current.words.length || current.redirect) {
                    if (!endPipeline(';')) return null;
                    previousOperator = ';';
                }
                i += ch === '\r' ? 2 : 1;
                continue;
            }

            if ((ch === '&' || ch === '|' || ch === '>') && script.charAt(i + 1) === ch) {
                const operator = ch === '&' ? '&&' : ch === '|' ? '||' : '>>';
                if (!pushOp(operator)) return null;
                i += 2;
                continue;
            }
            if (ch === ';' || ch === '|' || ch === '>') {
                if (!pushOp(ch)) return null;
                i++;
                continue;
            }
            // Lone `&` is a background job — outside the subset.
            if (ch === '&') return null;

            if (isUnsupportedBare(ch)) return null;
            // Leading `~` is home expansion — outside the subset.
            if (ch === '~' && !started) return null;

            if (ch === ' ' || ch === '\t') {
                if (!endWord()) return null;
                i++;
                continue;
            }
        } else if (ch === '`') return null;

        started = true;
        lit += ch;
        i++;
    }
    if (quote !== null) return null;
    if (!endWord() || pendingRedirect) return null;
    if (current.words.length || current.redirect) {
        if (!endPipeline()) return null;
    } else if (commands.length || previousOperator !== ';') return null;
    delete pipelines[pipelines.length - 1]!.op;
    return pipelines;
}

/** undefined preserves a literal '$'; null requests platform-shell fallback. */
function readVar(script: string, i: number): { name: string; next: number } | undefined | null {
    const next = script.charAt(i + 1);
    if (next === '(') return null;          // command substitution
    if (next === '{') return undefined;     // deno leaves ${FOO} literal
    if (!VAR_START.test(next)) return undefined;
    let j = i + 1;
    while (j < script.length && VAR_CHAR.test(script.charAt(j))) j++;
    return { name: script.slice(i + 1, j), next: j };
}

export function expandWord(
    word: Word,
    env: Record<string, string | undefined>,
    out: string[] = [],
): string[] {
    let currentArg = '';
    let hasArg = word.quoted;

    for (const part of word.parts) {
        if (part.kind === 'lit') {
            currentArg += part.value;
            hasArg = true;
            continue;
        }
        const value = env[part.name] ?? '';
        if (part.quoted || !FIELD_SEPARATOR.test(value)) {
            currentArg += value;
            if (part.quoted || value) hasArg = true;
            continue;
        }
        // Unquoted expansion: split on whitespace, like deno.
        const pieces = value.split(FIELD_SEPARATOR);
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

function expandWholeWord(
    word: Word,
    env: Record<string, string | undefined>,
    assigned?: Record<string, string>,
): string {
    let value = '';
    for (const part of word.parts) {
        value += part.kind === 'lit' ? part.value : assigned?.[part.name] ?? env[part.name] ?? '';
    }
    return value;
}

export function expandTaskCommand(
    command: TaskCommand,
    env: Record<string, string | undefined>,
    bun = false,
): { assignments: Record<string, string>; argv: string[]; assignmentOnly: boolean } {
    let commandIndex = 0;
    while (commandIndex < command.words.length && command.words[commandIndex]!.assignment !== undefined) commandIndex++;
    const assignmentOnly = commandIndex === command.words.length;
    const assignments: Record<string, string> = Object.create(null);
    for (let index = 0; index < commandIndex; index++) {
        const word = command.words[index]!;
        const name = word.assignment!;
        assignments[name] = expandWholeWord(word, env, assignmentOnly ? assignments : undefined).slice(name.length + 1);
    }
    const argv: string[] = [];
    for (let index = commandIndex; index < command.words.length; index++) {
        const word = command.words[index]!;
        if (bun && argv[0] === 'export') argv.push(expandWholeWord(word, env));
        else expandWord(word, env, argv);
    }
    return { assignments, argv, assignmentOnly };
}

/** Expand a redirect target; null when it does not resolve to exactly one path. */
export function expandRedirectTarget(
    redirect: TaskRedirect,
    env: Record<string, string | undefined>,
): string | null {
    const parts = expandWord(redirect.target, env);
    return parts.length === 1 ? parts[0] ?? null : null;
}
