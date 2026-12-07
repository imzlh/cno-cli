import type { ModuleResolver } from '../../cts/src/resolve';
import {
    planLifecycleScript,
    resolveLifecycleCommandArgv,
    runLifecyclePlan,
    type LifecycleCommand,
} from './lifecycle-plan';
import type { ShellSession } from '../tasks/shell-session';
import type { LifecycleScriptEntry, RuntimeConfig } from '../../cts/src/types';
import { errMsg } from '../../cts/src/utils/misc';
import { dirname, joinPaths, pathRoot, toPosixPath } from '../../cts/src/utils/path';
import { isWindows } from '../../cts/src/utils/platform';
import type { PrecacheProgress } from '../../cts/src/utils/progress';
import { log } from '../../cts/src/utils/log';

const os = import.meta.use('os');
const fs = import.meta.use('fs');
const asyncfs = import.meta.use('asyncfs');
const engine = import.meta.use('engine');
const process = import.meta.use('process');
const console = import.meta.use('console');
const algorithm = import.meta.use('algorithm');
const { signals } = import.meta.use('signals');
import.meta.use('streams');

const STDERR_CAP = 8 * 1024;

function removeNodeShim(dir: string): void {
    try { fs.unlink(joinPaths(dir, isWindows ? 'node.exe' : 'node')); } catch {}
    try {
        fs.rmdir(dir);
    } catch (error) {
        log.warn('lifecycle', () => `node PATH shim cleanup failed: ${errMsg(error)}`);
    }
}

async function createNodeShim(): Promise<string | null> {
    let dir: string | undefined;
    try {
        dir = toPosixPath(await asyncfs.makeTempDir(joinPaths(toPosixPath(os.tmpDir), 'cno-lifecycle-XXXXXX')));
        const link = joinPaths(dir, isWindows ? 'node.exe' : 'node');
        fs.symlink(os.exePath, link, isWindows ? 'file' : undefined);
        return dir;
    } catch (error) {
        if (dir) removeNodeShim(dir);
        log.warn('lifecycle', () => `node PATH shim failed: ${errMsg(error)}`);
        return null;
    }
}

function newSession(entry: LifecycleScriptEntry, cacheDir: string): ShellSession {
    const env: Record<string, string> = Object.assign(Object.create(null), os.environ());
    for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'cts_cache_dir') delete env[key];
    }
    env.CTS_CACHE_DIR = cacheDir;
    env.npm_lifecycle_event = entry.lifecycle;
    env.npm_lifecycle_script = entry.script;
    env.npm_package_name = entry.name;
    env.npm_package_version = entry.version;
    env.npm_package_json = joinPaths(entry.dir, 'package.json');
    return { cwd: toPosixPath(entry.dir), env };
}

function commandEnv(session: ShellSession, shimDir: string | null): Record<string, string> {
    // The session is complete: re-merging the process environment would undo unset.
    const env: Record<string, string> = Object.assign(Object.create(null), session.env);
    const key = isWindows ? Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'Path' : 'PATH';
    const paths: string[] = shimDir ? [shimDir] : [];
    let dir = session.cwd;
    const root = pathRoot(dir);
    while (true) {
        paths.push(joinPaths(dir, 'node_modules', '.bin'));
        if (dir === root) break;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    if (env[key]) paths.push(env[key]);
    env[key] = paths.join(isWindows ? ';' : ':');
    env.npm_node_execpath ??= os.exePath;
    env.npm_execpath ??= os.exePath;
    return env;
}

async function drainPipe(pipe: CModuleProcess.Pipe | null, capture = false): Promise<string> {
    if (!pipe) return '';
    const buffer = new Uint8Array(64 * 1024);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const length = await pipe.read(buffer);
            if (length === 0) break;
            if (!capture || total >= STDERR_CAP) continue;
            const take = Math.min(length, STDERR_CAP - total);
            chunks.push(buffer.slice(0, take));
            total += take;
        }
    } finally {
        pipe.close();
    }
    if (total === 0) return '';
    const bytes = algorithm.bytesConcat(chunks);
    return engine.decodeString(bytes).replace(/\s+$/, '');
}

