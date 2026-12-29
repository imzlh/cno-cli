import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { join } from 'node:path';
import { concatBytes } from '../_helpers/bytes.ts';
import { withTimeout } from '../_helpers/timeout.ts';
import { withTempDir } from '../_helpers/temp.ts';
import {
    FileInput,
    FileOutput,
    openReplInput,
    openReplOutput,
} from '../../src/commands/repl/file-stdio.ts';

const sfs = import.meta.use('fs');
const engine = import.meta.use('engine');

const BIG_LEN = 150_000;

async function withFd<T>(path: string, flags: string, fn: (fd: number) => T | Promise<T>): Promise<T> {
    const fd = sfs.open(path, flags);
    try {
        return await fn(fd);
    } finally {
        sfs.close(fd);
    }
}

interface Drained {
    text: string;
    chunks: number;
    eof: boolean;
    error: unknown;
}

async function drain(input: FileInput): Promise<Drained> {
    const reading = new Promise<Drained>(resolve => {
        const parts: Uint8Array[] = [];
        input.onread = (res, err) => {
            if (!res) {
                resolve({
                    text: engine.decodeString(concatBytes(parts)),
                    chunks: parts.length,
                    eof: res === null && err === undefined,
                    error: err,
                });
                return;
            }
            parts.push(res.slice());  // copy: the pump reuses its buffer
        };
        input.startRead();
    });
    try {
        return await withTimeout(reading, 10_000, 'FileInput EOF');
    } finally {
        input.stopRead();
        input.onread = undefined;
    }
}

Deno.test('FileOutput.write puts bytes on a real file fd', async () => {
    await withTempDir('repl-fileout', async (dir) => {
        const path = join(dir, 'out.txt');
        await withFd(path, 'w', (fd) => {
            const out = new FileOutput(fd);
            strictEqual(out.fd, fd);
            const n = out.write(engine.encodeString('hello '));
            strictEqual(n, 6, 'write returns the byte count');
            out.write(engine.encodeString('world\n'));
            out.close();  // must not close the fd we still own
            out.write(engine.encodeString('after-close\n'));
        });
        strictEqual(Deno.readTextFileSync(path), 'hello world\nafter-close\n');
    });
});

Deno.test('FileOutput.write handles a payload larger than one chunk', async () => {
    await withTempDir('repl-fileout-big', async (dir) => {
        const path = join(dir, 'big.txt');
        const payload = 'x'.repeat(BIG_LEN);
        await withFd(path, 'w', (fd) => {
            const n = new FileOutput(fd).write(engine.encodeString(payload));
            strictEqual(n, BIG_LEN, 'sync write loops internally until everything is out');
        });
        strictEqual(Deno.readTextFileSync(path).length, BIG_LEN);
    });
});

Deno.test('FileInput reads a file to EOF and reports EOF as (null, undefined)', async () => {
    await withTempDir('repl-filein', async (dir) => {
        const path = join(dir, 'in.txt');
        Deno.writeTextFileSync(path, '1+1\n.exit\n');
        const result = await withFd(path, 'r', (fd) => drain(new FileInput(fd)));
        strictEqual(result.text, '1+1\n.exit\n');
        ok(result.eof, 'EOF must arrive as onread(null, undefined), which is what runner.ts treats as end of input');
        strictEqual(result.error, undefined);
        strictEqual(result.chunks, 1);
    });
});

Deno.test('FileInput reassembles a file spanning several chunks', async () => {
    await withTempDir('repl-filein-big', async (dir) => {
        const path = join(dir, 'big.txt');
        const payload = 'ab'.repeat(BIG_LEN / 2);
        Deno.writeTextFileSync(path, payload);
        const result = await withFd(path, 'r', (fd) => drain(new FileInput(fd)));
        strictEqual(result.text, payload);
        ok(result.chunks > 1, `expected several 64 KiB chunks, got ${result.chunks}`);
        ok(result.eof);
    });
});

Deno.test('FileInput on an empty file reports EOF with no data', async () => {
    await withTempDir('repl-filein-empty', async (dir) => {
        const path = join(dir, 'empty.txt');
        Deno.writeTextFileSync(path, '');
        const result = await withFd(path, 'r', (fd) => drain(new FileInput(fd)));
        strictEqual(result.text, '');
        strictEqual(result.chunks, 0);
        ok(result.eof, 'an empty redirect must still terminate the REPL rather than hang');
    });
});

Deno.test('FileInput.startRead does not dispatch synchronously', async () => {
    await withTempDir('repl-filein-async', async (dir) => {
        const path = join(dir, 'in.txt');
        Deno.writeTextFileSync(path, 'data\n');
        const seen: string[] = [];
        await withFd(path, 'r', async (fd) => {
            const input = new FileInput(fd);
            const done = new Promise<void>((resolve) => {
                input.onread = (res) => {
                    seen.push(res ? 'data' : 'eof');
                    if (!res) resolve();
                };
            });
            try {
                input.startRead();
                seen.push('startRead-returned');
                await withTimeout(done, 3000, 'FileInput read completion');
            } finally {
                input.stopRead();
                input.onread = undefined;
            }
        });
        deepStrictEqual(seen, ['startRead-returned', 'data', 'eof']);
    });
});

Deno.test('FileInput.stopRead halts the pump', async () => {
    await withTempDir('repl-filein-stop', async (dir) => {
        const path = join(dir, 'big.txt');
        Deno.writeTextFileSync(path, 'y'.repeat(BIG_LEN));
        let chunks = 0;
        await withFd(path, 'r', async (fd) => {
            const input = new FileInput(fd);
            input.onread = (res) => {
                if (res) { chunks++; input.stopRead(); }
            };
            input.startRead();
            await new Promise(resolve => setTimeout(resolve, 0));
        });
        strictEqual(chunks, 1, 'stopRead must stop further delivery');
    });
});

Deno.test('the selectors pick the fd shim for a regular file', async () => {
    await withTempDir('repl-select', async (dir) => {
        const outPath = join(dir, 'o.txt');
        const inPath = join(dir, 'i.txt');
        Deno.writeTextFileSync(inPath, 'x\n');
        await withFd(outPath, 'w', (fd) => {
            const h = openReplOutput(fd);
            ok(h instanceof FileOutput, `expected FileOutput for a file fd, got ${h.constructor.name}`);
        });
        await withFd(inPath, 'r', (fd) => {
            const h = openReplInput(fd);
            ok(h instanceof FileInput, `expected FileInput for a file fd, got ${h.constructor.name}`);
        });
    });
});
