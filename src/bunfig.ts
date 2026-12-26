import { isTomlTable, TomlParser } from '../cno/src/utils/toml';
import { normalizePublicRegistry } from '../cts/src/resolve/npm-config';
import { dirname, isAbsolute, joinPaths, normalizePath, resolvePath } from '../cts/src/utils/path';
import { readEnv } from '../cts/src/utils/env';

const fs = import.meta.use('fs');
const engine = import.meta.use('engine');
const algorithm = import.meta.use('algorithm');

export type BunfigShell = 'bun' | 'system';
export type BunfigInstallMode = 'auto' | 'fallback' | 'force' | 'disable';
export type BunfigLoader = 'js' | 'jsx' | 'ts' | 'tsx' | 'text' | 'json' | 'wasm' | 'toml' | 'file';
export type BunfigJsxRuntime = 'react' | 'react-jsx' | 'react-jsxDEV';

export interface BunfigTestOptions {
    root?: string;
    preload: string[];
    timeout?: number;
    retry?: number;
    rerunEach?: number;
    randomize?: boolean;
    seed?: number;
    only?: boolean;
    onlyFailures?: boolean;
    pathIgnorePatterns: string[];
}

export interface BunfigRunOptions {
    silent?: boolean;
    bun?: boolean;
    shell?: BunfigShell;
}

export interface BunfigEnvOptions {
    file?: boolean;
}

export interface BunfigInstallOptions {
    registry?: string;
    scopes?: Record<string, string>;
    lockfile?: { save?: boolean };
    production?: boolean;
    dev?: boolean;
    optional?: boolean;
    peer?: boolean;
    frozenLockfile?: boolean;
    auto?: BunfigInstallMode | boolean;
    offline?: boolean;
    dryRun?: boolean;
}

export interface Bunfig {
    path: string;
    preload: string[];
    test?: BunfigTestOptions;
    run?: BunfigRunOptions;
    env?: boolean | BunfigEnvOptions;
    jsx?: BunfigJsxRuntime;
    jsxFactory?: string;
    jsxFragment?: string;
    jsxImportSource?: string;
    define?: Record<string, string>;
    loader?: Record<string, BunfigLoader>;
    install?: BunfigInstallOptions;
    port?: number;
    consoleDepth?: number;
}

export interface LoadBunfigOptions {
    cwd: string;
    configPath?: string;
    command?: 'test' | 'install' | 'x' | 'run';
}

type Table = Record<string, unknown>;

function table(value: unknown, name: string): Table | undefined {
    if (value === undefined) return undefined;
    if (!isTomlTable(value)) throw new TypeError('bunfig.toml: ' + name + ' must be a table');
    return value;
}

function boolean(value: unknown, name: string): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') throw new TypeError('bunfig.toml: ' + name + ' must be a boolean');
    return value;
}

function string(value: unknown, name: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new TypeError('bunfig.toml: ' + name + ' must be a string');
    return value;
}

function integer(value: unknown, name: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
        throw new TypeError('bunfig.toml: ' + name + ' must be an integer from 0 to 4294967295');
    }
    return value;
}

function clampedUint16(value: unknown, name: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number') throw new TypeError('bunfig.toml: ' + name + ' must be a number');
    return Math.min(65535, Math.max(0, Math.trunc(value) || 0));
}

function stringArray(value: unknown, name: string): string[] {
    if (value === undefined) return [];
    if (typeof value === 'string') return [value];
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        throw new TypeError('bunfig.toml: ' + name + ' must be a string or an array of strings');
    }
    return value.slice();
}

export function resolveConfiguredPath(value: string, base: string): string {
    return isAbsolute(value) ? normalizePath(value) : normalizePath(resolvePath(base, value));
}

function resolvePreloads(value: unknown, name: string, base: string): string[] {
    return stringArray(value, name).map(item => item.startsWith('.') || isAbsolute(item)
        ? resolveConfiguredPath(item, base)
        : item);
}

