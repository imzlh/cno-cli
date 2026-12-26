import { readEnv } from '../cts/src/utils/env';
import { isAbsolute, resolvePath } from '../cts/src/utils/path';

const engine = import.meta.use('engine');
const fs = import.meta.use('fs');
const os = import.meta.use('os');

export interface BunEnvOptions {
    cwd: string;
    files: readonly string[];
    automatic?: boolean;
    command?: 'run' | 'test' | 'install';
}

function defaultEnvFiles(command: BunEnvOptions['command']): string[] {
    const selected = readEnv('BUN_ENV') ?? readEnv('NODE_ENV');
    if (command === 'test' || (command !== 'install' && selected === 'test')) {
        return ['.env.test.local', '.env.test', '.env'];
    }
    const production = command === 'install' ? selected !== 'development' : selected === 'production';
    const mode = production ? '.env.production' : '.env.development';
    return [mode + '.local', '.env.local', mode, '.env'];
}

function parseBunEnv(source: string): Map<string, string> {
    const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const entries = new Map<string, string>();
    const assignment = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*(?:=|:[ \t\n])[ \t]*/gm;
    let match: RegExpExecArray | null;
    while ((match = assignment.exec(text))) {
        const start = assignment.lastIndex;
        const quote = text[start];
        if (quote === '"' || quote === "'" || quote === '`') {
            let end = start + 1;
            while (end < text.length && text[end] !== quote) end += text[end] === '\\' ? 2 : 1;
            if (end < text.length) {
                const value = text.slice(start + 1, end);
                entries.set(match[1], quote === '"' ? value.replace(/\\./g, escape =>
                    escape === '\\n' ? '\n' : escape === '\\r' ? '\r' : escape,
                ) : value);
                const newline = text.indexOf('\n', end);
                if (newline < 0) break;
                assignment.lastIndex = newline + 1;
                continue;
            }
        }
        const newline = text.indexOf('\n', start);
        const line = text.slice(start, newline < 0 ? text.length : newline);
        const comment = line.indexOf('#');
        entries.set(match[1], (comment < 0 ? line : line.slice(0, comment)).trimEnd());
        if (newline < 0) break;
        assignment.lastIndex = newline + 1;
    }
    return entries;
}

function expandBunEnv(value: string, entries: Map<string, string>): string {
    if (!value.includes('$')) return value;
    const groups: { prefix: string; start: number; literal: boolean; replacement?: string }[] = [];
    let output = '';
    let cursor = 0;
    for (const token of value.matchAll(/\\[$}]|\$(\w+)|\$\{(\w*)(\}|:-)|\$\{|\}/g)) {
        output += value.slice(cursor, token.index);
        cursor = token.index + token[0].length;
        const name = token[1] ?? token[2];
        const replacement = name ? readEnv(name) ?? entries.get(name) : undefined;
        if (token[3] === ':-' || token[0] === '${') {
            groups.push({ prefix: output, start: token.index, literal: name === undefined, replacement });
            output = '';
        } else if (name !== undefined) {
            output += replacement ?? '';
        } else if (token[0] === '}' && groups.length) {
            const group = groups.pop()!;
            output = group.prefix + (group.literal ? value.slice(group.start, cursor) : group.replacement ?? output);
        } else {
            output += token[0] === '\\$' ? '$' : token[0];
        }
    }
    if (groups.length) return groups[0].prefix + value.slice(groups[0].start);
    return output + value.slice(cursor);
}

export function loadBunEnv({ cwd, files, automatic = true, command }: BunEnvOptions): void {
    if (command === 'test' && readEnv('NODE_ENV') === undefined) os.setenv('NODE_ENV', 'test');
    if (!files.length && !automatic) return;
    const paths = files.length ? files.flatMap(file => file.split(',')).reverse() : defaultEnvFiles(command);
    for (const file of paths) {
        if (!file) continue;
        const path = isAbsolute(file) ? file : resolvePath(cwd, file);
        let source: string;
        try {
            if (!files.length && !fs.stat(path).isFile) continue;
            source = engine.decodeString(fs.readFile(path));
        } catch {
            continue;
        }
        const entries = parseBunEnv(source);
        for (const [name, value] of entries) {
            if (readEnv(name) === undefined) os.setenv(name, expandBunEnv(value, entries));
        }
    }
}
