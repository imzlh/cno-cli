import { normalizePublicRegistry, type NpmRegistryOptions } from '../cts/src/resolve/npm-config';
import { NpmInstallPolicy, type ConfigOptions } from '../cts/src/types';
import { readEnv } from '../cts/src/utils/env';
import { resolvePath } from '../cts/src/utils/path';
import { flagsFromOptions, optionValues, type Flags, type ParsedCli } from './cli';
import { loadBunEnv, type BunEnvOptions } from './bun-env';
import {
    loadBunfig, parseLoader, type Bunfig, type BunfigInstallOptions,
    type BunfigRunOptions, type BunfigTestOptions,
} from './bunfig';

const os = import.meta.use('os');

export interface BunTestRuntimeOptions {
    readonly timeout?: number;
    readonly retry?: number;
    readonly globals: boolean;
    readonly only: boolean;
    readonly todo: boolean;
    readonly onlyFailures: boolean;
    readonly bail?: number;
}

export interface BunTestContext {
    readonly root?: string;
    readonly exclude: string[];
    readonly parallel?: number;
    readonly rerunEach: number;
    readonly shuffle?: string | true;
    readonly options: BunTestRuntimeOptions;
}

export interface BunRuntimeContext {
    readonly cwd: string;
    readonly config: Partial<ConfigOptions>;
    readonly prepareEntry?: () => void;
    readonly preloads: readonly string[];
    readonly run?: BunfigRunOptions;
    readonly install?: BunfigInstallOptions;
    readonly test?: BunTestContext;
}

function numberFlag(flags: Flags, name: string, min = 0, max = 0xffffffff): number | undefined {
    const value = flags[name];
    if (value === undefined) return undefined;
    const number = typeof value === 'string' && /^[+-]?\d(?:[\d_]*\d)?$/.test(value)
        ? Number(value.replaceAll('_', '')) : NaN;
    if (!Number.isInteger(number) || number < min || number > max) {
        throw new TypeError(`--${name} must be an integer from ${min} to ${max}`);
    }
    return number;
}

function startupPort(configured?: number): number | undefined {
    for (const name of ['BUN_PORT', 'PORT', 'NODE_PORT']) {
        const value = readEnv(name);
        if (value && /^\d+$/.test(value) && Number(value) <= 65535) return Number(value);
    }
    return configured;
}

function testContext(cli: ParsedCli, flags: Flags, test?: BunfigTestOptions): BunTestContext {
    const cliSeed = numberFlag(flags, 'seed');
    const seed = cliSeed ?? test?.seed;
    const randomize = cliSeed !== undefined || (flags.randomize ?? test?.randomize) === true;
    if (seed !== undefined && !randomize) throw new TypeError('bunfig.toml: [test].seed requires randomize = true');
    const bail = flags.bail === true || flags['fail-fast'] === true ? 1 : numberFlag(flags, 'bail', 1);
    const exclude = optionValues(cli.commandOptions, ['path-ignore-patterns']);
    if (typeof flags.filter === 'string') new RegExp(flags.filter);
    return {
        root: test?.root,
        exclude: exclude.length ? exclude : test?.pathIgnorePatterns ?? [],
        parallel: flags.parallel === true ? undefined : numberFlag(flags, 'parallel', 1),
        rerunEach: Math.max(1, numberFlag(flags, 'rerun-each') ?? test?.rerunEach ?? 1),
        shuffle: randomize ? seed === undefined ? true : String(seed) : undefined,
        options: {
            timeout: numberFlag(flags, 'timeout') ?? test?.timeout,
            retry: numberFlag(flags, 'retry') ?? test?.retry,
            globals: flags.globals !== false,
            only: (flags.only ?? test?.only) === true,
            todo: flags.todo === true,
            onlyFailures: (flags['only-failures'] ?? test?.onlyFailures) === true,
            bail,
        },
    };
}

