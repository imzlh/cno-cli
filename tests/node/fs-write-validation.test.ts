/** Invalid data and flags must reject before truncating an existing file. */
import { rejects, strictEqual, throws } from 'node:assert';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

function tmp(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'fs-wv-'));
}

const BAD_DATA: [string, unknown][] = [
    ['number', 42],
    ['boolean', true],
    ['plain object', { a: 1 }],
    ['object with no keys', {}],
];

Deno.test('fs: writeFile rejects invalid data and leaves the file intact', async () => {
    const dir = tmp();
    try {
        for (const [label, data] of BAD_DATA) {
            const file = path.join(dir, 'keep.txt');
            fs.writeFileSync(file, 'ORIGINAL');
            await rejects(
                () => fsp.writeFile(file, data as string),
                { code: 'ERR_INVALID_ARG_TYPE' },
                `writeFile must reject ${label}`,
            );
            strictEqual(
                fs.readFileSync(file, 'utf8'),
                'ORIGINAL',
                `writeFile(${label}) must not truncate the target`,
            );
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

Deno.test('fs: writeFileSync and appendFile reject invalid data', () => {
    const dir = tmp();
    try {
        for (const [label, data] of BAD_DATA) {
            const file = path.join(dir, 'sync.txt');
            fs.writeFileSync(file, 'ORIGINAL');
            for (const write of [fs.writeFileSync, fs.appendFileSync]) {
                throws(
                    () => write(file, data as string),
                    { code: 'ERR_INVALID_ARG_TYPE' },
                    `${write.name} must reject ${label}`,
                );
                strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL', `${write.name}(${label}) altered the file`);
            }
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

Deno.test('fs: valid data types still write correctly', async () => {
    const dir = tmp();
    try {
        const f = (n: string) => path.join(dir, n);
        await fsp.writeFile(f('s'), 'str');
        strictEqual(fs.readFileSync(f('s'), 'utf8'), 'str');
        await fsp.writeFile(f('b'), Buffer.from('buf'));
        strictEqual(fs.readFileSync(f('b'), 'utf8'), 'buf');
        await fsp.writeFile(f('u'), new Uint8Array([65, 66]));
        strictEqual(fs.readFileSync(f('u'), 'utf8'), 'AB');
        await fsp.writeFile(f('dv'), new DataView(new Uint8Array([67, 68]).buffer));
        strictEqual(fs.readFileSync(f('dv'), 'utf8'), 'CD');
        await fsp.writeFile(f('ab'), new Uint8Array([69]).buffer);
        strictEqual(fs.readFileSync(f('ab'), 'utf8'), 'E');
        await fsp.writeFile(f('hex'), '4142', 'hex');
        strictEqual(fs.readFileSync(f('hex'), 'utf8'), 'AB');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

Deno.test('fs: promises writeFile accepts iterables, async iterables and streams', async () => {
    const dir = tmp();
    try {
        const cases: Array<[string, () => Parameters<typeof fsp.writeFile>[1], string]> = [
            ['agen', () => (async function* () { yield 'x'; yield 'y'; })(), 'xy'],
            ['gen', () => (function* () { yield 'x'; yield 'y'; })(), 'xy'],
            ['arr', () => ['a', 'b'], 'ab'],
            ['stream', () => Readable.from(['s1', 's2']), 's1s2'],
            ['bufs', () => [Buffer.from('p'), Buffer.from('q')], 'pq'],
            ['none', () => (async function* () { })(), ''],
        ];
        for (const [name, input, expected] of cases) {
            const file = path.join(dir, name);
            await fsp.writeFile(file, input());
            strictEqual(fs.readFileSync(file, 'utf8'), expected, `${name} content lost`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const BAD_FLAGS = ['zz', '', 'rw', 'q+', 'RW'];

Deno.test('fs: open rejects invalid flag strings without touching the file', async () => {
    const dir = tmp();
    try {
        for (const flag of BAD_FLAGS) {
            const file = path.join(dir, 'flags.txt');
            fs.writeFileSync(file, 'ORIGINAL');
            await rejects(
                () => fsp.open(file, flag),
                { code: 'ERR_INVALID_ARG_VALUE' },
                `open must reject flag ${JSON.stringify(flag)}`,
            );
            strictEqual(
                fs.readFileSync(file, 'utf8'),
                'ORIGINAL',
                `open(${JSON.stringify(flag)}) must not truncate the file`,
            );
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

Deno.test('fs: openSync rejects invalid flag strings without truncating', () => {
    const dir = tmp();
    try {
        for (const flag of BAD_FLAGS) {
            const file = path.join(dir, 'flags-sync.txt');
            fs.writeFileSync(file, 'ORIGINAL');
            throws(
                () => fs.openSync(file, flag),
                { code: 'ERR_INVALID_ARG_VALUE' },
                `openSync must reject flag ${JSON.stringify(flag)}`,
            );
            strictEqual(fs.readFileSync(file, 'utf8'), 'ORIGINAL', `flag ${flag} truncated the file`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

Deno.test('fs: every documented flag string is still accepted', async () => {
    const dir = tmp();
    try {
        const file = path.join(dir, 'ok-flags.txt');
        fs.writeFileSync(file, 'seed');
        // Read-ish and append-ish flags must not be rejected by the validator.
        for (const flag of ['r', 'r+', 'rs', 'sr', 'rs+', 'sr+', 'a', 'a+', 'as', 'as+']) {
            const fh = await fsp.open(file, flag);
            await fh.close();
        }
        // Numeric flags bypass string validation entirely.
        const fh = await fsp.open(file, fs.constants.O_RDONLY);
        await fh.close();
        // Truncating/exclusive flags on a fresh path.
        for (const flag of ['w', 'w+', 'wx', 'xw', 'wx+', 'xw+', 'ax', 'xa', 'ax+', 'xa+']) {
            const p = path.join(dir, `f-${Buffer.from(flag).toString('hex')}`);
            const h = await fsp.open(p, flag);
            await h.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
