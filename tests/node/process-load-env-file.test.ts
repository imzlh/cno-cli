import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import { rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process, { loadEnvFile } from 'node:process';
import { makePosixTempDir } from '../_helpers/temp.ts';

const names = [
    'CNO_LOAD_ENV_EXISTING',
    'CNO_LOAD_ENV_GOOD',
    'CNO_LOAD_ENV_AFTER',
    'CNO_LOAD_ENV_EXPAND',
    'CNO_LOAD_ENV_EXPORT',
    'CNO_LOAD_ENV_DOUBLE',
    'CNO_LOAD_ENV_SINGLE',
    'CNO_LOAD_ENV_BACKTICK',
    'CNO_LOAD_ENV_COMMENT',
    'CNO_LOAD_ENV_DUP',
];

function restoreEnv(previous: Map<string, string | undefined>): void {
    for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
}

Deno.test('process upstream: loadEnvFile parses string and Uint8Array paths with Node dotenv precedence', () => {
    const root = makePosixTempDir('process-load-env');
    const file = `${root}/values.env`;
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    writeFileSync(file, [
        'CNO_LOAD_ENV_EXISTING=from-file',
        'CNO_LOAD_ENV_GOOD=one',
        'this is not an assignment',
        'CNO_LOAD_ENV_AFTER=two',
        'CNO_LOAD_ENV_EXPAND=${CNO_LOAD_ENV_GOOD}-suffix',
        'export CNO_LOAD_ENV_EXPORT=exported',
        'CNO_LOAD_ENV_DOUBLE="line1\\nline2"',
        "CNO_LOAD_ENV_SINGLE='single # literal'",
        'CNO_LOAD_ENV_BACKTICK=`backtick # literal` # trailing comment',
        'CNO_LOAD_ENV_COMMENT=unquoted#comment',
        'CNO_LOAD_ENV_DUP=first',
        'CNO_LOAD_ENV_DUP=second',
    ].join('\n'));

    try {
        process.env.CNO_LOAD_ENV_EXISTING = 'from-parent';
        for (const name of names.slice(1)) delete process.env[name];
        loadEnvFile(file);
        deepStrictEqual(names.map((name) => process.env[name]), [
            'from-parent',
            'one',
            'two',
            '${CNO_LOAD_ENV_GOOD}-suffix',
            'exported',
            'line1\nline2',
            'single # literal',
            'backtick # literal',
            'unquoted',
            'second',
        ]);
        const bytesFile = `${root}/bytes.env`;
        writeFileSync(bytesFile, 'CNO_LOAD_ENV_GOOD=from-bytes\n');
        delete process.env.CNO_LOAD_ENV_GOOD;
        Reflect.apply(loadEnvFile, process, [Buffer.from(bytesFile)]);
        strictEqual(process.env.CNO_LOAD_ENV_GOOD, 'from-bytes');
        strictEqual(loadEnvFile, process.loadEnvFile);
        strictEqual(process.loadEnvFile, globalThis.process.loadEnvFile);
    } finally {
        restoreEnv(previous);
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('process upstream: loadEnvFile validates paths and preserves ENOENT details', () => {
    const root = makePosixTempDir('process-load-env-errors');
    const missing = `${root}/missing.env`;
    try {
        throws(() => loadEnvFile(missing), (error: unknown) => {
            if (error === null || typeof error !== 'object') return false;
            strictEqual(Reflect.get(error, 'code'), 'ENOENT');
            strictEqual(Reflect.get(error, 'syscall'), 'open');
            strictEqual(Reflect.get(error, 'path'), resolve(missing));
            return true;
        });

        for (const value of [123, {}, Symbol('path')]) {
            throws(() => Reflect.apply(loadEnvFile, process, [value]), (error: unknown) => {
                return error !== null && typeof error === 'object' &&
                    Reflect.get(error, 'code') === 'ERR_INVALID_ARG_TYPE';
            });
        }
        throws(
            () => loadEnvFile(new URL('https://example.com/.env')),
            (error: unknown) => error !== null && typeof error === 'object' &&
                Reflect.get(error, 'code') === 'ERR_INVALID_URL_SCHEME',
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

Deno.test('process upstream: loadEnvFile preserves entries hidden by an ordinary object', () => {
    const root = makePosixTempDir('process-load-env-proto');
    const file = `${root}/proto.env`;
    const previous = Object.hasOwn(process.env, '__proto__') ? process.env.__proto__ : undefined;
    const setterName = 'CNO_LOAD_ENV_INHERITED_SETTER';
    const previousSetter = Object.getOwnPropertyDescriptor(Object.prototype, setterName);
    const previousValue = process.env[setterName];
    let setterCalls = 0;
    writeFileSync(file, `__proto__=from-file\n${setterName}=set-from-file\n`);
    try {
        Object.defineProperty(Object.prototype, setterName, {
            configurable: true,
            set(_value: unknown) { setterCalls++; throw new Error('unexpected inherited setter'); },
        });
        delete process.env.__proto__;
        delete process.env[setterName];
        strictEqual(loadEnvFile(file), undefined);
        strictEqual(process.env.__proto__, 'from-file');
        strictEqual(process.env[setterName], 'set-from-file');
        strictEqual(setterCalls, 0);
    } finally {
        if (previousSetter) Object.defineProperty(Object.prototype, setterName, previousSetter);
        else Reflect.deleteProperty(Object.prototype, setterName);
        if (previousValue === undefined) delete process.env[setterName];
        else process.env[setterName] = previousValue;
        if (previous === undefined) delete process.env.__proto__;
        else process.env.__proto__ = previous;
        rmSync(root, { recursive: true, force: true });
    }
});