function parseMappings(cli: ParsedCli, name: 'define' | 'loader'): Record<string, string> | undefined {
    const entries = optionValues(cli.commandOptions, [name]).map(value => {
        const separator = value.indexOf(':');
        if (separator < 1 || separator === value.length - 1) {
            const usage = name === 'define' ? '--define key:value' : '--loader .ext:loader';
            throw new TypeError(`Invalid argument "${value}"; expected ${usage}`);
        }
        return [value.slice(0, separator), value.slice(separator + 1)];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
}

function installPolicy(flags: Flags, auto: BunfigInstallOptions['auto']): NpmInstallPolicy {
    const mode = flags.install ?? auto;
    if (mode !== undefined && typeof mode !== 'boolean' &&
        mode !== 'auto' && mode !== 'fallback' && mode !== 'force' && mode !== 'disable') {
        throw new TypeError('--install must be auto, fallback, force or disable');
    }
    if (flags['no-install']) return NpmInstallPolicy.Disable;
    if (flags.i) return NpmInstallPolicy.Fallback;
    if (mode === false || mode === 'disable') return NpmInstallPolicy.Disable;
    if (mode === true || mode === 'fallback') return NpmInstallPolicy.Fallback;
    return mode === 'force' ? NpmInstallPolicy.Force : NpmInstallPolicy.Auto;
}

function registryOptions(cli: ParsedCli, flags: Flags, install?: BunfigInstallOptions): NpmRegistryOptions {
    const registry = typeof flags.registry === 'string' ? flags.registry : readEnv('BUN_CONFIG_REGISTRY') ||
        readEnv('NPM_CONFIG_REGISTRY') || readEnv('npm_config_registry') || install?.registry;
    const options: NpmRegistryOptions = {};
    if (registry) options.registry = normalizePublicRegistry(registry);
    if (install?.scopes) options.scopeRegistries = install.scopes;
    if (cli.bunCommand === 'x') options.userOnly = true;
    return options;
}

function configFromBunfig(cli: ParsedCli, flags: Flags, bunfig?: Bunfig): Partial<ConfigOptions> {
    const defines = parseMappings(cli, 'define') ?? bunfig?.define;
    const loaders = parseLoader(parseMappings(cli, 'loader'), '--loader') ?? bunfig?.loader;
    const runtime = flags['jsx-runtime'];
    if (runtime !== undefined && runtime !== 'classic' && runtime !== 'automatic') {
        throw new TypeError('--jsx-runtime must be classic or automatic');
    }
    const jsx = runtime === 'classic' ? 'react' : runtime === 'automatic' ? 'react-jsx' : bunfig?.jsx;
    const config: Partial<ConfigOptions> = {
        bun: true,
        loaders: { '': 'tsx', '.js': 'jsx', '.toml': 'toml', ...loaders },
        jsx: jsx === 'react' || jsx === 'react-jsx' ? jsx : 'react-jsxdev',
        jsxPragma: typeof flags['jsx-factory'] === 'string' ? flags['jsx-factory'] : bunfig?.jsxFactory,
        jsxFragmentPragma: typeof flags['jsx-fragment'] === 'string' ? flags['jsx-fragment'] : bunfig?.jsxFragment,
        jsxImportSource: typeof flags['jsx-import-source'] === 'string' ? flags['jsx-import-source'] : bunfig?.jsxImportSource,
        consoleDepth: numberFlag(flags, 'console-depth', 0, 65535) ?? bunfig?.consoleDepth,
    };
    if (defines) config.defines = defines;
    if (flags['no-install'] || flags.offline || bunfig?.install?.offline) config.cachedOnly = true;
    if (cli.bunCommand !== 'install') {
        const policy = installPolicy(flags, bunfig?.install?.auto);
        config.npmInstallPolicy = cli.bunCommand === 'test' ? NpmInstallPolicy.Disable : policy;
        if (policy === NpmInstallPolicy.Disable) config.cachedOnly = true;
    }
    return config;
}

export function loadBunRuntimeContext(cli: ParsedCli): BunRuntimeContext {
    const options = [...cli.kernelOptions, ...cli.commandOptions];
    const flags = flagsFromOptions(options);
    const cwd = typeof flags.cwd === 'string' ? resolvePath(flags.cwd) : os.cwd;
    const command = cli.bunCommand === 'test' || cli.bunCommand === 'install' || cli.bunCommand === 'x' ? cli.bunCommand : 'run';
    const configPath = typeof flags.config === 'string' ? flags.config : undefined;
    const bunfig = flags['no-config'] === true ? undefined : loadBunfig({ cwd, configPath, command });
    const automatic = command !== 'x' && flags['no-env-file'] !== true && bunfig?.env !== false &&
        !(typeof bunfig?.env === 'object' && bunfig.env.file === false);
    const env: BunEnvOptions = {
        cwd, files: optionValues(options, ['env-file', 'env']), automatic,
        command: command === 'x' ? 'install' : command,
    };
    const config = configFromBunfig(cli, flags, bunfig);
    const port = numberFlag(flags, 'port', 0, 65535) ?? (bunfig?.port || undefined);
    const prepareEnvironment = () => {
        loadBunEnv(env);
        config.npmRegistry = registryOptions(cli, flags, bunfig?.install);
        config.bunPort = startupPort(port);
    };
    const defer = cli.bunCommand === 'run' && automatic && env.files.length === 0;
    if (!defer) prepareEnvironment();
    const preloads = command === 'test' ? bunfig?.test?.preload : bunfig?.preload;
    return {
        cwd, config, prepareEntry: defer ? prepareEnvironment : undefined,
        preloads: preloads ?? [], run: bunfig?.run, install: bunfig?.install,
        test: command === 'test' ? testContext(cli, flags, bunfig?.test) : undefined,
    };
}
