// Derived from Deno upstream unit/command_test.ts public API cases.
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import { Buffer } from 'node:buffer';
import { decodeUtf8 } from '../_helpers/bytes.ts';
import { withTempDir } from '../_helpers/temp';

function idleChild(): Deno.ChildProcess {
    return new Deno.Command(Deno.execPath(), {
        args: ['eval', 'setTimeout(() => {}, 10000)'],
        stdout: 'null',
        stderr: 'null',
    }).spawn();
}

Deno.test({ name: 'deno command upstream: piped stdout and stderr complete and kill after status throws', timeout: 10000 }, async () => {
    throws(() => new (Deno.ChildProcess as unknown as new () => Deno.ChildProcess)(), TypeError);
    throws(() => new (Deno.Process as unknown as new () => Deno.Process)(), TypeError);

    const child = new Deno.Command(Deno.execPath(), {
        args: ['eval', `
            await Deno.stdout.write(new TextEncoder().encode('out'));
            await Deno.stderr.write(new TextEncoder().encode('err'));
        `],
        stdin: 'null',
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    ok(Number.isInteger(child.pid) && child.pid > 0);

    const stdoutReader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const stderrReader = child.stderr.pipeThrough(new TextDecoderStream()).getReader();
    const drain = async (reader: ReadableStreamDefaultReader<string>) => {
        let value = '';
        let chunks = 0;
        for (;;) {
            const result = await reader.read();
            if (result.done) return { value, chunks, done: result.done };
            value += result.value;
            chunks++;
        }
    };
    const [stdout, stderr] = await Promise.all([drain(stdoutReader), drain(stderrReader)]);
    stdoutReader.releaseLock();
    stderrReader.releaseLock();

    ok(stdout.chunks > 0);
    strictEqual(stdout.value, 'out');
    strictEqual(stdout.done, true);
    ok(stderr.chunks > 0);
    strictEqual(stderr.value, 'err');
    strictEqual(stderr.done, true);

    const status = await child.status;
    strictEqual(status.success, true);
    strictEqual(status.code, 0);
    strictEqual(status.signal, null);

    // Same exited child proves kill-after-status is rejected.
    throws(() => child.kill(), /Child process has already terminated/);
});

Deno.test({ name: 'deno command upstream: subprocess readable helpers drain bytes text json and arrayBuffer', timeout: 10000 }, async () => {
    const jsonChild = new Deno.Command(Deno.execPath(), {
        args: ['eval', 'console.log(JSON.stringify({ value: 42, ok: true }))'],
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    const [json, jsonStatus] = await Promise.all([
        jsonChild.stdout.json(),
        jsonChild.status,
    ]);
    deepStrictEqual(json, { value: 42, ok: true });
    strictEqual(jsonStatus.success, true);

    const bytesChild = new Deno.Command(Deno.execPath(), {
        args: ['eval', `
            await Deno.stdout.write(new Uint8Array([1, 2, 3, 4]));
            await Deno.stderr.write(new Uint8Array([5, 6]));
        `],
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    const [stdout, stderr, bytesStatus] = await Promise.all([
        bytesChild.stdout.bytes(),
        bytesChild.stderr.arrayBuffer(),
        bytesChild.status,
    ]);
    deepStrictEqual([...stdout], [1, 2, 3, 4]);
    deepStrictEqual([...new Uint8Array(stderr)], [5, 6]);
    strictEqual(bytesStatus.success, true);
});

Deno.test({ name: 'deno command upstream: piped stdin writes into child process', timeout: 10000 }, async () => {
    const child = new Deno.Command(Deno.execPath(), {
        args: ['eval', `
            const buffer = new Uint8Array(5);
            const n = await Deno.stdin.read(buffer);
            await Deno.stdout.write(buffer.subarray(0, n ?? 0));
        `],
        stdin: 'piped',
        stdout: 'piped',
        stderr: 'null',
    }).spawn();

    const writer = child.stdin.getWriter();
    await writer.write(Buffer.from('hello'));
    writer.releaseLock();
    await child.stdin.close();

    strictEqual(await child.stdout.text(), 'hello');
    const status = await child.status;
    strictEqual(status.success, true);
    strictEqual(status.code, 0);
    strictEqual(status.signal, null);
});

for (const method of ['output', 'outputSync'] as const) {
    Deno.test(`deno command upstream: ${method} captures separate default pipes and reports exit status`, async () => {
        for (const code of [0, method === 'output' ? 3 : 7]) {
            const command = new Deno.Command(Deno.execPath(), {
                args: ['eval', `console.log("default-out"); console.error("default-err"); ${code === 0 ? '' : `Deno.exit(${code})`}`],
            });
            const output = method === 'output' ? await command.output() : command.outputSync();
            strictEqual(output.success, code === 0);
            strictEqual(output.code, code);
            strictEqual(output.signal, null);
            ok(output.stdout instanceof Uint8Array);
            ok(output.stderr instanceof Uint8Array);
            strictEqual(decodeUtf8(output.stdout).trim(), 'default-out');
            strictEqual(decodeUtf8(output.stderr).trim(), 'default-err');
        }
    });
}

Deno.test({ name: 'deno command upstream: output honors non-piped stdio before reporting capture errors', timeout: 10000 }, async () => {
    await withTempDir('command-output-stdio', async (root) => {
        for (const method of ['output', 'outputSync'] as const) {
            for (const stream of ['stdout', 'stderr'] as const) {
                for (const mode of ['inherit', 'null'] as const) {
                    const marker = `${root}/${method}-${stream}-${mode}.txt`;
                    const command = new Deno.Command(Deno.execPath(), {
                        args: ['eval', `Deno.writeTextFileSync(${JSON.stringify(marker)}, "ran")`],
                        stdout: stream === 'stdout' ? mode : 'piped',
                        stderr: stream === 'stderr' ? mode : 'piped',
                    });

                    const output = method === 'output' ? await command.output() : command.outputSync();
                    strictEqual(output.success, true);
                    strictEqual(output.code, 0);
                    throws(() => output[stream].length, {
                        name: 'TypeError', message: new RegExp(`Cannot get '${stream}': '${stream}' is not piped`),
                    });
                    strictEqual(output[stream === 'stdout' ? 'stderr' : 'stdout'].length, 0);
                    strictEqual(Deno.readTextFileSync(marker), 'ran');
                }
            }
        }

        for (const method of ['output', 'outputSync'] as const) {
            throws(
                () => new Deno.Command(Deno.execPath(), {
                    args: ['eval', ''],
                    stdin: 'piped',
                })[method](),
                /Piped stdin is not supported/,
            );
        }

        const output = await new Deno.Command(Deno.execPath(), {
            args: ['eval', 'console.log("hidden")'],
            stdout: 'null',
            stderr: 'piped',
        }).spawn().output();
        strictEqual(output.success, true);
        strictEqual(output.stderr.length, 0);
        throws(() => output.stdout.length, /Cannot get 'stdout': 'stdout' is not piped/);
    });
});

Deno.test('deno command upstream: invalid stdio variants throw before spawning', async () => {
    // The single validation point in pipe() names the offending field.
    for (const key of ['stdin', 'stdout', 'stderr'] as const) {
        const options = { args: ['eval', ''], [key]: 'bad' } as Deno.CommandOptions;
        const message = new RegExp(`unknown variant \`${key}: bad\``);
        throws(() => new Deno.Command(Deno.execPath(), options).spawn(), message);
        throws(() => new Deno.Command(Deno.execPath(), options).output(), message);
        throws(() => new Deno.Command(Deno.execPath(), options).outputSync(), message);
    }
});

Deno.test({ name: 'deno command upstream: child output drains pipes while waiting', timeout: 10000 }, async () => {
    const chunkSize = 4096;
    const chunks = 96;
    const child = new Deno.Command(Deno.execPath(), {
        args: ['eval', `
            const chunk = new Uint8Array(${chunkSize});
            chunk.fill(65);
            for (let i = 0; i < ${chunks}; i++) await Deno.stdout.write(chunk);
            await Deno.stderr.write(new TextEncoder().encode('child-output-done'));
        `],
        stdin: 'null',
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();

    const output = await child.output();
    strictEqual(output.success, true);
    strictEqual(output.stdout.byteLength, chunkSize * chunks);
    ok(output.stdout.every(byte => byte === 65));
    strictEqual(decodeUtf8(output.stderr), 'child-output-done');
});

Deno.test({ name: 'deno command upstream: non-piped stdio getters and invalid signals throw', timeout: 10000 }, async () => {
    const child = idleChild();

    try {
        throws(() => child.stdin, TypeError);
        throws(() => child.stdout, TypeError);
        throws(() => child.stderr, TypeError);
        throws(() => child.kill('CNO_BAD_SIGNAL' as Deno.Signal), TypeError);

        const supported = Deno.build.os === 'linux' ? ['SIGIO', 'SIGUNUSED']
            : Deno.build.os === 'darwin' ? ['SIGEMT', 'SIGIO'] : [];
        for (const signal of ['SIGEMT', 'SIGIO', 'SIGUNUSED']) {
            throws(
                () => Deno.kill(0x7fffffff, signal as Deno.Signal),
                supported.includes(signal) ? Deno.errors.NotFound : TypeError,
            );
        }
    } finally {
        try { child.kill('SIGKILL'); } catch {}
        await child.status;
    }
});

Deno.test({ name: 'deno command upstream: kill supports default numeric and check-only signals', timeout: 10000 }, async () => {
    for (const mode of ['default', 'numeric', 'check-only']) {
        const child = idleChild();
        if (mode === 'default') child.kill();
        else child.kill(mode === 'numeric' ? 9 : 0);
        if (mode === 'check-only') child.kill('SIGTERM');
        const status = await child.status;
        strictEqual(status.success, false);
        if (Deno.build.os !== 'windows') {
            strictEqual(status.signal, mode === 'numeric' ? 'SIGKILL' : 'SIGTERM');
            if (mode !== 'check-only') strictEqual(status.code, mode === 'numeric' ? 137 : 143);
        }
    }
});

Deno.test({ name: 'deno command upstream: asyncDispose terminates running child', timeout: 10000 }, async () => {
    const child = idleChild();

    let disposedSignal: Deno.Signal | null | undefined;
    const statusSeen = child.status.then((status) => {
        disposedSignal = status.signal;
    });
    await child[Symbol.asyncDispose]();
    await statusSeen;

    if (Deno.build.os === 'windows') strictEqual(disposedSignal, null);
    else strictEqual(disposedSignal, 'SIGTERM');
});

Deno.test({ name: 'deno command upstream: env inherits by default and clearEnv isolates child env', timeout: 10000 }, async () => {
    const parentKey = 'CNO_COMMAND_PARENT_ENV';
    const childKey = 'CNO_COMMAND_CHILD_ENV';
    const previousParentValue = Deno.env.get(parentKey);
    const previousChildValue = Deno.env.get(childKey);
    try {
        Deno.env.set(parentKey, 'from-parent');
        Deno.env.delete(childKey);
        const code = `
            console.log(JSON.stringify({
                parent: Deno.env.get('${parentKey}') ?? null,
                child: Deno.env.get('${childKey}') ?? null,
            }));
        `;

        const cases: [
            label: string,
            method: 'output' | 'outputSync',
            options: Deno.CommandOptions,
            expected: string,
        ][] = [
            ['output inherits the parent environment', 'output', { args: ['eval', '--no-lock', code] },
                JSON.stringify({ parent: 'from-parent', child: null })],
            ['output merges explicit environment values', 'output', {
                args: ['eval', '--no-lock', code], env: { [childKey]: 'from-child' },
            }, JSON.stringify({ parent: 'from-parent', child: 'from-child' })],
            ['output clearEnv keeps only explicit values', 'output', {
                args: ['eval', '--no-lock', code], clearEnv: true, env: { [parentKey]: 'explicit', [childKey]: 'from-child' },
            }, JSON.stringify({ parent: 'explicit', child: 'from-child' })],
            ['output clearEnv omits inherited values when env is absent', 'output', {
                args: ['eval', '--no-lock', `console.log(Deno.env.get('${parentKey}') ?? 'missing')`], clearEnv: true,
            }, 'missing'],
            ['outputSync inherits the parent environment', 'outputSync', { args: ['eval', '--no-lock', code] },
                JSON.stringify({ parent: 'from-parent', child: null })],
            ['outputSync merges explicit environment values', 'outputSync', {
                args: ['eval', '--no-lock', code], env: { [childKey]: 'from-child-sync' },
            }, JSON.stringify({ parent: 'from-parent', child: 'from-child-sync' })],
            ['outputSync clearEnv keeps explicit values only', 'outputSync', {
                args: ['eval', '--no-lock', code], clearEnv: true, env: { [childKey]: 'from-child-sync' },
            }, JSON.stringify({ parent: null, child: 'from-child-sync' })],
            ['outputSync clearEnv omits inherited values when env is absent', 'outputSync', {
                args: ['eval', '--no-lock', `console.log(Deno.env.get('${parentKey}') ?? 'missing-sync')`], clearEnv: true,
            }, 'missing-sync'],
        ];
        for (const [label, method, options, expected] of cases) {
            const command = new Deno.Command(Deno.execPath(), options);
            const output = method === 'output' ? await command.output() : command.outputSync();
            strictEqual(output.success, true, `${label}: ${decodeUtf8(output.stderr)}`);
            strictEqual(decodeUtf8(output.stderr), '', label);
            strictEqual(decodeUtf8(output.stdout).trim(), expected, label);
        }
    } finally {
        if (previousParentValue === undefined) Deno.env.delete(parentKey);
        else Deno.env.set(parentKey, previousParentValue);
        if (previousChildValue === undefined) Deno.env.delete(childKey);
        else Deno.env.set(childKey, previousChildValue);
    }
});

Deno.test({ name: 'deno command upstream: invalid cwd rejects before native spawn', timeout: 10000 }, async () => {
    await rejects(async () => {
        await new Deno.Command(Deno.execPath(), {
            cwd: `${Deno.cwd()}/definitely-missing-cwd`,
        }).output();
    }, Deno.errors.NotFound);

    await rejects(async () => {
        await new Deno.Command(Deno.execPath(), {
            cwd: Deno.execPath(),
        }).output();
    }, Deno.errors.NotFound);

    throws(() => {
        new Deno.Command(Deno.execPath(), {
            cwd: Deno.execPath(),
        }).outputSync();
    }, Deno.errors.NotFound);
});

Deno.test({ name: 'deno command upstream: URL command and cwd paths are accepted', timeout: 10000 }, async () => {
    await withTempDir('command-url-cwd', async (root) => {
        for (const method of ['output', 'outputSync'] as const) {
            const command = new Deno.Command(new URL(`file://${Deno.execPath()}`), {
                args: ['--no-lock', 'eval', 'console.log(Deno.cwd()); console.log(Deno.env.get("CNO_URL_CWD"))'],
                cwd: new URL(`file://${root}/`),
                env: { CNO_URL_CWD: 'visible' },
            });
            const output = method === 'output' ? await command.output() : command.outputSync();
            strictEqual(output.success, true);
            strictEqual(decodeUtf8(output.stderr), '');
            const lines = decodeUtf8(output.stdout).trim().split(/\r?\n/);
            strictEqual(Deno.realPathSync(lines[0]), Deno.realPathSync(root));
            strictEqual(lines[1], 'visible');
        }
    });
});

Deno.test({ name: 'deno command upstream: missing executables fail as NotFound on every entry point', timeout: 10000 }, async () => {
    await withTempDir('command-missing', async (root) => {
        for (const missing of [`${root}/missing-command`, 'definitely-not-a-real-binary-cno-oracle']) {
            await rejects(async () => {
                await new Deno.Command(missing).output();
            }, error => {
                ok(error instanceof Deno.errors.NotFound);
                strictEqual(error.name, 'NotFound');
                strictEqual(Reflect.get(error, 'code'), 'ENOENT');
                return true;
            });

            throws(() => new Deno.Command(missing).outputSync(), Deno.errors.NotFound);
            throws(() => new Deno.Command(missing).spawn(), Deno.errors.NotFound);
        }
    });
});

Deno.test({ name: 'deno command upstream: AbortSignal terminates spawned child', timeout: 10000 }, async () => {
    for (const preAborted of [false, true]) {
        const controller = new AbortController();
        if (preAborted) controller.abort();
        const child = new Deno.Command(Deno.execPath(), {
            args: ['eval', 'for (;;) {}'],
            stdout: 'null',
            stderr: 'null',
            signal: controller.signal,
        }).spawn();
        if (!preAborted) controller.abort(new Error('stop child'));
        const status = await child.status;
        strictEqual(status.success, false);
        ok(status.code !== 0 || status.signal !== null);
    }
});

Deno.test({ name: 'deno command upstream: output after manually consuming streams returns empty pipes', timeout: 10000 }, async () => {
    const child = new Deno.Command(Deno.execPath(), {
        args: ['eval', 'console.log("already-read"); console.error("already-read-err")'],
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();

    for await (const _chunk of child.stdout) {
    }
    for await (const _chunk of child.stderr) {
    }

    const output = await child.output();
    strictEqual(output.success, true);
    strictEqual(output.code, 0);
    strictEqual(output.signal, null);
    deepStrictEqual(output.stdout, new Uint8Array());
    deepStrictEqual(output.stderr, new Uint8Array());
});

Deno.test({ name: 'deno command upstream: relative executable resolves through cwd and PATH', timeout: 10000 }, async () => {
    // Resolution is checked against a self-contained system binary. Copying
    // Deno.execPath() elsewhere cannot work here: the cno binary is dynamically
    // linked against sibling DLLs, so a lone copy exits 127 before running.
    const windows = Deno.build.os === 'windows';
    const binDir = windows ? `${Deno.env.get('SystemRoot') ?? 'C:/Windows'}/System32` : '/bin';
    const exe = windows ? 'hostname.exe' : 'echo';
    const args = windows ? [] : ['ok'];
    const expected = windows ? Deno.hostname().toUpperCase() : 'ok';

    const viaCwd = await new Deno.Command(`./${exe}`, { cwd: binDir, args }).output();
    strictEqual(viaCwd.success, true, decodeUtf8(viaCwd.stderr));
    strictEqual(decodeUtf8(viaCwd.stdout).trim().toUpperCase(), expected.toUpperCase());

    const viaPath = await new Deno.Command(exe, { args, env: { PATH: binDir } }).output();
    strictEqual(viaPath.success, true, decodeUtf8(viaPath.stderr));
    strictEqual(decodeUtf8(viaPath.stdout).trim().toUpperCase(), expected.toUpperCase());
});

Deno.test({ name: 'deno command upstream: spawn shorthand overloads mirror Command methods', timeout: 10000 }, async () => {
    const child = Deno.spawn(Deno.execPath(), ['eval', 'console.log("spawn-short")'], {
        stdout: 'piped',
        stderr: 'piped',
    });
    const [stdout, stderr, status] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.status,
    ]);
    strictEqual(stdout, 'spawn-short\n');
    strictEqual(stderr, '');
    strictEqual(status.success, true);

    const waited = await Deno.spawnAndWait(Deno.execPath(), {
        args: ['eval', 'console.log("wait-out"); console.error("wait-err")'],
    });
    strictEqual(waited.success, true);
    strictEqual(decodeUtf8(waited.stdout).trim(), 'wait-out');
    strictEqual(decodeUtf8(waited.stderr).trim(), 'wait-err');

    const waitedArgs = await Deno.spawnAndWait(Deno.execPath(), ['eval', 'Deno.exit(5)']);
    strictEqual(waitedArgs.success, false);
    strictEqual(waitedArgs.code, 5);
    strictEqual(waitedArgs.signal, null);

    const sync = Deno.spawnAndWaitSync(Deno.execPath(), ['eval', 'console.log("sync-short")']);
    strictEqual(sync.success, true);
    strictEqual(decodeUtf8(sync.stdout).trim(), 'sync-short');
    strictEqual(decodeUtf8(sync.stderr), '');

    throws(() => {
        Deno.spawnAndWaitSync(Deno.execPath(), ['eval', ''], { stdin: 'piped' });
    }, /Piped stdin is not supported/);
});

Deno.test({ name: 'deno command upstream: windowsRawArguments preserves command line quoting', timeout: 10000 }, async () => {
    if (Deno.build.os !== 'windows') return;

    await withTempDir('raw argv', async (root) => {
        const commandPath = `${root}\\cmd copy.exe`;
        Deno.copyFileSync('C:\\Windows\\System32\\cmd.exe', commandPath);
        for (const method of ['output', 'outputSync'] as const) {
            const command = new Deno.Command(commandPath, {
                args: ['/d', '/s', '/c', '"echo ^"raw argument probe^" & echo plain & echo C:\\probe\\tail"'],
                windowsRawArguments: true,
                stdout: 'piped',
                stderr: 'piped',
            });
            const result = method === 'output' ? await command.output() : command.outputSync();
            strictEqual(result.success, true, decodeUtf8(result.stderr));
            strictEqual(result.code, 0);
            strictEqual(decodeUtf8(result.stdout), '"raw argument probe" \r\nplain \r\nC:\\probe\\tail\r\n');
            strictEqual(decodeUtf8(result.stderr), '');
        }
    });
});
