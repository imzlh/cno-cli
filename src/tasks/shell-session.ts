import { resolvePath } from '../../cno/src/utils/path';
import { toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';

const fs = import.meta.use('fs');

export interface ShellSession {
    cwd: string;
    env: Record<string, string>;
    status?: number;
    exitCode?: number;
}

export interface BuiltinApplyOptions {
    isDirectory?: (path: string) => boolean;
}

const INTERPRETED_BUILTINS = new Set(['exit', 'true', 'false', ':', 'cd', 'export', 'unset']);
const SHELL_ONLY_BUILTINS = new Set([
    '.', 'alias', 'bg', 'break', 'command', 'continue', 'dirs', 'disown', 'eval',
    'exec', 'fc', 'fg', 'getopts', 'hash', 'jobs', 'local', 'popd', 'pushd',
    'read', 'readonly', 'return', 'set', 'shift', 'source', 'times', 'trap',
    'typeset', 'ulimit', 'umask', 'unalias', 'wait',
]);

export function isShellBuiltinName(name: string): boolean {
    return INTERPRETED_BUILTINS.has(name) || SHELL_ONLY_BUILTINS.has(name);
}

export function shellBuiltinNeedsShell(name: string, args: readonly string[], env?: Record<string, string>): boolean {
    if (SHELL_ONLY_BUILTINS.has(name)) return true;
    if (name === 'cd') {
        return args.length > 1 || (args[0]?.startsWith('-') ?? false) || !!env?.CDPATH;
    }
    if (name === 'export') {
        return args.length === 0 || args.some(arg => {
            const key = arg.split('=', 1)[0];
            return !isEnvName(key) || key === 'CDPATH';
        });
    }
    if (name === 'unset') return args.some(arg => !isEnvName(arg));
    if (name === 'exit') {
        return args.length > 1 || (args.length === 1 &&
            (!/^[+-]?\d+$/.test(args[0]) || !Number.isSafeInteger(Number(args[0]))));
    }
    return false;
}

function isEnvName(name: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function defaultIsDirectory(path: string): boolean {
    try {
        return fs.stat(path).isDirectory;
    } catch {
        return false;
    }
}

export function applyShellBuiltin(
    argv: readonly string[],
    session: ShellSession,
    opts?: BuiltinApplyOptions,
): number | null {
    const name = argv[0];
    if (!INTERPRETED_BUILTINS.has(name)) return null;
    if (name === 'true' || name === ':') return 0;
    if (name === 'false') return 1;

    if (name === 'exit') {
        const raw = argv[1];
        const code = raw === undefined ? session.status ?? 0 :
            /^[+-]?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) & 0xff : 2;
        session.exitCode = code;
        return code;
    }

    if (name === 'cd') {
        if (argv.length > 2) return 1;
        const target = argv[1] ?? session.env.HOME ?? (isWindows ? session.env.USERPROFILE : undefined);
        if (!target) return 1;
        const path = resolvePath(target, session.cwd);
        const next = isWindows ? toPosixPath(path) : path;
        if (!(opts?.isDirectory ?? defaultIsDirectory)(next)) return 1;
        session.env.OLDPWD = session.cwd;
        session.env.PWD = session.cwd = next;
        return 0;
    }

    if (name === 'export') {
        for (let index = 1; index < argv.length; index++) {
            const arg = argv[index];
            const equals = arg.indexOf('=');
            const key = equals < 0 ? arg : arg.slice(0, equals);
            if (!isEnvName(key)) return 1;
            if (equals >= 0) session.env[key] = arg.slice(equals + 1);
        }
        return 0;
    }

    for (let index = 1; index < argv.length; index++) {
        const key = argv[index];
        if (!isEnvName(key)) return 1;
        delete session.env[key];
    }
    return 0;
}
