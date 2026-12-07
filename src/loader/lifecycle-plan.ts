import { nodeCommandArgv, scanShellCommand } from '../tasks/shell';
import {
    applyShellBuiltin, isShellBuiltinName, shellBuiltinNeedsShell,
    type BuiltinApplyOptions, type ShellSession,
} from '../tasks/shell-session';

export interface LifecyclePlanOptions {
    exePath: string;
    shell: string;
    shellArg: string;
}

export interface LifecycleCommand {
    argv: string[];
    op?: '&&' | '||' | ';';
}

export type LifecycleSpawn = (command: LifecycleCommand, session: ShellSession) => Promise<number>;

function toLifecycleOperator(op: string | undefined): LifecycleCommand['op'] | undefined {
    switch (op) {
        case '&&':
        case '||':
        case ';':
            return op;
        default:
            return undefined;
    }
}

function isPathLikeCommand(command: string): boolean {
    return command.startsWith('/') || command.startsWith('.') || command.includes('/');
}

function shellPlan(script: string, opts: LifecyclePlanOptions): LifecycleCommand[] {
    return [{ argv: [opts.shell, opts.shellArg, script] }];
}

export function planLifecycleScript(script: string, opts: LifecyclePlanOptions, env?: Record<string, string>): LifecycleCommand[] {
    const { segments, needsShell } = scanShellCommand(script);
    if (needsShell) return shellPlan(script, opts);
    if (!segments.length) return [];
    if (segments.some(seg => !seg.bin || seg.bin.includes('=') || shellBuiltinNeedsShell([seg.bin, ...seg.args], env))) {
        return shellPlan(script, opts);
    }

    if (segments.length === 1) {
        const seg = segments[0];
        if (!seg) return [];
        const rawOp = seg.op;
        const op = toLifecycleOperator(rawOp);
        if (rawOp && !op) return shellPlan(script, opts);
        if (op && op !== ';') return shellPlan(script, opts);
        if (isShellBuiltinName(seg.bin)) {
            return [{ argv: [seg.bin, ...seg.args], op }];
        }
        if (seg.bin === 'node') {
            const argv = nodeCommandArgv(seg.args, opts.exePath);
            return [{ argv, op }];
        }
        return shellPlan(script, opts);
    }

    const commands: LifecycleCommand[] = [];
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg) return shellPlan(script, opts);
        const rawOp = seg.op;
        const op = toLifecycleOperator(rawOp);
        if (rawOp && !op) return shellPlan(script, opts);
        if (i < segments.length - 1 && !op) return shellPlan(script, opts);
        if (i === segments.length - 1 && op && op !== ';') return shellPlan(script, opts);

        if (isShellBuiltinName(seg.bin)) {
            if (op) commands.push({ argv: [seg.bin, ...seg.args], op });
            else commands.push({ argv: [seg.bin, ...seg.args] });
            continue;
        }

        const argv = seg.bin === 'node' ? nodeCommandArgv(seg.args, opts.exePath) : [seg.bin, ...seg.args];
        if (op) commands.push({ argv, op });
        else commands.push({ argv });
    }

    return commands;
}

export function resolveLifecycleCommandArgv(argv: string[], resolveBin: (name: string) => string | null): string[] {
    const [bin, ...args] = argv;
    if (!bin || isPathLikeCommand(bin) || bin === 'sh' || bin === 'cmd' || bin === 'cmd.exe') return argv;
    if (isShellBuiltinName(bin)) return argv;
    const resolved = resolveBin(bin);
    return resolved ? [resolved, ...args] : argv;
}

export async function runLifecyclePlan(
    commands: LifecycleCommand[],
    spawn: LifecycleSpawn,
    session?: ShellSession,
    applyOpts?: BuiltinApplyOptions,
): Promise<number> {
    const sess: ShellSession = session ?? { cwd: '.', env: Object.create(null) as Record<string, string> };
    let code = 0;
    for (let i = 0; i < commands.length; i++) {
        const command = commands[i];
        if (!command) continue;

        if (i > 0) {
            const previousOp = commands[i - 1]?.op;
            const shouldRun = previousOp === ';' ||
                (previousOp === '&&' && code === 0) ||
                (previousOp === '||' && code !== 0);
            if (!shouldRun) continue;
        }

        const applied = applyShellBuiltin(command.argv, sess, applyOpts);
        code = applied !== null ? applied : await spawn(command, sess);
        sess.status = code;
        if (sess.exitCode !== undefined) return sess.exitCode;
    }
    return code;
}
