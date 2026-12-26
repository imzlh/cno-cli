import NameManager from '../../cts/deps/sucrase/src/NameManager';
import { parse } from '../../cts/deps/sucrase/src/parser';
import { IdentifierRole, type Token } from '../../cts/deps/sucrase/src/parser/tokenizer';
import { TokenType } from '../../cts/deps/sucrase/src/parser/tokenizer/types';
import type { ConfigOptions } from '../../cts/src/types';
import { joinPaths } from '../../cts/src/utils/path';
import { CliCommandError } from '../command-error';
import { flagsToConfig, projectConfig } from '../config';
import { publishChannel, CHANNEL_MAIN_SCRIPT } from '../channels';
import { entryUrl, sourceExtension } from '../utils';
import type { Args } from '../../cno/src/utils/args';
import { applyLocationFlag, effectiveRuntimeFlags, openKernelRuntime, type KernelContext, type KernelRuntime } from '../kernel';
import { createBunEntryHandler } from './bun-entry';

const os = import.meta.use('os');

interface EvalOpts {
    code: string;
    flags: Record<string, string | boolean>;
    kernel: KernelContext;
    rawArgs: Args;
    config?: Partial<ConfigOptions>;
}

function isStaticDefault(source: string, tokens: Token[], ranges: Map<number, number>, start: number, end: number): boolean {
    while (start < end) {
        const last = tokens[end - 1];
        if (last.isType || last.type === TokenType.nonNullAssertion) end--;
        else if (ranges.get(start) === end && tokens[start].type !== TokenType._class) return true;
        else if (tokens[start].type === TokenType.parenL && last.type === TokenType.parenR) {
            start++;
            end--;
        } else break;
    }
    const type = tokens[start].type;
    if (type === TokenType.name) {
        if (source.slice(tokens[start].start, tokens[start].end) === 'async') start++;
        if (source.slice(tokens[start].start, tokens[start].end) === 'function') {
            start++;
            if (tokens[start].type === TokenType.star) start++;
        }
        return ranges.get(start) === end;
    }
    if (type === TokenType.backQuote) return end === start + 3;
    return end === start + 1 && (type === TokenType.num || type === TokenType.bigint || type === TokenType.string ||
        type === TokenType._true || type === TokenType._false || type === TokenType._null);
}

