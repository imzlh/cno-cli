import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HISTORY_DB_NAME } from '../../src/commands/repl/history.ts';
import { withTempDir } from '../_helpers/temp.ts';

const sqlite3 = import.meta.use('sqlite3');
const engine = import.meta.use('engine');

const SESSION = [
    'globalThis.replOrder = []',
    'await new Promise(resolve => setTimeout(() => { replOrder.push("先😀"); resolve(0) }, 20))',
    'await Promise.resolve().then(() => console.log(',
    '    "EOF:" + replOrder.join(",") + ":尾🌟"',
    ')) //',
].join('\n');
const SESSION_BYTES = Uint8Array.of(...engine.encodeString(SESSION), 0xe2, 0x82);

function stripAnsi(value: string): string {
    return value.replace(/\x1b\[[0-9;?]*[a-zA-Z~]/g, '');
}

function flattenCarriageReturns(value: string): string {
    return value.split('\n').map((line) => line.replace(/.*\r/, '')).join('\n');
}

interface ReplRun {
    code: number | null;
    stdout: string;
    stderr: string;
    rawStdoutBytes: number;
    rawEscapeSequences: number;
}

async function runRepl(
    dir: string,
    stdinKind: 'pipe' | 'file',
    stdoutKind: 'pipe' | 'file',
): Promise<ReplRun> {
    const exe = Deno.execPath().replace(/ \(deleted\)$/, '');
    const inPath = join(dir, `in-${stdinKind}-${stdoutKind}.txt`);
    const outPath = join(dir, `out-${stdinKind}-${stdoutKind}.txt`);
    writeFileSync(inPath, SESSION_BYTES);
    const descriptors: number[] = [];
    try {
        const stdin = stdinKind === 'file' ? openSync(inPath, 'r') : 'pipe';
        if (typeof stdin === 'number') descriptors.push(stdin);
        const stdout = stdoutKind === 'file' ? openSync(outPath, 'w') : 'pipe';
        if (typeof stdout === 'number') descriptors.push(stdout);
        const child = spawn(exe, ['repl'], {
            stdio: [stdin, stdout, 'pipe'],
            env: { ...Deno.env.toObject(), CTS_SILENT: 'true', HOME: dir, USERPROFILE: dir },
            timeout: 15_000,
            killSignal: 'SIGKILL',
        });
        const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
        try {
            let output = '';
            let stderr = '';
            const completed = new Promise<number | null>((resolve, reject) => {
                child.once('error', reject);
                child.once('close', resolve);
                child.stdout?.setEncoding('utf8').on('data', chunk => { output += chunk; }).once('error', reject);
                child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; }).once('error', reject);
                child.stdin?.once('error', reject);
                child.stdin?.end(SESSION_BYTES);
            });
            const code = await completed;
            for (const descriptor of descriptors) fstatSync(descriptor);
            const raw = stdoutKind === 'file' ? readFileSync(outPath, 'utf8') : output;
            return {
                code,
                stdout: stripAnsi(flattenCarriageReturns(raw)),
                stderr: stripAnsi(flattenCarriageReturns(stderr)),
                rawStdoutBytes: raw.length,
                rawEscapeSequences: (raw.match(/\x1b\[/g) ?? []).length,
            };
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await exited;
        }
    } finally {
        for (const descriptor of descriptors) closeSync(descriptor);
    }
}

const COMBOS: Array<{ stdin: 'pipe' | 'file'; stdout: 'pipe' | 'file' }> = [
    { stdin: 'pipe', stdout: 'pipe' },
    { stdin: 'pipe', stdout: 'file' },
    { stdin: 'file', stdout: 'pipe' },
    { stdin: 'file', stdout: 'file' },
];

for (const combo of COMBOS) {
    Deno.test({
        name: `repl stdio: stdin=${combo.stdin} stdout=${combo.stdout} evaluates awaited EOF tail and exits 0`,
        timeout: 30000,
    }, async () => {
        await withTempDir(`repl-stdio-${combo.stdin}-${combo.stdout}`, async (dir) => {
            const run = await runRepl(dir, combo.stdin, combo.stdout);
            const all = `${run.stdout}\n${run.stderr}`;

            ok(
                !all.includes('ENOTSOCK'),
                `stdout=${combo.stdout} regressed to Pipe.open on a file handle (ENOTSOCK): ${all.slice(0, 300)}`,
            );
            ok(
                !all.includes('EINVAL'),
                `stdin=${combo.stdin} regressed to Pipe.open on a file handle (EINVAL): ${all.slice(0, 300)}`,
            );
            ok(
                !all.includes('Uncaught'),
                `repl died before the prompt: ${all.slice(0, 300)}`,
            );

            strictEqual(run.code, 0, `expected rc=0 like node --interactive, got ${run.code}: ${all.slice(0, 300)}`);
            ok(run.stdout.includes('cno REPL'), `banner missing from stdout: ${JSON.stringify(run.stdout.slice(0, 200))}`);
            strictEqual(run.stdout.split('EOF:先😀:尾🌟').length - 1, 1, `EOF command result missing or repeated: ${JSON.stringify(run.stdout)}`);
            ok(run.rawStdoutBytes < 1500, `${run.rawStdoutBytes} bytes for a ${SESSION.split('\n').length}-line session — echo storm is back`);
            strictEqual(run.rawEscapeSequences, 0, `redirected output contains ANSI escapes: ${JSON.stringify(run.stdout)}`);

            const history = sqlite3.open(join(dir, HISTORY_DB_NAME), sqlite3.O_READONLY);
            try {
                const entries = history.prepare('SELECT line FROM history ORDER BY id ASC');
                try {
                    deepStrictEqual(entries.all().map(entry => entry.line), `${SESSION}�`.split('\n'));
                } finally {
                    entries.finalize();
                }
            } finally {
                history.close();
            }
        });
    });
}