function parseRun(value: unknown): BunfigRunOptions | undefined {
    const raw = table(value, '[run]');
    if (!raw) return undefined;
    const result: BunfigRunOptions = {};
    const silent = boolean(raw.silent, '[run].silent');
    const bun = boolean(raw.bun, '[run].bun');
    const shell = string(raw.shell, '[run].shell');
    if (silent !== undefined) result.silent = silent;
    if (bun !== undefined) result.bun = bun;
    if (shell !== undefined) {
        if (shell !== 'bun' && shell !== 'system') throw new TypeError('bunfig.toml: [run].shell must be "bun" or "system"');
        result.shell = shell;
    }
    return result;
}

function parseTest(value: unknown, base: string): BunfigTestOptions | undefined {
    const raw = table(value, '[test]');
    if (!raw) return undefined;
    const result: BunfigTestOptions = {
        preload: resolvePreloads(raw.preload, '[test].preload', base),
        pathIgnorePatterns: stringArray(raw.pathIgnorePatterns, '[test].pathIgnorePatterns'),
    };
    const root = string(raw.root, '[test].root');
    const timeout = integer(raw.timeout, '[test].timeout');
    const retry = integer(raw.retry, '[test].retry');
    const rerunEach = integer(raw.rerunEach, '[test].rerunEach');
    const seed = integer(raw.seed, '[test].seed');
    const only = boolean(raw.only, '[test].only');
    const randomize = boolean(raw.randomize, '[test].randomize');
    const onlyFailures = boolean(raw.onlyFailures, '[test].onlyFailures');
    if (root !== undefined) result.root = resolveConfiguredPath(root, base);
    if (timeout !== undefined) result.timeout = timeout;
    if (retry !== undefined) result.retry = retry;
    if (rerunEach !== undefined) result.rerunEach = rerunEach;
    if (seed !== undefined) result.seed = seed;
    if (only !== undefined) result.only = only;
    if (randomize !== undefined) result.randomize = randomize;
    if (onlyFailures !== undefined) result.onlyFailures = onlyFailures;
    return result;
}

function parseEnv(value: unknown): boolean | BunfigEnvOptions | undefined {
    if (typeof value === 'boolean') return value;
    const raw = table(value, '[env]');
    return raw ? { file: boolean(raw.file, '[env].file') } : undefined;
}

function parseJsx(value: unknown): BunfigJsxRuntime | undefined {
    if (value === undefined || typeof value === 'object') return undefined;
    if (value === 'react' || value === 'react-jsx' || value === 'react-jsxDEV') return value;
    throw new TypeError('bunfig.toml: jsx must be react, react-jsx, or react-jsxDEV');
}

function parseDefine(value: unknown): Record<string, string> | undefined {
    const raw = table(value, 'define');
    if (!raw) return undefined;
    return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, string(item, 'define.' + key)!]));
}

const supportedLoaders = new Set<BunfigLoader>(['js', 'jsx', 'ts', 'tsx', 'text', 'json', 'wasm', 'toml', 'file']);

export function parseLoader(value: unknown, name = 'bunfig.toml: [loader]'): Record<string, BunfigLoader> | undefined {
    const raw = table(value, '[loader]');
    if (!raw) return undefined;
    const result: Record<string, BunfigLoader> = {};
    for (const [key, item] of Object.entries(raw)) {
        if (!/^\.[\w+-]+$/.test(key)) throw new TypeError(`${name}: invalid loader extension "${key}"`);
        const loader = typeof item === 'string' ? item.toLowerCase() : undefined;
        if (!loader || !supportedLoaders.has(loader as BunfigLoader)) throw new TypeError(`${name}: unsupported loader "${item}"`);
        result[key.toLowerCase()] = loader as BunfigLoader;
    }
    return result;
}

function parseRegistry(value: unknown): string {
    if (isTomlTable(value) && Object.keys(value).length === 1) value = value.url;
    if (typeof value !== 'string') throw new TypeError('bunfig.toml: expected a public registry URL or { url }');
    return normalizePublicRegistry(value);
}

