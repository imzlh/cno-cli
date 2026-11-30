import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, statSync, accessSync, symlinkSync, constants } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const source = (await build({
    absWorkingDir: fileURLToPath(new URL('../..', import.meta.url)),
    entryPoints: ['cno/src/bun/utils/which.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'es2024',
    write: false,
    define: { 'import.meta.use': '__test_use__' },
})).outputFiles[0].text;
const native = {
    fs: {
        stat(path) {
            const value = statSync(path);
            return { isFile: value.isFile(), isDirectory: value.isDirectory() };
        },
        access: accessSync,
        X_OK: constants.X_OK,
    },
    os: {
        cwd: process.cwd(),
        getenv: name => process.env[name],
        platform: process.platform,
    },
};
const module = { exports: {} };
runInNewContext(source, {
    module,
    exports: module.exports,
    __test_use__: name => native[name],
});
const { which } = module.exports;

const posix = process.platform !== 'win32';
function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'cno-which-unit-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    return { root, bin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function writeExecutable(path) {
    writeFileSync(path, '#!/bin/sh\nexit 0\n');
    chmodSync(path, 0o755);
}

test('which finds an executable on the PATH option', { skip: !posix }, () => {
    const { bin, cleanup } = fixture();
    try {
        const tool = join(bin, 'mytool');
        writeExecutable(tool);
        assert.equal(which('mytool', { PATH: bin }), tool);
    } finally {
        cleanup();
    }
});

test('which returns null for missing commands and empty names', { skip: !posix }, () => {
    const { bin, cleanup } = fixture();
    try {
        assert.equal(which('does-not-exist', { PATH: bin }), null);
        assert.equal(which('', { PATH: bin }), null);
    } finally {
        cleanup();
    }
});

test('which ignores non-executable files', { skip: !posix }, () => {
    const { bin, cleanup } = fixture();
    try {
        writeFileSync(join(bin, 'plain'), 'data');
        chmodSync(join(bin, 'plain'), 0o644);
        assert.equal(which('plain', { PATH: bin }), null);
    } finally {
        cleanup();
    }
});

test('which ignores directories that match the command name', { skip: !posix }, () => {
    const { bin, cleanup } = fixture();
    try {
        mkdirSync(join(bin, 'dirtool'));
        assert.equal(which('dirtool', { PATH: bin }), null);
    } finally {
        cleanup();
    }
});

test('which resolves a path-like command against cwd without searching PATH', { skip: !posix }, () => {
    const { root, bin, cleanup } = fixture();
    try {
        const local = join(root, 'run.sh');
        writeExecutable(local);
        writeExecutable(join(bin, 'other'));
        assert.equal(which('./run.sh', { cwd: root, PATH: bin }), resolve(root, 'run.sh'));
        assert.equal(which('bin/other', { cwd: root, PATH: bin }), join(bin, 'other'));
        assert.equal(which('./missing', { cwd: root, PATH: bin }), null);
    } finally {
        cleanup();
    }
});

test('which lets the filesystem resolve symlinks before parent path segments', { skip: !posix }, () => {
    const { root, cleanup } = fixture();
    try {
        const left = join(root, 'left');
        const right = join(root, 'right');
        mkdirSync(join(left, 'bin'), { recursive: true });
        mkdirSync(join(right, 'leaf'), { recursive: true });
        mkdirSync(join(right, 'bin'));
        symlinkSync(join(right, 'leaf'), join(left, 'link'));
        writeExecutable(join(right, 'bin', 'tool'));

        const cwd = relative(process.cwd(), left);
        const lookups = [
            ['tool', { PATH: `${left}/link/../bin` }, `${left}/link/../bin/tool`],
            ['./tool', { PATH: '', cwd: `${left}/link/../bin` }, `${left}/link/../bin/tool`],
            ['link/../bin/tool', { PATH: '', cwd: left }, `${left}/link/../bin/tool`],
            ['tool', { PATH: 'link/../bin', cwd: left }, `${left}/link/../bin/tool`],
            ['link/../bin/tool', { PATH: '', cwd }, `${cwd}/link/../bin/tool`],
            ['tool', { PATH: 'link/../bin', cwd }, null],
        ];
        for (const shadowExists of [false, true]) {
            if (shadowExists) writeExecutable(join(left, 'bin', 'tool'));
            for (const [command, options, expected] of lookups) {
                assert.equal(which(command, options), expected, JSON.stringify({ command, options, shadowExists }));
            }
        }
    } finally {
        cleanup();
    }
});

