import { strictEqual, ok } from 'node:assert';
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempDir } from '../_helpers/temp.ts';

const SESSION = '1+1\n.exit\n';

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
    writeFileSync(inPath, SESSION);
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
                child.stdin?.end(SESSION);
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
        name: `repl stdio: stdin=${combo.stdin} stdout=${combo.stdout} evaluates and exits 0`,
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
            ok(/(^|\W)2(\W|$)/.test(run.stdout), `evaluated result missing: ${JSON.stringify(run.stdout.slice(0, 200))}`);
            ok(run.rawStdoutBytes < 1500, `${run.rawStdoutBytes} bytes for a 2-line session — echo storm is back`);
            ok(run.rawEscapeSequences < 150, `${run.rawEscapeSequences} escape sequences — echo storm is back`);
        });
    });
}
