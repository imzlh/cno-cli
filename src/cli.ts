import { SUBCOMMANDS, normalizeArgs, type NormalizedArgs, type Args, type Subcommand as CnoSubcommand } from '../cno/src/utils/args';

const os = import.meta.use('os');

export type Subcommand = CnoSubcommand | null;
export type Flags = Record<string, string | boolean>;
export type BunSubcommand = typeof BUN_RUNTIME_COMMANDS[number] | 'x' | 'exec' | 'install';

export interface ParsedOption {
    name: string;
    value: string | boolean;
    /** Original spelling, including a separate value when present. */
    tokens: string[];
}

export interface OptionDefinition {
    readonly name: string;
    readonly value: 'none' | 'required' | 'optional' | 'inspect';
    readonly aliases: readonly string[];
    readonly consumer: 'kernel' | 'runtime' | 'command' | 'noop';
    readonly prefix: boolean;
    readonly commands: readonly CnoSubcommand[];
    readonly bunCommands?: readonly BunSubcommand[];
    readonly bunAliases?: readonly string[];
}

export interface ParsedCli {
    cmd: Subcommand;
    bunCommand?: BunSubcommand;
    bunImplicitRun?: boolean;
    positional: string[];
    /** Command configuration only. Kernel-only options never enter this map. */
    flags: Flags;
    kernelOptions: ParsedOption[];
    commandOptions: ParsedOption[];
    rawArgs: NormalizedArgs;
    readonly kernelArgs: string[];
    readonly commandArgs: string[];
    readonly scriptArgs: string[];
}

const RUNTIMES: readonly CnoSubcommand[] = ['run', 'serve', 'eval', 'test', 'cache', 'pack', 'repl'];
const PROGRAMS: readonly CnoSubcommand[] = ['run', 'serve', 'test'];
const BUN_RUNTIME_COMMANDS = ['run', 'eval', 'test', 'cache', 'pack', 'repl'] as const;
const BUN_COMMANDS: readonly BunSubcommand[] = [...BUN_RUNTIME_COMMANDS, 'x', 'exec', 'install'];
const registry = new Map<string, OptionDefinition>();
const aliases = new Map<string, OptionDefinition>();
const bunAliases = new Map<string, OptionDefinition>();

function define(names: string[], options: Partial<Omit<OptionDefinition, 'name'>>): void {
    for (const name of names) {
        const definition: OptionDefinition = {
            name, value: 'none', aliases: [], consumer: 'command', prefix: false, commands: [], ...options,
        };
        registry.set(name, definition);
        options.aliases?.forEach(alias => aliases.set(alias, definition));
        options.bunAliases?.forEach(alias => bunAliases.set(alias, definition));
    }
}