function commandDiagnostic(argv: string[], code: number, stderr: string): string {
    const command = argv.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
    const detail = stderr.length > 2000 ? `…${stderr.slice(-2000)}` : stderr;
    return `command: ${command} (exit ${code})${detail ? `\n${detail}` : ''}`;
}

async function spawnCommand(
    resolver: ModuleResolver,
    command: LifecycleCommand,
    session: ShellSession,
    shimDir: string | null,
): Promise<{ code: number; diag?: string }> {
    const argv = resolveLifecycleCommandArgv(command.argv, (name) => resolver.resolveBin(name, session.cwd));
    log.debug('lifecycle', () => `spawn cwd=${session.cwd}: ${argv.join(' ')}`);
    let child: CModuleProcess.ChildProcess;
    try {
        child = process.spawn(argv, {
            cwd: session.cwd,
            stdin: 'inherit',
            stdout: 'pipe',
            stderr: 'pipe',
            env: commandEnv(session, shimDir),
        });
    } catch (error) {
        const nativeError = error as { code?: unknown; errno?: unknown };
        const code = nativeError.code ?? nativeError.errno;
        if (code === 'ENOENT' || code === -2 || /ENOENT/i.test(errMsg(error))) {
            return { code: 127, diag: commandDiagnostic(argv, 127, `ENOENT: ${errMsg(error)}`) };
        }
        throw error;
    }
    const exited = child.wait();
    const stdout = drainPipe(child.stdout);
    const stderr = drainPipe(child.stderr, true);
    try {
        const [info, , output] = await Promise.all([exited, stdout, stderr]);
        const code = info.term_signal === null ? info.exit_status : 128 + info.term_signal;
        return code === 0 ? { code } : { code, diag: commandDiagnostic(argv, code, output) };
    } catch (error) {
        child.stdout?.close();
        child.stderr?.close();
        try { child.kill(signals.SIGKILL); } catch {}
        await Promise.allSettled([exited, stdout, stderr]);
        throw error;
    }
}

export async function runInstallScripts(
    resolver: ModuleResolver,
    config: RuntimeConfig,
    progress: PrecacheProgress | null = null,
): Promise<readonly string[]> {
    const scripts = resolver.drainLifecycleScripts();
    if (scripts.length === 0) return [];
    const failures: string[] = [];
    const shimDir = await createNodeShim();
    try {
        for (const entry of scripts) {
            const { name, version, lifecycle, script } = entry;
            log.debug('lifecycle', () => `${lifecycle} ${name}@${version}: ${script}`);
            if (!config.silent) {
                progress?.clearForOutput();
                console.log(`  ${lifecycle}: ${name}@${version}`);
            }
            let failure: string | undefined;
            try {
                const session = newSession(entry, config.cacheDir);
                const plan = planLifecycleScript(script, {
                    exePath: os.exePath,
                    shell: isWindows ? 'cmd.exe' : 'sh',
                    shellArg: isWindows ? '/c' : '-c',
                }, session.env);
                let lastDiag: string | undefined;
                const code = await runLifecyclePlan(plan, async (command, currentSession) => {
                    const result = await spawnCommand(resolver, command, currentSession, shimDir);
                    if (result.code !== 0) lastDiag = result.diag;
                    return result.code;
                }, session);
                if (code !== 0) {
                    failure = `${lifecycle} ${name}@${version} exited with code ${code}${lastDiag ? ` — ${lastDiag}` : ''}`;
                }
            } catch (error) {
                failure = `${lifecycle} ${name}@${version} failed: ${errMsg(error)}`;
            }
            if (failure) {
                progress?.clearForOutput();
                log.warn('lifecycle', () => failure!);
                if (!config.silent) console.error(`  ✗ ${failure}`);
                failures.push(failure);
            }
        }
        if (failures.length) {
            progress?.clearForOutput();
            throw new Error(failures.length === 1 ? failures[0]
                : `${failures.length} lifecycle script(s) failed:\n${failures.map((failure) => `  - ${failure}`).join('\n')}`);
        }
        return [...new Set(scripts.map(({ dir }) => toPosixPath(dir)))];
    } finally {
        if (shimDir) removeNodeShim(shimDir);
    }
}
