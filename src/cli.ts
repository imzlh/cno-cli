import { SUBCOMMANDS, normalizeArgs, type NormalizedArgs, type Args, type Subcommand as CnoSubcommand } from '../cno/src/utils/args';

const os = import.meta.use('os');

export type Subcommand = CnoSubcommand | null;
export type Flags = Record<string, string | boolean>;
export type BunSubcommand = 'run' | 'test' | 'eval' | 'x' | 'exec' | 'cache' | 'pack' | 'repl' | 'install';

export interface ParsedOption {
    name: string;
    value: string | boolean;
    /** Original spelling, including a separate value when present. */
    tokens: string[];
}

export interface OptionDefinition {
    name: string;
    value: 'none' | 'required' | 'optional' | 'inspect';
    aliases: readonly string[];
    consumer: 'kernel' | 'runtime' | 'command' | 'noop';
    prefix: boolean;
    commands: readonly CnoSubcommand[];
    bunCommands?: readonly BunSubcommand[];
    bunAliases?: readonly string[];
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

const ALL_COMMANDS: readonly CnoSubcommand[] = SUBCOMMANDS;
const RUNTIMES: readonly CnoSubcommand[] = ['run', 'serve', 'eval', 'test', 'cache', 'pack', 'repl'];
const PROGRAMS: readonly CnoSubcommand[] = ['run', 'serve', 'test'];
const BUN_RUNTIME_COMMANDS: readonly BunSubcommand[] = ['run', 'eval', 'test', 'cache', 'pack', 'repl'];
const BUN_COMMANDS: readonly BunSubcommand[] = [...BUN_RUNTIME_COMMANDS, 'x', 'exec', 'install'];
const registry = new Map<string, OptionDefinition>();

function define(names: string[], options: Partial<Omit<OptionDefinition, 'name'>>): void {
    for (const name of names) {
        registry.set(name, {
            name, value: 'none', aliases: [],
            consumer: 'command', prefix: false, commands: [], ...options,
        });
    }
}

// This is the sole CLI option vocabulary. Tokenization, validation, forwarding
// and runtime preparation all use these definitions.
define(['inspect', 'inspect-brk', 'inspect-wait'], { value: 'inspect', consumer: 'kernel', prefix: true });
define(['require', 'import', 'loader', 'conditions'], { value: 'required', consumer: 'kernel', prefix: true });
define(['memory-limit', 'max-stack-size', 'max-old-space-size'], { value: 'required', consumer: 'kernel', prefix: true });
define(['v8-flags'], { value: 'optional', consumer: 'kernel', prefix: true });
define(['cache-dir', 'lock-dir'], { value: 'required', consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['frozen', 'disable-cache', 'cached-only', 'no-http', 'no-jsr', 'no-node', 'no-oxc'], { consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['no-lock'], { consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test', 'pack', 'repl'] });
define(['polyfill'], { value: 'required', consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test'] });
define(['ext'], { value: 'required', consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test', 'pack'] });
define(['location'], { value: 'required', consumer: 'runtime', prefix: true, commands: ['run', 'serve', 'eval', 'test'] });
define(['env', 'env-file'], { value: 'required', consumer: 'runtime', prefix: true, commands: [...PROGRAMS, 'eval', 'task'] });
define(['preload'], { value: 'required', consumer: 'runtime', prefix: true, commands: [...PROGRAMS, 'eval'] });
define(['precache', 'reload'], { consumer: 'runtime', prefix: true, commands: PROGRAMS });
define(['system-proxy', 'skip-cert-verify', 'silent'], { consumer: 'runtime', prefix: true, commands: ALL_COMMANDS });
define(['help', 'version'], { prefix: true, commands: ALL_COMMANDS });
define(['port', 'host', 'key', 'unix'], { value: 'required', commands: ['serve'] });
define(['concurrency', 'filter', 'exclude', 'ignore'], { value: 'required', commands: ['test'] });
define(['timeout', 'jobs'], { value: 'required', commands: ['test'] });
// Optional values are inline-only (`--shuffle=7`). Bare forms must not consume
// the following test path.
define(['shuffle', 'parallel'], { commands: ['test'] });
define(['fail-fast', 'no-run', 'permit-no-files'], { commands: ['test'] });
define(['out'], { value: 'optional', commands: ['pack'] });
// `run` applies cwd to file execution as well as its task fallback.
define(['cwd'], { value: 'required', commands: ['task', 'run'] });
define(['eval'], { value: 'optional', commands: ['task', 'eval'] });
define(['print'], { commands: ['eval'] });
define(['npm-mode'], { value: 'required', commands: ['cache'] });
define(['ignore-scripts'], { commands: ['cache'], bunCommands: ['cache', 'install', 'x'] });
define(['polyfill-revision'], { value: 'required', commands: ['setup'] });
define([
    'allow-all', 'allow-net', 'allow-read', 'allow-write', 'allow-env', 'allow-run', 'allow-ffi', 'allow-sys', 'allow-import',
    'deny-net', 'deny-read', 'deny-write', 'deny-env', 'deny-run', 'deny-ffi', 'deny-sys', 'deny-import', 'no-prompt',
    'unstable', 'unstable-bare-node-builtins', 'unstable-byonm', 'unstable-sloppy-imports', 'unstable-workspaces', 'unstable-detect-cjs',
    'check', 'no-check', 'doc', 'trace-ops', 'quiet', 'no-config', 'no-remote', 'lock-write', 'no-npm', 'no-warnings',
], { consumer: 'noop', prefix: true, commands: ALL_COMMANDS });
define(['cert', 'lock', 'log-level', 'seed'], { value: 'required', consumer: 'noop', prefix: true, commands: ALL_COMMANDS });
define(['import-map', 'request-timeout', 'jsr-cache-ttl', 'jsx-pragma', 'jsx-fragment-pragma'],
    { value: 'required', consumer: 'runtime', prefix: true, commands: RUNTIMES });
define(['enable-inline-sourcemap'], { consumer: 'runtime', prefix: true, commands: RUNTIMES });
// Task consumes config; other commands accept the Deno compatibility spelling.
define(['config'], { value: 'required', consumer: 'command', prefix: true, commands: ALL_COMMANDS });

define(['bun'], { prefix: true, commands: ['run', 'eval', 'test', 'cache', 'pack', 'repl'], bunCommands: BUN_COMMANDS });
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
define(['define', 'jsx-factory', 'jsx-fragment', 'jsx-import-source', 'jsx-runtime', 'tsconfig-override'],
    { value: 'required', bunCommands: BUN_RUNTIME_COMMANDS });
define(['console-depth'], { value: 'required', bunCommands: ['run', 'eval', 'test', 'repl'] });
define(['only', 'todo', 'globals', 'randomize', 'only-failures', 'bail', 'isolate'], { bunCommands: ['test'] });
define(['retry', 'path-ignore-patterns', 'rerun-each'], { value: 'required', bunCommands: ['test'] });
registry.get('port')!.bunCommands = ['run', 'eval', 'test', 'repl'];
registry.get('cwd')!.bunCommands = BUN_COMMANDS;
registry.get('env')!.bunCommands = BUN_COMMANDS;
registry.get('env-file')!.bunCommands = BUN_COMMANDS;
registry.get('preload')!.bunCommands = BUN_RUNTIME_COMMANDS;
registry.get('loader')!.bunCommands = BUN_RUNTIME_COMMANDS;

for (const [name, shortNames] of [
    ['reload', ['-r']], ['silent', ['-q']], ['allow-all', ['-A']],
    ['print', ['-p']], ['out', ['-o']], ['conditions', ['-C']],
    ['jobs', ['-j']], ['help', ['-h']], ['version', ['-v']],
] as const) registry.get(name)!.aliases = shortNames;
for (const [name, shortNames] of [
    ['preload', ['-r', '--require', '--import']], ['config', ['-c']],
    ['bun', ['-b']], ['define', ['-d']], ['loader', ['-l']],
    ['filter', ['-t', '--test-name-pattern']], ['permit-no-files', ['--pass-with-no-tests']],
] as const) registry.get(name)!.bunAliases = shortNames;
registry.get('cache-dir')!.commands = [...RUNTIMES, 'setup', 'exec'];

export const OPTION_REGISTRY: ReadonlyMap<string, OptionDefinition> = registry;
const aliases = new Map([...registry.values()].flatMap(def => def.aliases.map(alias => [alias, def.name] as const)));
const bunAliases = new Map([...registry.values()].flatMap(def => def.bunAliases?.map(alias => [alias, def.name] as const) ?? []));
const subcommands = new Set<string>(SUBCOMMANDS);

function isNoopFamily(name: string): boolean {
    return name.startsWith('allow-') || name.startsWith('deny-') || name.startsWith('unstable-');
}

interface TokenizerOptions {
    nodeOptions?: boolean;
    bun?: boolean;
    command?: BunSubcommand;
}

function optionAlias(head: string, mode: TokenizerOptions): string | undefined {
    if (mode.nodeOptions && head === '-r') return 'require';
    if (mode.bun) {
        if (head === '-p' && mode.command === 'x') return 'package';
        if (head === '-p' && mode.command === 'install') return 'production';
        const alias = bunAliases.get(head);
        if (alias) return alias;
    }
    return aliases.get(head);
}

function optionHead(token: string, mode: TokenizerOptions): { name: string; inline?: string } {
    const equals = token.indexOf('=');
    const head = equals < 0 ? token : token.slice(0, equals);
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    const alias = optionAlias(head, mode);
    if (alias) return { name: alias, inline };
    if (!token.startsWith('--') && token.length > 2) {
        const name = optionAlias(token.slice(0, 2), mode);
        if (name && registry.get(name)?.value !== 'none') return { name, inline: token.slice(2).replace(/^=/, '') };
    }
    const name = head.startsWith('--') ? head.slice(2) : head.length === 2 ? head.slice(1) : head;
    return { name, inline };
}

function canConsumeValue(token: string | undefined, mode: TokenizerOptions): token is string {
    if (token === undefined || token === '--') return false;
    if (!token.startsWith('-') || token === '-') return true;
    if (token.startsWith('--')) return false;
    const name = optionHead(token, mode).name;
    return !registry.has(name) && !isNoopFamily(name) && token !== '-e';
}

function isInspectAddress(token: string | undefined): token is string {
    return token !== undefined && /^(?:\d+|[A-Za-z0-9.-]+:\d+|\[[0-9A-Fa-f:.%]+\]:\d+)$/.test(token);
}

function readOption(tokens: string[], index: number, mode: TokenizerOptions, environment?: string): ParsedOption {
    const token = tokens[index]!;
    const { name, inline } = optionHead(token, mode);
    const definition = registry.get(name);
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
    return options.filter(option => bunCommandAllows(option.name, command));
}

/** Repeated values stay ordered, even across aliases and option regions. */
export function optionValues(options: readonly ParsedOption[], names: readonly string[]): string[] {
    return options.flatMap(option => names.includes(option.name) && typeof option.value === 'string' ? [option.value] : []);
}

export function flagsFromOptions(options: readonly ParsedOption[]): Flags {
    const flags: Flags = {};
    for (const option of options) {
        const previous = Object.hasOwn(flags, option.name) ? flags[option.name] : undefined;
        const value = option.name === 'conditions' && typeof previous === 'string' && typeof option.value === 'string'
            ? `${previous},${option.value}` : option.value;
        Object.defineProperty(flags, option.name, { value, enumerable: true, configurable: true, writable: true });
    }
    return flags;
}

function commandAllows(name: string, command: CnoSubcommand): boolean {
    const definition = registry.get(name);
    return definition?.consumer === 'kernel' || definition?.commands.includes(command) === true || isNoopFamily(name);
}

function bunCommandAllows(name: string, command: BunSubcommand): boolean {
    const owner = command === 'x' || command === 'exec' ? 'run' : command === 'install' ? 'cache' : command;
    return registry.get(name)?.bunCommands?.includes(command) ?? commandAllows(name, owner);
}

export function commandOptionTokensFor(cli: Pick<ParsedCli, 'commandOptions'>, command: CnoSubcommand): string[] {
    return cli.commandOptions.filter(option => registry.get(option.name)?.consumer !== 'kernel' && commandAllows(option.name, command))
        .flatMap(option => option.tokens);
}

function bunRuntimeCommand(command: Subcommand): command is 'run' | 'eval' | 'test' | 'cache' | 'pack' | 'repl' {
    return command !== null && BUN_RUNTIME_COMMANDS.some(name => name === command);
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
    const command = cli.bunCommand;
    if (!command) return unknownOptionTokens(cli.commandOptions, name => commandAllows(name, cli.cmd ?? 'run'));
    return unknownOptionTokens(cli.commandOptions, name => bunCommandAllows(name, command));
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