test('which preserves Bun path spelling without resolving dot segments', { skip: !posix }, () => {
    const { root, bin, cleanup } = fixture();
    try {
        writeExecutable(join(bin, 'tool'));
        const cwd = relative(process.cwd(), root);
        const lookups = [
            ['././bin/tool', { PATH: '', cwd: root }, `${root}/./bin/tool`],
            ['bin//tool', { PATH: '', cwd: `${root}//` }, `${root}/bin//tool`],
            ['tool', { PATH: `${bin}//` }, `${bin}//tool`],
            ['tool', { PATH: './bin', cwd: root }, `${root}/./bin/tool`],
            ['./bin/tool', { PATH: '', cwd }, `${cwd}/bin/tool`],
            ['tool', { PATH: `${cwd}/bin`, cwd: '.' }, `${cwd}/bin/tool`],
            ['tool', { PATH: `${cwd}/bin`, cwd: '' }, `${cwd}/bin/tool`],
            [`${cwd}/bin/tool`, { PATH: '', cwd: '' }, null],
        ];
        for (const [command, options, expected] of lookups) {
            assert.equal(which(command, options), expected, JSON.stringify({ command, options }));
        }
    } finally {
        cleanup();
    }
});

test('which does not search the current directory for empty PATH entries', { skip: !posix }, () => {
    const { root, cleanup } = fixture();
    try {
        writeExecutable(join(root, 'implicit'));
        assert.equal(which('implicit', { cwd: root, PATH: `::${join(root, 'missing')}` }), null);
        assert.equal(which('implicit', { cwd: root, PATH: '' }), null);
    } finally {
        cleanup();
    }
});

test('which uses the first matching PATH entry', { skip: !posix }, () => {
    const { root, bin, cleanup } = fixture();
    try {
        const second = join(root, 'second');
        mkdirSync(second);
        writeExecutable(join(bin, 'dup'));
        writeExecutable(join(second, 'dup'));
        assert.equal(which('dup', { PATH: `${bin}:${second}` }), join(bin, 'dup'));
    } finally {
        cleanup();
    }
});

test('which validates its command argument', () => {
    assert.equal(which(null, { PATH: '' }), null);
    assert.equal(which(42, { PATH: '' }), null);
    assert.equal(which(new String('sh'), { PATH: '' }), null);
    assert.throws(() => which(Symbol('command')), {
        name: 'TypeError',
        message: 'Cannot convert a symbol to a string',
    });
});

test('which has the Bun function shape', () => {
    assert.equal(which.name, 'which');
    assert.equal(which.length, 1);
    assert.equal(Object.hasOwn(which, 'prototype'), false);
    assert.throws(() => Reflect.construct(which, ['missing']), TypeError);
});

test('which reads and converts option fields once in Bun order', () => {
    const log = [];
    const command = {
        [Symbol.toPrimitive](hint) {
            log.push(`command:${hint}`);
            return '';
        },
    };
    const options = new Proxy({
        PATH: {
            [Symbol.toPrimitive](hint) {
                log.push(`PATH:${hint}`);
                return '';
            },
        },
        cwd: {
            [Symbol.toPrimitive](hint) {
                log.push(`cwd:${hint}`);
                return '.';
            },
        },
    }, {
        get(target, property, receiver) {
            log.push(`get:${String(property)}`);
            return Reflect.get(target, property, receiver);
        },
    });

    assert.equal(which(command, options), null);
    assert.deepEqual(log, [
        'command:string',
        'get:PATH',
        'PATH:string',
        'get:cwd',
        'cwd:string',
    ]);
});

test('which rejects Symbol option fields in Bun conversion order', () => {
    let cwdReads = 0;
    assert.throws(() => which('', {
        PATH: Symbol('PATH'),
        get cwd() {
            cwdReads++;
            return '.';
        },
    }), {
        name: 'TypeError',
        message: 'Cannot convert a symbol to a string',
    });
    assert.equal(cwdReads, 0);

    const log = [];
    assert.throws(() => which('', {
        PATH: {
            [Symbol.toPrimitive](hint) {
                log.push(`PATH:${hint}`);
                return '';
            },
        },
        get cwd() {
            log.push('get:cwd');
            return Symbol('cwd');
        },
    }), {
        name: 'TypeError',
        message: 'Cannot convert a symbol to a string',
    });
    assert.deepEqual(log, ['PATH:string', 'get:cwd']);
});

test('which preserves ToString errors from Symbol-producing option objects', () => {
    const values = [
        Object(Symbol('boxed')),
        { [Symbol.toPrimitive]: () => Symbol('primitive') },
    ];
    for (const value of values) {
        assert.throws(() => which('', { PATH: value }), { name: 'TypeError' });
        assert.throws(() => which('', { PATH: '', cwd: value }), { name: 'TypeError' });
    }
});

test('which ignores primitive options and stringifies option fields', { skip: !posix }, () => {
    const { root, bin, cleanup } = fixture();
    try {
        const tool = join(bin, 'coerced');
        writeExecutable(tool);
        assert.equal(which('coerced', null), null);
        assert.equal(which('coerced', 1), null);
        assert.equal(which('coerced', { PATH: { toString: () => bin } }), tool);
        assert.equal(which('./coerced', { cwd: { toString: () => bin } }), tool);
    } finally {
        cleanup();
    }
});

test('which returns null for a PATH-less lookup of a common command when PATH is empty', { skip: !posix }, () => {
    assert.equal(which('sh', { PATH: '' }), null);
});
