import { loadConfigFile } from '../../cts/src/config';
import type { ConfigOptions } from '../../cts/src/types';
import { joinPaths } from '../../cts/src/utils/path';
import { CliCommandError } from '../command-error';
import { flagsToConfig } from '../config';
import { publishChannel, CHANNEL_MAIN_SCRIPT } from '../channels';
import { entryUrl, sourceExtension } from '../utils';
import type { Args } from '../../cno/src/utils/args';
import { applyLocationFlag, effectiveRuntimeFlags, openKernelRuntime, type KernelContext, type KernelRuntime } from '../kernel';

const os = import.meta.use('os');

interface EvalOpts {
    code: string;
    flags: Record<string, string | boolean>;
    kernel: KernelContext;
    rawArgs: Args;
    config?: Partial<ConfigOptions>;
}

export async function runEval(opts: EvalOpts): Promise<void> {
    const flags = effectiveRuntimeFlags(opts.kernel, opts.flags);
    const cwd      = os.cwd;
    const ext      = sourceExtension(flags.ext) ?? 'ts';
    const format   = ext === 'cjs' || ext === 'cts' ? 'cjs' : 'esm';
    const evalPath = joinPaths(cwd, `<eval>.${ext}`);
    const fileCfg  = loadConfigFile(cwd);

    applyLocationFlag(flags);

    const cfg: Partial<ConfigOptions> = {
        ...fileCfg,
        ...opts.config,
        ...opts.kernel.config,
        ...flagsToConfig(flags),
    };
    cfg.ignoreScripts = true;

    let session: KernelRuntime | undefined;
    try {
        session = await openKernelRuntime(opts.kernel, evalPath, cfg, cwd);
        const { runtime } = session;
        await session.initialize(opts.rawArgs);

        publishChannel(CHANNEL_MAIN_SCRIPT, entryUrl(evalPath));
        const code = flags.print === true
            ? format === 'cjs' ? `console.log(${opts.code})` : `console.log(await (${opts.code}))`
            : opts.code;
        const mod = runtime.loadSourceEntry(code, evalPath, { main: true }, { lang: ext, format });
        // evalTracked: a self-require() of <eval> aborts the process otherwise.
        await runtime.compiler.evalTracked(mod);
        runtime.flushLock();
    } catch (e) {
        if (e instanceof CliCommandError) throw e;
        throw new CliCommandError(e, '<eval>');
    } finally {
        // A completed eval must not remain alive solely for the inspector pipe.
        session?.finish();
    }
}
