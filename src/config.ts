import { importMapFromFile, loadConfigFile, parseSize } from '../cts/src/config';
import { normalizePublicRegistry, type NpmRegistryOptions } from '../cts/src/resolve/npm-config';
import { NpmInstallPolicy, type ConfigOptions } from '../cts/src/types';
import { isRecord } from '../cts/src/utils/misc';
import { cwd, resolvePath } from '../cts/src/utils/path';
import { publishChannel, CHANNEL_WORKER_RUNTIME_CONFIG } from './channels';
import { flagsFromOptions, tokenizeOptions, type Flags } from './cli';
import { readEnv } from './env';

const worker = import.meta.use('worker');

const MIN_USABLE_STACK_SIZE = 512 * 1024;

const WORKER_RUNTIME_STRING_KEYS = ['cacheDir', 'npmConfigDir', 'lockDir', 'polyfill', 'baseUrl', 'jsxImportSource', 'jsxPragma', 'jsxFragmentPragma'] as const satisfies readonly (keyof ConfigOptions)[];
const WORKER_RUNTIME_BOOLEAN_KEYS = [
    'enableHttp', 'enableJsr', 'enableNode', 'enableCache', 'cachedOnly',
    'enableOxc', 'enableInlineSourceMap', 'frozen', 'disableLock', 'ignoreScripts', 'silent', 'bun', 'discoverTsconfig',
] as const satisfies readonly (keyof ConfigOptions)[];
const WORKER_RUNTIME_NUMBER_KEYS = ['memoryLimit', 'maxStackSize', 'requestTimeout', 'jsrCacheTTL', 'bunPort', 'consoleDepth'] as const satisfies readonly (keyof ConfigOptions)[];

export const WORKER_RUNTIME_CONFIG_KEYS = [
    ...WORKER_RUNTIME_STRING_KEYS,
    ...WORKER_RUNTIME_BOOLEAN_KEYS,
    ...WORKER_RUNTIME_NUMBER_KEYS,
    'jsx', 'conditions', 'importMap', 'importMapScopes', 'pathAliases', 'loaders', 'defines',
    'npmInstallPolicy', 'npmRegistry',
] as const satisfies readonly (keyof ConfigOptions)[];

export function projectConfig(
    directory: string, flags: Flags, runtime?: Partial<ConfigOptions>, configPath?: string,
): Partial<ConfigOptions> {
    if (!runtime?.bun) return { ...loadConfigFile(directory, configPath), ...runtime };
    if (worker.isWorker) return runtime;
    const tsconfig = flags['tsconfig-override'];
    const project = loadConfigFile(directory, undefined, {
        deno: false,
        tsconfigDir: cwd(),
        tsconfigPath: typeof tsconfig === 'string' ? resolvePath(tsconfig) : undefined,
    });
    const config = { ...runtime, ...project, discoverTsconfig: typeof tsconfig !== 'string' };
    if (config.jsx === 'react-jsxdev' && (readEnv('BUN_ENV') ?? readEnv('NODE_ENV')) === 'production') {
        config.jsx = 'react-jsx';
    }
    return config;
}

function validateStackSize(bytes: number | undefined): number | undefined {
    if (bytes === undefined || bytes === 0) return bytes;
    if (bytes < MIN_USABLE_STACK_SIZE) {
        throw new Error(`--max-stack-size must be at least ${MIN_USABLE_STACK_SIZE / 1024}KB`);
    }
    return bytes;
}

function sizeFlag(name: string, value: string | undefined): number | undefined {
    const bytes = parseSize(value);
    if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) {
        throw new Error(`--${name} must be a finite, non-negative safe integer number of bytes`);
    }
    return bytes;
}

