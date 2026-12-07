import { dirname, joinPaths, normalizePath, toPosixPath } from '../../cts/src/utils';

const engine = import.meta.use('engine');
const fs = import.meta.use('fs');

export interface CommandSegment {
    bin: string;
    args: string[];
    op?: ShellOperator;  // operator AFTER this segment (connecting it to the next one)
}

export type ShellOperator = '&&' | '||' | ';' | '|' | '&';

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

const JS_EXT = /\.(?:m|c)?jsx?$/i;

/** Windows npm .cmd/.bat → absolute JS entry (via %dp0%), or null. */
export function resolveWinBinEntry(cmdPath: string): string | null {
    try {
        const content = engine.decodeString(fs.readFile(cmdPath));
        const dir = dirname(cmdPath);   // dirname already normalizes backslashes internally

        const tryAbs = (abs: string): string | null => {
            if (fs.exists(abs)) {
                if (JS_EXT.test(abs)) return abs;
                const shimEntry = resolveUnixBinEntry(abs);
                if (shimEntry) return shimEntry;
            }
            for (const ext of ['.js', '.mjs', '.cjs']) {
                const withExt = abs + ext;
                if (fs.exists(withExt)) return withExt;
            }
            return null;
        };

        const tryRel = (raw: string): string | null => {
            let rel = toPosixPath(raw);
            // Strip leading sep after %dp0% (%~dp0 already has trailing slash).
            rel = rel.replace(/^[/\\]+/, '');
            const abs = normalizePath(joinPaths(dir, rel));
            return tryAbs(abs);
        };

        // Match %dp0% / %~dp0 relative JS targets in npm/pnpm/yarn wrappers.
        const dp0Re = /%(?:dp0%|~dp0)([/\\]?[^"'\s%\r\n]+?\.(?:m|c)?jsx?)/ig;
        let m: RegExpExecArray | null;
        while ((m = dp0Re.exec(content)) !== null) {
            const rel = m[1];
            if (!rel) continue;
            const abs = tryRel(rel);
            if (abs) return abs;
        }

        // Some wrappers assign a basedir/progdir variable first and use that
        // variable later.  Accept the common variable names as a second pass.
        const varRe = /%(?:_?basedir|_?progdir)%([/\\][^"'\s%\r\n]+?\.(?:m|c)?jsx?)/ig;
        while ((m = varRe.exec(content)) !== null) {
            const rel = m[1];
            if (!rel) continue;
            const abs = tryRel(rel);
            if (abs) return abs;
        }

        return null;
    } catch {
        return null;
    }
}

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

/** Unix npm shim → JS entry (or shebang node script path), or null. */
export function resolveUnixBinEntry(shPath: string): string | null {
    try {
        const content = readTextHead(shPath);
        if (content == null) return null;
        const lines = content.split('\n');
        const first = lines[0] || '';
        if (first.startsWith('#!')) {
            const shebang = first.slice(2).trim();
            // #!/usr/bin/env node  or  #!/usr/bin/node  or  #!/usr/local/bin/node
            if (shebang.endsWith('/node') || shebang.endsWith(' node') || shebang === 'node')
                return shPath;
        }
        const dir = dirname(shPath);
        // npm/pnpm wrappers may reference $basedir/node first, then the real JS entry.
        // Scan all $basedir-relative targets and return the first existing JS file.
        const re = /["']?\$basedir[/\\]([^"' \t\n\r]+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(content)) !== null) {
            const rel = m[1];
            if (!rel) continue;
            if (!JS_EXT.test(rel)) continue;
            const abs = normalizePath(joinPaths(dir, rel));
            if (fs.exists(abs)) return abs;
        }
        return null;
    } catch { return null; }
}
