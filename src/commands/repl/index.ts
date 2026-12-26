import type { ConfigOptions } from '../../../cts/src/types';
import { cwd, joinPaths } from '../../../cts/src/utils/path';
import { uname } from '../../../cts/src/utils/platform';
import { installEventReceiver, PRIORITY_FALLBACK, EV } from '../../../cts/src/runtime/event-mux';
import { version } from '../../version';
import { CnoRepl } from './runner';
import { createReplTransform } from './transform';
import { HISTORY_DB_NAME, HISTORY_TEXT_NAME } from './history';
import { flagsToConfig, projectConfig } from '../../config';
import type { Args } from '../../../cno/src/utils/args';
import { applyLocationFlag, effectiveRuntimeFlags, openKernelRuntime, type KernelContext, type KernelRuntime } from '../../kernel';
import { readEnv } from '../../env';

const fs = import.meta.use('fs');

function homeDir(): string | null {
    const win = uname.sysname.includes('Windows');
    const v = readEnv(win ? 'USERPROFILE' : 'HOME');
    if (!v) return null;
    try {
        return fs.realpath(v);
    } catch {
        // HOME may not resolve (sandbox, missing dir); keep the raw path.
        return v;
    }
}
export async function runRepl(
    commandFlags: Record<string, string | boolean>,
    kernel: KernelContext,
    rawArgs: Args,
    config?: Partial<ConfigOptions>,
): Promise<void> {
    const flags = effectiveRuntimeFlags(kernel, commandFlags);
    let session: KernelRuntime | undefined;
    let repl: CnoRepl | null = null;
    let removeReplReceiver: (() => void) | null = null;

    try {
        applyLocationFlag(flags);
        const cwdPath = cwd();
        const cliCfg = flagsToConfig(flags);
        cliCfg.ignoreScripts = true;
        const project = projectConfig(cwdPath, flags, config);
        session = await openKernelRuntime(kernel, 'repl', { ...project, ...kernel.config, ...cliCfg }, cwdPath, { repl: true });
        await session.initialize(rawArgs);

        removeReplReceiver = installEventReceiver(
            'repl',
            (name) => name === EV.JOB_EXCEPTION,
            PRIORITY_FALLBACK,
        );

        const home = homeDir();
        const histPath = home ? joinPaths(home, HISTORY_DB_NAME) : undefined;
        const legacyText = home ? joinPaths(home, HISTORY_TEXT_NAME) : null;
        repl = new CnoRepl({
            transform: createReplTransform(session.application, cwdPath),
            banner: `cno REPL v${version}. ".help" for help, ".q" to quit.\n`,
            historyPath: histPath,
        });

        if (legacyText && fs.exists(legacyText)) {
            try {
                repl.history.migrateFromTextFile(legacyText);
            } catch { /* best-effort */ }
        }
        await repl.start();
    } finally {
        try {
            repl?.cleanup();
        } finally {
            removeReplReceiver?.();
            await session?.close();
        }
    }
}
