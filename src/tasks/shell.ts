import { dirname, extname, joinPaths, normalizePath, pathRoot, toPosixPath } from '../../cts/src/utils/path';

const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const os = import.meta.use('os');

export interface CommandSegment {
    bin: string;
    args: string[];
    op?: ShellOperator;  // operator AFTER this segment (connecting it to the next one)
}

export type ShellOperator = '&&' | '||' | ';' | '|' | '&';

export function taskBinPaths(cwd: string): string[] {
    const paths: string[] = [];
    let dir = toPosixPath(cwd);
    const root = pathRoot(dir);
    while (true) {
        paths.push(joinPaths(dir, 'node_modules', '.bin'));
        if (dir === root) break;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return paths;
}

const SHELL_RESERVED_WORDS = new Set([
    '!', 'case', 'do', 'done', 'elif', 'else', 'esac', 'fi', 'for', 'if', 'in',
    'then', 'until', 'while',
]);

/** Keep Node runtime options before cno's command boundary. */
export function nodeCommandArgv(args: string[], exePath: string, forwardedArgs: string[] = []): string[] {
    const first = args[0];
    const command = first !== undefined && !first.startsWith('-') ? ['run', ...args] : args;
    return [exePath, ...forwardedArgs, ...command];
}

/** Split command by operators; respects quotes. op is between segments. */
export function scanShellCommand(input: string): { segments: CommandSegment[]; needsShell: boolean } {
    const segments: CommandSegment[] = [];
    let parts: string[] = [];
    let current = '';
    let tokenStarted = false;
    let tokenProtected = false;
    let wordStart = true;
    let needsShell = false;
    let i = 0;

    const endWord = () => {
        if (tokenStarted) {
            if (!parts.length && !tokenProtected && SHELL_RESERVED_WORDS.has(current)) needsShell = true;
            parts.push(current);
        }
        current = '';
        tokenStarted = false;
        tokenProtected = false;
    };
    const flush = (op?: ShellOperator) => {
        endWord();
        if (parts.length) {
            const seg: CommandSegment = { bin: parts[0] || '', args: parts.slice(1) };
            if (op !== undefined) seg.op = op;
            segments.push(seg);
        } else if (op !== undefined) {
            needsShell = true;
        }
        parts = [];
    };

    while (i < input.length) {
        const ch = input.charAt(i);

        if (ch === '"' || ch === "'") {
            const quote = ch;
            tokenStarted = true;
            tokenProtected = true;
            wordStart = false;
            i++;
            while (i < input.length && input[i] !== quote) {
                if (quote === '"' && input[i] === '\\' && i + 1 < input.length) {
                    const next = input.charAt(i + 1);
                    if (next === '"' || next === '\\' || next === '$' || next === '`') {
                        current += next;
                        i += 2;
                    } else if (next === '\n') {
                        i += 2;
                    } else {
                        current += '\\';
                        i++;
                    }
                } else {
                    if (quote === '"' && (input[i] === '$' || input[i] === '`')) needsShell = true;
                    current += input.charAt(i);
                    i++;
                }
            }
            if (i < input.length) i++;
            else needsShell = true;
            continue;
        }

        if (ch === '\\' && i + 1 < input.length) {
            const next = input.charAt(i + 1);
            if (next === '\n') {
                i += 2;
                continue;
            }
            tokenStarted = true;
            tokenProtected = true;
            wordStart = false;
            current += next;
            i += 2;
            continue;
        }
        if (ch === '\\') needsShell = true;

        if (ch === '$' || ch === '`' || ch === '<' || ch === '>' ||
            ch === '*' || ch === '?' || ch === '[' || ch === '\n' || ch === '\r' ||
            ch === '(' || ch === ')' || ch === '{' || ch === '}' ||
            ((ch === '~' || ch === '#') && wordStart)) needsShell = true;

        // Two-char operators first (only outside quotes)
        const two = input.slice(i, i + 2);
        if (two === '&&' || two === '||') {
            flush(two);
            wordStart = true;
            i += 2;
            continue;
        }

        if (ch === ';' || ch === '|' || ch === '&') {
            flush(ch);
            wordStart = true;
            i++;
            continue;
        }

        if (/\s/.test(ch)) {
            endWord();
            wordStart = true;
            i++;
            continue;
        }

        tokenStarted = true;
        wordStart = false;
        current += ch;
        i++;
    }
    flush();
    const lastOp = segments[segments.length - 1]?.op;
    if (lastOp === '&&' || lastOp === '||' || lastOp === '|') needsShell = true;
    return { segments, needsShell };
}

export function parseShellCommand(input: string): CommandSegment[] {
    return scanShellCommand(input).segments;
}

// Bin-wrapper script parsing — extract the real JS entry so we can run it
// directly through the cno runtime instead of spawning cmd.exe / sh.

export const JS_ENTRY_EXT = /\.[cm]?[jt]sx?$/i;
export const WIN_BIN_HEADER = '@rem cno package bin\r\n@echo off\r\nsetlocal DisableDelayedExpansion\r\n';

// npm wrappers are tiny; native bins (e.g. opencode.exe ELF ~180MB) must not
// be fully read — that hung `cno exec` for tens of seconds decoding garbage.
const BIN_HEAD_BYTES = 8192;

function readTextHead(path: string, max = BIN_HEAD_BYTES): string | null {
    let fd: number | undefined;
    try {
        fd = fs.open(path, 'r');
        const buf = new Uint8Array(max);
        const n = fs.read(fd, buf);
        if (n <= 0) return '';
        // ELF / PE — native binary, not a shell/JS wrapper.
        if (n >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
            return null;
        }
        if (n >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return null;
        for (let i = 0; i < Math.min(n, 512); i++) {
            if (buf[i] === 0) return null;
        }
        return engine.decodeString(buf.buffer.slice(0, n));
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try { fs.close(fd); } catch { /* ignore */ }
        }
    }
}

interface BinScript {
    entry: string;
    bun?: true;
}

function scriptInterpreter(content: string | null): string | undefined {
    return content?.match(/^#![ \t]*(?:[^\s]*\/)?(?:env[ \t]+(?:-S[ \t]+)?(?:[^\s]*\/)?)?(node|bun)(?:\s|$)/)?.[1];
}

export function inspectBinScript(path: string, interpreter = scriptInterpreter(readTextHead(path))): BinScript {
    return interpreter === 'bun' ? { entry: path, bun: true } : { entry: path };
}

export function createWinBinShim(entry: string, relative: string): string {
    const interpreter = scriptInterpreter(readTextHead(entry, 512));
    const escapePath = (path: string) => path.replaceAll('/', '\\').replaceAll('%', '%%');
    let command = '';
    if (interpreter || JS_ENTRY_EXT.test(entry)) {
        command = '"' + escapePath(os.exePath) + '" ';
        if (!extname(entry)) command += '--ext=js ';
        if (interpreter === 'bun') command += 'bun ';
        command += 'run ';
    }
    return WIN_BIN_HEADER + command + '"%~dp0' + escapePath(relative) + '" %*\r\n';
}

function wrapperEntry(path: string, content: string, windows: boolean): string | null {
    const prefix = windows ? /^@?%(?:dp0%|~dp0|_?(?:base|prog)dir%)[/\\]*/i : /^\$basedir(?:_abs|_win)?[/\\]+/;
    const dir = dirname(path);
    for (const [raw] of content.matchAll(/(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'])+/g)) {
        if (!raw.includes(windows ? '%' : '$basedir')) continue;
        const word = raw.replace(/"([^"]*)"|'([^']*)'/g, '$1$2');
        const relative = word.replace(prefix, '');
        if (!relative || relative === word || /^(?:node|bun)$/i.test(relative)) continue;
        const entry = normalizePath(joinPaths(dir, windows ? relative.replaceAll('%%', '%') : relative));
        const script = JS_ENTRY_EXT.test(entry);
        if (!script && extname(entry)) continue;
        try {
            if (!fs.stat(entry).isFile) continue;
            if (script || scriptInterpreter(readTextHead(entry, 512))) return entry;
        } catch {}
    }
    return null;
}

export function resolveWinBinEntry(cmdPath: string): string | null {
    const content = readTextHead(cmdPath);
    return content === null ? null : wrapperEntry(cmdPath, content, true);
}

export function resolveUnixBinScript(shPath: string): BinScript | null {
    const content = readTextHead(shPath);
    if (content === null) return null;
    const interpreter = scriptInterpreter(content);
    if (interpreter) return inspectBinScript(shPath, interpreter);
    if (!content.includes('$basedir')) return null;
    const entry = wrapperEntry(shPath, content, false);
    return entry ? inspectBinScript(entry) : null;
}

export function resolveUnixBinEntry(shPath: string): string | null {
    return resolveUnixBinScript(shPath)?.entry ?? null;
}