function bunPrintSource(source: string, ext: string): { code: string; binding: string } {
    const jsx = ext === 'tsx' || ext === 'jsx';
    const typescript = ['ts', 'tsx', 'mts', 'cts'].includes(ext);
    let file = parse(source, jsx, typescript, false);
    if (typescript && source.includes('export')) {
        let rewritten = '';
        let start = 0;
        for (let index = 0; index < file.tokens.length; index++) {
            const token = file.tokens[index];
            if (token.isType || token.type !== TokenType._export || file.tokens[index + 1]?.type !== TokenType.eq) continue;
            rewritten += source.slice(start, token.start) + 'module.exports';
            start = token.end;
        }
        if (start) {
            source = rewritten + source.slice(start);
            file = parse(source, jsx, typescript, false);
        }
    }
    const { tokens, scopes, classes, expressionOwners } = file;
    const names = new NameManager(source, tokens);
    const binding = names.findFreeName('__bunEvalResult');
    const saved = names.findFreeName('__bunEvalPrevious');
    const expressions = new Map<number, number>();
    const skip = new Map<number, number>();
    const controls = new Map<number, number>();
    const blockStartsByEnd = new Map<number, number>();
    const resetBlocks = new Map<number, number>();
    const endings = new Map<number, string>();
    for (const scope of scopes) {
        const { startTokenIndex: start, endTokenIndex: end } = scope;
        if (end === tokens.length) continue;
        const previous = tokens[start - 1]?.type;
        if (scope.isFunctionScope) {
            skip.set(start, end);
        } else if (previous === TokenType._finally) {
            resetBlocks.set(start, start);
            endings.set(end - 1, ';' + binding + ' = ' + saved + ';');
        } else if (tokens[start].type === TokenType._for) {
            controls.set(start, end);
        } else {
            if (tokens[start].type === TokenType.braceL) blockStartsByEnd.set(end, start);
            if (previous === TokenType._try || previous === TokenType._catch) {
                const body = blockStartsByEnd.get(end);
                if (body !== undefined) resetBlocks.set(start, body);
            }
        }
    }
    for (const declaration of classes) skip.set(declaration.statementStartToken, declaration.statementEndToken);
    for (const owner of expressionOwners) {
        if (owner.kind === 'expression-statement') expressions.set(owner.startToken, owner.endToken);
        else if (owner.kind === 'variable-initializer' || owner.kind === 'switch-case') {
            skip.set(owner.statementStartToken, owner.statementEndToken);
        } else if (owner.bodyStartToken !== undefined) {
            controls.set(owner.statementStartToken, owner.statementEndToken);
            if (owner.kind === 'do-test') skip.set(owner.startToken, owner.endToken);
            else skip.set(owner.statementStartToken + 1, owner.bodyStartToken);
        } else skip.set(owner.startToken, owner.endToken);
    }

    let code = '';
    let offset = 0;
    for (let index = 0; index < tokens.length; index++) {
        const ending = endings.get(index);
        if (ending !== undefined) {
            const last = tokens[index - 1].end;
            code += source.slice(offset, last) + ending;
            offset = last;
        }
        const start = tokens[index].start;
        while (tokens[index].type === TokenType.name && tokens[index].identifierRole === IdentifierRole.Access &&
            tokens[index + 1]?.type === TokenType.colon) {
            index += 2;
        }
        const token = tokens[index];
        let end = expressions.get(index);
        if (token.isType && end === undefined) continue;
        const controlEnd = controls.get(index);
        if (controlEnd !== undefined) {
            code += source.slice(offset, start) + '{' + binding + ' = void 0; ';
            offset = start;
            endings.set(controlEnd, '}' + (endings.get(controlEnd) ?? ''));
            continue;
        }
        const body = resetBlocks.get(index);
        if (body !== undefined) {
            const open = tokens[body].end;
            code += source.slice(offset, open);
            if (tokens[index - 1].type === TokenType._finally) code += 'const ' + saved + ' = ' + binding + '; ';
            code += binding + ' = void 0; ';
            offset = open;
            index = body;
            continue;
        }
        if (end === undefined) {
            const stop = skip.get(index) ?? (token.type === TokenType.eq ? token.rhsEndIndex : undefined);
            if (stop != null) {
                index = stop - 1;
                continue;
            }
            if (token.type === TokenType._export && tokens[index + 1]?.type === TokenType._default &&
                token.rhsEndIndex !== null) {
                const first = tokens[index + 2];
                if (first.isType || first.type === TokenType._function || first.type === TokenType._class ||
                    first.type === TokenType.at || tokens[index + 3]?.type === TokenType._function) continue;
                index += 2;
                end = token.rhsEndIndex;
                if (tokens[end - 1].type === TokenType.semi) end--;
                if (code && isStaticDefault(source, tokens, skip, index, end)) {
                    index = end - 1;
                    continue;
                }
            } else {
                if (token.type !== TokenType.name || token.identifierRole !== IdentifierRole.Access ||
                    tokens[index - 1]?.type === TokenType.eq) continue;
                end = index + 1;
            }
        }
        const expressionStart = tokens[index].start;
        const last = tokens[end - 1].end;
        const expression = source.slice(expressionStart, last);
        if (index === 0 && /^(?:"use (?:strict|asm)"|'use (?:strict|asm)')$/.test(expression)) continue;
        code += source.slice(offset, expressionStart) + binding + ' = (' + expression + ')';
        offset = last;
        index = end - 1;
    }
    return { code: code + source.slice(offset) + '\n;export var ' + binding + ';', binding };
}

export async function runEval(opts: EvalOpts): Promise<void> {
    const flags = effectiveRuntimeFlags(opts.kernel, opts.flags);
    const cwd      = os.cwd;
    const ext      = sourceExtension(flags.ext) ?? (opts.config?.bun ? 'tsx' : 'ts');
    const evalPath = joinPaths(cwd, opts.config?.bun ? '[eval]' : `<eval>.${ext}`);
    const url = entryUrl(evalPath);

    applyLocationFlag(flags);

    const cfg: Partial<ConfigOptions> = {
        ...projectConfig(cwd, flags, opts.config),
        ...opts.kernel.config,
        ...flagsToConfig(flags),
    };
    cfg.ignoreScripts = true;

    let session: KernelRuntime | undefined;
    try {
        session = await openKernelRuntime(opts.kernel, evalPath, cfg, cwd);
        const { runtime, resolver } = session.application;
        publishChannel(CHANNEL_MAIN_SCRIPT, url);
        const handleEntry = cfg.bun ? createBunEntryHandler() : undefined;
        await session.initialize(opts.rawArgs);

        const capture = flags.print === true && opts.config?.bun ? bunPrintSource(opts.code, ext) : undefined;
        const code = capture?.code ?? (flags.print === true ? `console.log(await (${opts.code}))` : opts.code);
        const namespace = await runtime.evaluateSourceEntry(code, url, { lang: ext, localPath: evalPath });
        if (!handleEntry?.(namespace) && capture) console.log(await namespace[capture.binding]);
        resolver.flushLock();
    } catch (e) {
        if (e instanceof CliCommandError) throw e;
        throw new CliCommandError(e, '<eval>');
    } finally {
        // A completed eval must not remain alive solely for the inspector pipe.
        session?.finish();
    }
}