/** Map normalized values; argv and environment option parsing belong to the CLI. */
export function flagsToConfig(flags: Flags, defaults: Flags = {}): Partial<ConfigOptions> {
    const explicit = flags;
    flags = { ...defaults, ...flags };
    const cfg: Partial<ConfigOptions> = {};
    const stringFlag = (name: string): string | undefined => {
        const value = flags[name];
        return typeof value === 'string' ? value : undefined;
    };

    const cacheDir = stringFlag('cache-dir');
    if (cacheDir) cfg.cacheDir = cacheDir;
    const lockDir = stringFlag('lock-dir');
    if (lockDir) cfg.lockDir = lockDir;
    for (const [name, key, enabled] of [
        ['no-lock', 'disableLock', true], ['frozen', 'frozen', true],
        ['disable-cache', 'enableCache', false], ['cached-only', 'cachedOnly', true],
        ['no-http', 'enableHttp', false], ['no-jsr', 'enableJsr', false],
        ['no-node', 'enableNode', false], ['no-oxc', 'enableOxc', false],
        ['enable-inline-sourcemap', 'enableInlineSourceMap', true],
        ['silent', 'silent', true],
    ] as const) {
        const value = flags[name];
        if (value === true || value === 'true') cfg[key] = enabled;
        else if (value === false || value === 'false') cfg[key] = !enabled;
    }
    const polyfill = stringFlag('polyfill');
    if (polyfill) cfg.polyfill = polyfill;
    if (flags.bun === true || flags.bun === 'true') cfg.bun = true;
    const positiveSafeIntegerFlag = (name: string, unit: string): number | undefined => {
        const value = flags[name];
        if (value === undefined) return undefined;
        const parsed = Number(value);
        if (typeof value !== 'string' || value.length === 0 || !Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new Error(`--${name} must be a positive safe integer number of ${unit}`);
        }
        return parsed;
    };
    const importMapPath = stringFlag('import-map');
    if (importMapPath) {
        // An explicit CLI map replaces import maps from config files; the
        // config layering in each command applies this last.
        const fromFile = importMapFromFile(importMapPath);
        if (!fromFile) throw new Error(`--import-map: cannot read import map file: ${importMapPath}`);
        if (fromFile.importMap) cfg.importMap = fromFile.importMap;
        if (fromFile.importMapScopes) cfg.importMapScopes = fromFile.importMapScopes;
    }
    const requestTimeout = positiveSafeIntegerFlag('request-timeout', 'milliseconds');
    if (requestTimeout !== undefined) cfg.requestTimeout = requestTimeout;
    const jsrCacheTtlDays = positiveSafeIntegerFlag('jsr-cache-ttl', 'days');
    if (jsrCacheTtlDays !== undefined) {
        const milliseconds = jsrCacheTtlDays * 24 * 60 * 60 * 1000;
        if (!Number.isSafeInteger(milliseconds)) {
            throw new Error('--jsr-cache-ttl is too large to represent in milliseconds');
        }
        cfg.jsrCacheTTL = milliseconds;
    }
    const jsxPragma = stringFlag('jsx-pragma');
    if (jsxPragma) cfg.jsxPragma = jsxPragma;
    const jsxFragmentPragma = stringFlag('jsx-fragment-pragma');
    if (jsxFragmentPragma) cfg.jsxFragmentPragma = jsxFragmentPragma;
    const memoryLimit = stringFlag('memory-limit');
    if (memoryLimit) cfg.memoryLimit = sizeFlag('memory-limit', memoryLimit);
    const maxStackSize = stringFlag('max-stack-size');
    if (maxStackSize) cfg.maxStackSize = validateStackSize(sizeFlag('max-stack-size', maxStackSize));

    applyMaxOldSpaceSize(cfg, explicit, defaults);
    const conditions = [defaults.conditions, explicit.conditions].flatMap(value =>
        typeof value === 'string' ? value.split(',').map(part => part.trim()).filter(Boolean) : [],
    );
    if (conditions.length) cfg.conditions = conditions;
    return cfg;
}

/** Node's memory cap is a fallback for the cno-specific limit. */
function maxOldSpaceValue(flags: Flags): string | boolean | undefined {
    const v8 = typeof flags['v8-flags'] === 'string'
        ? flagsFromOptions(tokenizeOptions(flags['v8-flags'].split(/[\s,]+/).filter(Boolean)))
        : {};
    return flags['max-old-space-size'] ?? v8['max-old-space-size'];
}

export function applyMaxOldSpaceSize(cfg: Partial<ConfigOptions>, flags: Flags, defaults: Flags = {}): void {
    const raw = maxOldSpaceValue(flags) ?? maxOldSpaceValue(defaults);
    if (raw === undefined || raw === true) return;
    const mb = Number(raw);
    const bytes = Math.floor(mb * 1024 * 1024);
    if (!Number.isFinite(mb) || mb <= 0 || !Number.isSafeInteger(bytes) || bytes < 1) {
        throw new Error('--max-old-space-size must be a positive number of megabytes');
    }
    if (cfg.memoryLimit === undefined && !readEnv('CTS_MEMORY_LIMIT')) cfg.memoryLimit = bytes;
}