define(['inspect', 'inspect-brk', 'inspect-wait'], { value: 'inspect', consumer: 'kernel', prefix: true });
define(['require', 'import'], { value: 'required', consumer: 'kernel', prefix: true });
define(['loader'], { value: 'required', consumer: 'kernel', prefix: true, bunCommands: BUN_RUNTIME_COMMANDS, bunAliases: ['-l'] });
define(['conditions'], { value: 'required', consumer: 'kernel', prefix: true, aliases: ['-C'] });
define(['memory-limit', 'max-stack-size', 'max-old-space-size'], { value: 'required', consumer: 'kernel', prefix: true });
define(['v8-flags'], { value: 'optional', consumer: 'kernel', prefix: true });
define(['cache-dir'], { value: 'required', consumer: 'runtime', prefix: true, commands: [...RUNTIMES, 'setup', 'exec'] });
define(['lock-dir'], { value: 'required', consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['frozen', 'disable-cache', 'cached-only', 'no-http', 'no-jsr', 'no-node', 'no-oxc'], { consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['no-lock'], { consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test', 'pack', 'repl'] });
define(['polyfill'], { value: 'required', consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test'] });
define(['ext'], { value: 'required', consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test', 'pack'] });
define(['location'], { value: 'required', consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test'] });
define(['env', 'env-file'], {
    value: 'required', consumer: 'runtime', prefix: true, commands: [...PROGRAMS, 'eval', 'task'], bunCommands: BUN_COMMANDS,
});
define(['preload'], {
    value: 'required', consumer: 'runtime', prefix: true, commands: [...PROGRAMS, 'eval'],
    bunCommands: BUN_RUNTIME_COMMANDS, bunAliases: ['-r', '--require', '--import'],
});
define(['precache'], { consumer: 'runtime', prefix: true, commands: PROGRAMS });
define(['reload'], { consumer: 'runtime', prefix: true, commands: PROGRAMS, aliases: ['-r'] });
define(['system-proxy', 'skip-cert-verify'], { consumer: 'runtime', prefix: true, commands: SUBCOMMANDS });
define(['silent'], { consumer: 'runtime', prefix: true, commands: SUBCOMMANDS, aliases: ['-q'] });
define(['help'], { prefix: true, commands: SUBCOMMANDS, aliases: ['-h'] });
define(['version'], { prefix: true, commands: SUBCOMMANDS, aliases: ['-v'] });
define(['port'], { value: 'required', commands: ['serve'], bunCommands: ['run', 'eval', 'test', 'repl'] });
define(['host', 'key', 'unix'], { value: 'required', commands: ['serve'] });
define(['concurrency'], { value: 'required', commands: ['test'] });
define(['filter'], { value: 'required', commands: ['test'], bunAliases: ['-t', '--test-name-pattern'] });
define(['exclude', 'ignore', 'timeout'], { value: 'required', commands: ['test'] });
define(['jobs'], { value: 'required', commands: ['test'], aliases: ['-j'] });
// Bare --shuffle and --parallel must not consume the next test path.
define(['shuffle', 'parallel', 'fail-fast', 'no-run'], { commands: ['test'] });
define(['permit-no-files'], { commands: ['test'], bunAliases: ['--pass-with-no-tests'] });
define(['out'], { value: 'optional', commands: ['pack'], aliases: ['-o'] });
define(['cwd'], { value: 'required', commands: ['task', 'run'], bunCommands: BUN_COMMANDS });
define(['eval'], { value: 'optional', commands: ['task', 'eval'] });
define(['print'], { commands: ['eval'], aliases: ['-p'] });
define(['npm-mode'], { value: 'required', commands: ['cache'] });
define(['ignore-scripts'], { commands: ['cache'], bunCommands: ['cache', 'install', 'x'] });
define(['polyfill-revision'], { value: 'required', commands: ['setup'] });
define(['allow-all'], { consumer: 'noop', prefix: true, commands: SUBCOMMANDS, aliases: ['-A'] });
define([
    'allow-net', 'allow-read', 'allow-write', 'allow-env', 'allow-run', 'allow-ffi', 'allow-sys', 'allow-import',
    'deny-net', 'deny-read', 'deny-write', 'deny-env', 'deny-run', 'deny-ffi', 'deny-sys', 'deny-import', 'no-prompt',
    'unstable', 'unstable-bare-node-builtins', 'unstable-byonm', 'unstable-sloppy-imports', 'unstable-workspaces', 'unstable-detect-cjs',
    'check', 'no-check', 'doc', 'trace-ops', 'quiet', 'no-config', 'no-remote', 'lock-write', 'no-npm', 'no-warnings',
], { consumer: 'noop', prefix: true, commands: SUBCOMMANDS });
define(['cert', 'lock', 'log-level', 'seed'], { value: 'required', consumer: 'noop', prefix: true, commands: SUBCOMMANDS });
define(['import-map', 'request-timeout', 'jsr-cache-ttl', 'jsx-pragma', 'jsx-fragment-pragma'],
    { value: 'required', consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['enable-inline-sourcemap'], { consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['config'], { value: 'required', prefix: true, commands: SUBCOMMANDS, bunAliases: ['-c'] });

define(['bun'], { prefix: true, commands: BUN_RUNTIME_COMMANDS, bunCommands: BUN_COMMANDS, bunAliases: ['-b'] });
define(['no-env-file', 'no-install'], { bunCommands: BUN_COMMANDS });
define(['install'], { value: 'required', bunCommands: BUN_RUNTIME_COMMANDS });
define(['i'], { bunCommands: BUN_RUNTIME_COMMANDS });
define(['if-present'], { bunCommands: ['run'] });
define(['shell'], { value: 'required', bunCommands: ['run', 'exec'] });
define(['package'], { value: 'required', bunCommands: ['x'] });
define(['production', 'dry-run', 'frozen-lockfile', 'offline', 'lockfile-only', 'no-save'], { bunCommands: ['install'] });
define(['registry'], { value: 'required', bunCommands: ['install', 'x'] });
define(['yes'], { consumer: 'noop', bunAliases: ['-y'], bunCommands: ['install', 'x'] });
define(['omit'], { value: 'required', bunCommands: ['install'] });
define(['define'], { value: 'required', bunCommands: BUN_RUNTIME_COMMANDS, bunAliases: ['-d'] });
define(['jsx-factory', 'jsx-fragment', 'jsx-import-source', 'jsx-runtime', 'tsconfig-override'],
    { value: 'required', bunCommands: BUN_RUNTIME_COMMANDS });
define(['console-depth'], { value: 'required', bunCommands: ['run', 'eval', 'test', 'repl'] });
define(['only', 'todo', 'globals', 'randomize', 'only-failures', 'bail', 'isolate'], { bunCommands: ['test'] });
define(['retry', 'path-ignore-patterns', 'rerun-each'], { value: 'required', bunCommands: ['test'] });

export const OPTION_REGISTRY: ReadonlyMap<string, OptionDefinition> = registry;
const subcommands = new Set<string>(SUBCOMMANDS);

function isNoopFamily(name: string): boolean {
    return name.startsWith('allow-') || name.startsWith('deny-') || name.startsWith('unstable-');
}

interface TokenizerOptions {
    nodeOptions?: boolean;
    bun?: boolean;
    command?: BunSubcommand;
}

function optionAlias(head: string, mode: TokenizerOptions): OptionDefinition | undefined {
    if (mode.nodeOptions && head === '-r') return registry.get('require');
    if (mode.bun) {
        if (head === '-p' && mode.command === 'x') return registry.get('package');
        if (head === '-p' && mode.command === 'install') return registry.get('production');
        return bunAliases.get(head) ?? aliases.get(head);
    }
    return aliases.get(head);
}

function optionHead(token: string, mode: TokenizerOptions) {
    const equals = token.indexOf('=');
    const head = equals < 0 ? token : token.slice(0, equals);
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    const long = head.startsWith('--');
    const alias = long ? mode.bun && bunAliases.get(head) : optionAlias(head, mode);
    if (alias) return { name: alias.name, definition: alias, inline };
    if (!long && head.length > 2) {
        const short = optionAlias(head.slice(0, 2), mode);
        if (short && short.value !== 'none') return { name: short.name, definition: short, inline: token.slice(2) };
    }
    const name = long ? head.slice(2) : head.length === 2 ? head.slice(1) : head;
    return { name, definition: registry.get(name), inline };
}

function canConsumeValue(token: string | undefined, mode: TokenizerOptions): token is string {
    if (token === undefined || token === '--') return false;
    if (!token.startsWith('-') || token === '-') return true;
    if (token.startsWith('--')) return false;
    const { name, definition } = optionHead(token, mode);
    return !definition && !isNoopFamily(name) && token !== '-e';
}

function isInspectAddress(token: string | undefined): token is string {
    return token !== undefined && /^(?:\d+|[A-Za-z0-9.-]+:\d+|\[[0-9A-Fa-f:.%]+\]:\d+)$/.test(token);
}

function readOption(tokens: string[], index: number, mode: TokenizerOptions, environment?: string): ParsedOption {
    const token = tokens[index]!;
    const { name, inline, definition } = optionHead(token, mode);
    if (environment === 'BUN_OPTIONS' && (!definition || name === 'eval' || name === 'print')) {
        throw new Error(`Unexpected option in BUN_OPTIONS: ${token}`);
    }
    const kind = definition?.value;
    if (inline !== undefined) {
        const numeric = mode.bun && (name === 'parallel' || name === 'bail');
        if (name === 'bun' || (mode.bun && kind === 'none' && !numeric && name !== 'shuffle' && name !== 'globals' &&
            (definition?.consumer !== 'noop' || name === 'no-config'))) {
            const prefix = environment ? environment + ': ' : '';
            throw new TypeError(`${prefix}The argument '--${name}' does not take a value`);
        }
        const value = !numeric && (kind === 'none' || kind === 'inspect') && (inline === 'true' || inline === 'false')
            ? inline === 'true' : inline;
        return { name, value, tokens: [token] };
    }
    const next = tokens[index + 1];
    if ((kind === 'inspect' && isInspectAddress(next)) ||
        ((kind === 'required' || kind === 'optional') && canConsumeValue(next, mode))) {
        return { name, value: next!, tokens: [token, next!] };
    }
    return { name, value: true, tokens: [token] };
}

/** Tokenize an already isolated option region, preserving every occurrence. */
export function tokenizeOptions(tokens: string[], mode: TokenizerOptions = {}): ParsedOption[] {
    const options: ParsedOption[] = [];
    const environment = mode.nodeOptions ? 'NODE_OPTIONS' : mode.bun ? 'BUN_OPTIONS' : undefined;
    for (let i = 0; i < tokens.length;) {
        const token = tokens[i]!;
        if (environment && (!token.startsWith('-') || token === '-' || token === '--')) {
            throw new Error(`Unexpected argument in ${environment}: ${token}`);
        }
        if (token === '--') break;
        const option = readOption(tokens, i, mode, environment);
        options.push(option);
        i += option.tokens.length;
    }
    return options;
}

/** NODE_OPTIONS uses whitespace and double quotes, not shell expansion. */
export function splitNodeOptions(value: string | undefined): string[] {
    if (!value) return [];
    const tokens: string[] = [];
    let token = '', quoted = false, started = false;
    for (let i = 0; i < value.length; i++) {
        const char = value[i]!;
        if (char === '"') { quoted = !quoted; started = true; continue; }
        if (quoted && char === '\\') {
            if (++i === value.length) throw new Error('invalid value for NODE_OPTIONS (invalid escape)');
            token += value[i];
            continue;
        }
        if (!quoted && /\s/.test(char)) {
            if (started) tokens.push(token);
            token = ''; started = false;
            continue;
        }
        token += char; started = true;
    }
    if (quoted) throw new Error('invalid value for NODE_OPTIONS (unterminated string)');
    if (started) tokens.push(token);
    return tokens;
}

/** Environment options use the same grammar, restricted to runtime startup. */
export function parseNodeOptions(value: string | undefined): ParsedOption[] {
    const options = tokenizeOptions(splitNodeOptions(value), { nodeOptions: true });
    for (const option of options) {
        if (registry.get(option.name)?.consumer !== 'kernel' && option.name !== 'no-warnings') {
            throw new Error(`Unknown option in NODE_OPTIONS: ${option.tokens[0]}`);
        }
    }
    const missing = missingOptionValues(options);
    if (missing.length) throw new Error(`Missing value for --${missing[0]} in NODE_OPTIONS`);
    return options;
}

function parseBunOptions(value: string, command: BunSubcommand): ParsedOption[] {
    const tokens: string[] = [];
    for (let index = 0; index < value.length;) {
        if (/\s/.test(value[index])) { index++; continue; }
        const literal = value.startsWith('--', index);
        let word = '', quote = '';
        while (index < value.length) {
            const char = value[index++];
            if (!quote && /\s/.test(char)) break;
            if (literal) word += char;
            else if (char === '\\') word += value[index++] ?? '';
            else if (char === quote) quote = '';
            else if (!quote && (char === '"' || char === "'")) quote = char;
            else word += char;
        }
        tokens.push(word);
    }
    const options = tokenizeOptions(tokens, { bun: true, command });
    const missing = missingOptionValues(options);
    if (missing.length) throw new Error(`Missing value for --${missing[0]} in BUN_OPTIONS`);
    return options.filter(option => commandAllows(option.name, 'bun', command));
}

/** Repeated values stay ordered, even across aliases and option regions. */
export function optionValues(options: readonly ParsedOption[], names: readonly string[]): string[] {
    const values: string[] = [];
    for (const { name, value } of options) {
        if (typeof value === 'string' && names.includes(name)) values.push(value);
    }
    return values;
}

export function flagsFromOptions(options: readonly ParsedOption[]): Flags {
    const flags: Flags = {};
    let conditions: string[] | null = null;
    for (const option of options) {
        if (option.name === 'conditions') {
            if (typeof option.value === 'string') (conditions ??= []).push(option.value);
            else conditions = null;
        }
        Object.defineProperty(flags, option.name, { value: option.value, enumerable: true, configurable: true, writable: true });
    }
    if (conditions && conditions.length > 1) flags.conditions = conditions.join(',');
    return flags;
}

function commandAllows(name: string, command: CnoSubcommand, bun?: BunSubcommand): boolean {
    const definition = registry.get(name);
    if (!definition) return isNoopFamily(name);
    if (bun && definition.bunCommands) return definition.bunCommands.includes(bun);
    const owner = bun === 'x' || bun === 'exec' ? 'run' : bun === 'install' ? 'cache' : bun ?? command;
    return definition.consumer === 'kernel' || definition.commands.includes(owner);
}

export function commandOptionTokensFor(cli: Pick<ParsedCli, 'commandOptions'>, command: CnoSubcommand): string[] {
    const tokens: string[] = [];
    for (const option of cli.commandOptions) {
        const definition = registry.get(option.name);
        if (definition?.consumer === 'kernel') continue;
        if (definition?.commands.includes(command) ?? isNoopFamily(option.name)) tokens.push(...option.tokens);
    }
    return tokens;
}

function bunRuntimeCommand(command: Subcommand): command is typeof BUN_RUNTIME_COMMANDS[number] {
    return BUN_RUNTIME_COMMANDS.some(name => name === command);
}

function nestedBunCommand(token: string): token is 'run' | 'test' | 'eval' | 'x' | 'exec' | 'repl' | 'install' {
    return token === 'run' || token === 'test' || token === 'eval' || token === 'x' || token === 'exec' || token === 'repl' || token === 'install';
}

/** The command token establishes ownership; an entry establishes passthrough. */
export function parseArgv(argv: string[], readEnv?: (name: string) => string | undefined): ParsedCli {
    let cmd: Subcommand = null;
    let bunCommand: BunSubcommand | undefined;
    let bunImplicitRun = false;
    let bunPrefix = false;
    let commandDecided = false;
    let optionsEnded = false;
    let evalToken: Args['evalToken'];
    const positional: string[] = [];
    const kernelOptions: ParsedOption[] = [];
    let commandOptions: ParsedOption[] = [];
    let print = false;

    const stopsAtEntry = (): boolean => {
        const action = bunCommand ?? cmd;
        return action === null || action === 'run' || action === 'serve' || action === 'exec' ||
            action === 'task' || action === 'eval' || action === 'x';
    };
    for (let index = 0; index < argv.length;) {
        const token = argv[index]!;
        const bun = bunPrefix || cmd === 'bun' || bunCommand !== undefined;
        if (!optionsEnded && token === '--') {
            if (bun) {
                optionsEnded = true;
                index++;
                continue;
            }
            if (cmd === 'test') positional.push('--');
            positional.push(...argv.slice(index + 1));
            break;
        }
        if (!commandDecided && !bunPrefix && ['-h', '--help', '-v', '--version'].includes(token)) {
            cmd = token === '-h' || token === '--help' ? 'help' : 'version';
            commandDecided = true;
            index++;
            continue;
        }
        const bunEval = bun && (bunCommand === undefined || bunCommand === 'run' || evalToken !== undefined);
        const evalMatch = optionsEnded ? null : bunEval ? /^(--eval|--print)(?:=|$)|^(-pe$|-e|-p)/.exec(token)
            : !commandDecided ? /^(-e|-p|-pe|-ep|--eval|--print)(?:=|$)/.exec(token) : null;
        if (evalMatch) {
            const flag = (evalMatch[1] ?? evalMatch[2]) as NonNullable<Args['evalToken']>['flag'];
            const suffix = token.slice(flag.length);
            evalToken = { flag, inline: suffix.startsWith('=') };
            const printing = flag === '-p' || flag === '--print' || flag === '-pe' || flag === '-ep';
            const source = suffix ? suffix.replace(/^=/, '') : argv[++index];
            if (source === undefined && bunEval) throw new Error(`A value is required for '${flag}'`);
            if (source !== undefined && (!print || printing)) positional[0] = source;
            print ||= printing;
            if (bunEval) {
                bunCommand = 'eval';
                commandDecided = true;
                index++;
                continue;
            }
            cmd = 'eval';
            positional.push(...argv.slice(index + 1));
            break;
        }
        if (!optionsEnded && token.startsWith('-') && token !== '-') {
            const option = readOption(argv, index, { bun, command: bunCommand });
            if (option.name === 'bun' && option.value === true) {
                if (!commandDecided) bunPrefix = true;
                else if (bunRuntimeCommand(cmd)) bunCommand = cmd;
            }
            (commandDecided || bun ? commandOptions : kernelOptions).push(option);
            index += option.tokens.length;
            continue;
        }
        if (!commandDecided) {
            commandDecided = true;
            if (!optionsEnded && subcommands.has(token)) {
                cmd = token as CnoSubcommand;
                if (cmd === 'bunx') bunCommand = 'x';
                else if (bunPrefix && bunRuntimeCommand(cmd)) bunCommand = cmd;
                index++;
                continue;
            }
        } else if (cmd === 'bun' && bunCommand === undefined) {
            if (token === 'help') break;
            if (token === 'i' || token === 'ci' || nestedBunCommand(token)) {
                bunCommand = token === 'i' || token === 'ci' ? 'install' : token;
                if (token === 'ci') commandOptions.push({ name: 'frozen-lockfile', value: true, tokens: [] });
                index++;
                continue;
            }
            bunCommand = 'run';
            bunImplicitRun = true;
        }
        if (stopsAtEntry()) {
            positional.push(token);
            const separator = bun && bunCommand !== 'x' && bunCommand !== 'exec' && argv[index + 1] === '--';
            positional.push(...argv.slice(index + (separator ? 2 : 1)));
            break;
        }
        positional.push(token);
        index++;
    }
    const bunHelp = cmd === 'bun' && bunCommand === undefined;
    if (bunHelp) {
        bunCommand = 'run';
        bunImplicitRun = true;
    }
    if (bunPrefix && cmd === null && !bunCommand) {
        bunCommand = 'run';
        bunImplicitRun = true;
    } else if (bunPrefix && bunRuntimeCommand(cmd) && !bunCommand) bunCommand = cmd;
    if (bunCommand && readEnv && !bunHelp && !commandOptions.some(option => option.name === 'help' || option.name === 'version')) {
        const defaults = readEnv('BUN_OPTIONS');
        if (defaults) commandOptions = parseBunOptions(defaults, bunCommand).concat(commandOptions);
    }
    const action = bunCommand === 'x' || bunCommand === 'exec' ? 'run' : bunCommand ?? cmd ?? 'run';
    const separator = !bunCommand && action === 'test' ? positional.indexOf('--') : -1;
    const scriptArgs = separator >= 0 ? positional.slice(separator + 1) : stopsAtEntry() ? positional.slice(1) : [];
    const rawArgs = normalizeArgs({
        binary: os.args[0], internalArgs: kernelOptions.flatMap(option => option.tokens),
        action, actionArgs: commandOptions.flatMap(option => option.tokens),
        entry: positional[0] ?? 'repl', args: scriptArgs, evalToken,
    });
    const flags = flagsFromOptions(commandOptions.filter(option => registry.get(option.name)?.consumer !== 'kernel'));
    if (bunHelp && !flags.version) flags.help = true;
    if (print) flags.print = true;
    return {
        cmd, bunCommand, bunImplicitRun, positional,
        flags,
        kernelOptions, commandOptions, rawArgs,
        get kernelArgs() { return this.rawArgs.kernelArgs; },
        get commandArgs() { return this.rawArgs.commandArgs; },
        get scriptArgs() { return this.rawArgs.scriptArgs; },
    };
}

function unknownOptionTokens(options: ParsedOption[], allowed: (name: string) => boolean): string[] {
    return [...new Set(options.filter(option => !allowed(option.name)).map(option => option.tokens[0]!.split('=')[0]!))];
}

export function unknownKernelFlags(cli: ParsedCli): string[] {
    return unknownOptionTokens(cli.kernelOptions, name => name === 'bun'
        ? cli.bunCommand !== undefined
        : registry.get(name)?.prefix === true || isNoopFamily(name));
}

export function unknownCommandFlags(cli: ParsedCli): string[] {
    return unknownOptionTokens(cli.commandOptions, name => commandAllows(name, cli.cmd ?? 'run', cli.bunCommand));
}

export function unknownFlags(cli: ParsedCli): string[] {
    return [...new Set([...unknownKernelFlags(cli), ...unknownCommandFlags(cli)])];
}

export function missingOptionValues(options: readonly ParsedOption[]): string[] {
    return [...new Set(options.filter(option => registry.get(option.name)?.value === 'required' &&
        (option.value === true || option.value === '')).map(option => option.name))];
}

/** Validate occurrences, so a later value cannot conceal an earlier omission. */
export function missingFlagValues(cli: ParsedCli): string[] {
    return missingOptionValues([...cli.kernelOptions, ...cli.commandOptions]);
}