function parseInstall(value: unknown): BunfigInstallOptions | undefined {
    const raw = table(value, '[install]');
    if (!raw) return undefined;
    const result: BunfigInstallOptions = {};
    if (raw.registry !== undefined) result.registry = parseRegistry(raw.registry);
    const scopes = table(raw.scopes, '[install.scopes]');
    if (scopes) {
        result.scopes = {};
        for (const [scope, registry] of Object.entries(scopes)) {
            if (!/^@?[\w.-]+$/.test(scope)) throw new TypeError('bunfig.toml: invalid registry scope in [install.scopes]');
            result.scopes[scope.startsWith('@') ? scope : '@' + scope] = parseRegistry(registry);
        }
    }
    const lockfile = table(raw.lockfile, '[install.lockfile]');
    const save = boolean(lockfile?.save, '[install.lockfile].save');
    if (save !== undefined) result.lockfile = { save };
    for (const key of ['production', 'dev', 'optional', 'peer', 'frozenLockfile', 'offline', 'dryRun'] as const) {
        const item = boolean(raw[key], '[install].' + key);
        if (item !== undefined) result[key] = item;
    }
    const auto = raw.auto;
    if (auto !== undefined) {
        if (typeof auto !== 'boolean' && auto !== 'auto' && auto !== 'fallback' && auto !== 'force' && auto !== 'disable') {
            throw new TypeError('bunfig.toml: [install].auto is invalid');
        }
        result.auto = auto;
    }
    return result;
}

export function parseBunfig(value: unknown, configPath: string, baseDir?: string, command?: LoadBunfigOptions['command']): Bunfig {
    const raw = table(value, 'root');
    if (!raw) throw new TypeError('bunfig.toml: root must be a table');
    const path = resolvePath(configPath);
    const base = baseDir ?? dirname(path);
    return {
        path,
        preload: resolvePreloads(raw.preload, 'preload', base),
        test: command === undefined || command === 'test' ? parseTest(raw.test, base) : undefined,
        run: parseRun(raw.run),
        env: parseEnv(raw.env),
        jsx: parseJsx(raw.jsx),
        jsxFactory: string(raw.jsxFactory, 'jsxFactory'),
        jsxFragment: string(raw.jsxFragment, 'jsxFragment'),
        jsxImportSource: string(raw.jsxImportSource, 'jsxImportSource'),
        define: parseDefine(raw.define),
        loader: parseLoader(raw.loader),
        install: parseInstall(raw.install),
        port: clampedUint16(table(raw.serve, '[serve]')?.port, '[serve].port'),
        consoleDepth: clampedUint16(table(raw.console, '[console]')?.depth, '[console].depth'),
    };
}

function readConfig(path: string, { cwd, command }: LoadBunfigOptions): Bunfig {
    try {
        const bytes = new Uint8Array(fs.readFile(path));
        if (!algorithm.bytesIsUtf8(bytes)) throw new SyntaxError('Invalid UTF-8 byte sequence');
        const text = engine.decodeString(bytes);
        return parseBunfig(new TomlParser(text).parse(), path, cwd, command);
    } catch (error) {
        if (error instanceof Error) error.message = path + ': ' + error.message;
        throw error;
    }
}

export function loadBunfig(options: LoadBunfigOptions): Bunfig | undefined {
    const { cwd, configPath, command } = options;
    if (configPath !== undefined) {
        if (!configPath.toLowerCase().endsWith('.toml')) throw new TypeError('--config must point to a TOML file');
        const path = resolveConfiguredPath(configPath, cwd);
        if (!fs.exists(path)) throw new Error('Cannot find Bun config file: ' + path);
        return readConfig(path, options);
    }
    let global: Bunfig | undefined;
    if (command === 'install' || command === 'x') {
        const home = readEnv('XDG_CONFIG_HOME') || readEnv('HOME');
        if (home && isAbsolute(home)) {
            const path = joinPaths(home, '.bunfig.toml');
            if (fs.exists(path)) global = readConfig(path, options);
        }
        if (command === 'x') return global;
    }
    const path = joinPaths(cwd, 'bunfig.toml');
    if (!fs.exists(path)) return global;
    const project = readConfig(path, options);
    if (global?.install) {
        project.install = { ...global.install, ...project.install };
        if (global.install.scopes) project.install.scopes = { ...global.install.scopes, ...project.install.scopes };
    }
    return project;
}