export function publishWorkerRuntimeConfig(cfg: Partial<ConfigOptions>): void {
    const snapshot = decodeWorkerRuntimeConfig(cfg);
    const workerConfig = Object.fromEntries(WORKER_RUNTIME_CONFIG_KEYS.map(key => [key, snapshot?.[key]]));
    publishChannel(CHANNEL_WORKER_RUNTIME_CONFIG, workerConfig);
}


function decodeRecord<T>(value: unknown, decode: (entry: [string, unknown]) => Array<[string, T]>): Record<string, T> | undefined {
    if (!isRecord(value)) return undefined;
    const result = Object.fromEntries(Object.entries(value).flatMap(decode));
    return Object.keys(value).length === 0 || Object.keys(result).length > 0 ? result : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
    return decodeRecord(value, ([key, entry]): Array<[string, string]> =>
        typeof entry === 'string' ? [[key, entry]] : [],
    );
}

export function decodeWorkerRuntimeConfig(value: unknown): Partial<ConfigOptions> | undefined {
    if (!isRecord(value)) return undefined;

    const cfg: Partial<ConfigOptions> = {};
    for (const key of WORKER_RUNTIME_STRING_KEYS) {
        if (typeof value[key] === 'string') cfg[key] = value[key];
    }
    if (value.jsx === 'react' || value.jsx === 'react-jsx' || value.jsx === 'react-jsxdev') cfg.jsx = value.jsx;
    const policy = value.npmInstallPolicy;
    if (policy === NpmInstallPolicy.Auto || policy === NpmInstallPolicy.Disable ||
        policy === NpmInstallPolicy.Fallback || policy === NpmInstallPolicy.Force) cfg.npmInstallPolicy = policy;
    if (isRecord(value.npmRegistry)) {
        const options: NpmRegistryOptions = {};
        const { registry, scopeRegistries, userOnly } = value.npmRegistry;
        if (typeof registry === 'string') options.registry = normalizePublicRegistry(registry);
        if (userOnly === true) options.userOnly = true;
        const scopes = decodeRecord(scopeRegistries, ([key, url]): Array<[string, string]> =>
            key.startsWith('@') && typeof url === 'string' ? [[key, normalizePublicRegistry(url)]] : []);
        if (scopes) options.scopeRegistries = scopes;
        cfg.npmRegistry = options;
    }
    for (const key of WORKER_RUNTIME_BOOLEAN_KEYS) {
        if (typeof value[key] === 'boolean') cfg[key] = value[key];
    }
    for (const key of WORKER_RUNTIME_NUMBER_KEYS) {
        const number = value[key];
        if (typeof number !== 'number' || number < 0) continue;
        if (key === 'bunPort' || key === 'consoleDepth') {
            if (Number.isInteger(number) && number <= 65535) cfg[key] = number;
        } else if (key === 'memoryLimit' || key === 'maxStackSize') {
            if (Number.isSafeInteger(number)) cfg[key] = number;
        } else if (Number.isFinite(number)) cfg[key] = number;
    }
    if (Array.isArray(value.conditions) && value.conditions.every((item) => typeof item === 'string')) {
        cfg.conditions = value.conditions.slice();
    }

    for (const key of ['importMap', 'loaders', 'defines'] as const) {
        const map = stringRecord(value[key]);
        if (map) cfg[key] = map;
    }
    const importMapScopes = decodeRecord(value.importMapScopes, ([key, entry]): Array<[string, Record<string, string>]> => {
        const nested = stringRecord(entry);
        return nested ? [[key, nested]] : [];
    });
    if (importMapScopes) cfg.importMapScopes = importMapScopes;
    const pathAliases = decodeRecord(value.pathAliases, ([key, entry]): Array<[string, string[]]> =>
        Array.isArray(entry) && entry.every(item => typeof item === 'string') ? [[key, entry.slice()]] : [],
    );
    if (pathAliases) cfg.pathAliases = pathAliases;

    return Object.keys(cfg).length > 0 ? cfg : undefined;
}
