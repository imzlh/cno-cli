import { deepStrictEqual, strictEqual } from 'node:assert';
import { file, write } from 'bun';
import { fstatSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withDescriptor } from '../_helpers/bun-file';
import { withTempDir } from '../_helpers/temp.ts';

function readCurrent(fd: number, length: number): Buffer {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, null));
}

Deno.test('bun: descriptor streams retain identity and terminal state per file view', async () => {
    await withTempDir('bun-fd-stream-identity', async root => {
        const path = join(root, 'source.txt');
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r', async fd => {
            const source = file(fd);
            const stream = source.stream();
            strictEqual(source.stream(), stream);
            const reader = stream.getReader();
            strictEqual(source.stream(), stream);
            strictEqual(source.stream(Symbol('ignored') as never), stream);
            strictEqual(source.stream().locked, true);
            const chunks: Buffer[] = [];
            try {
                while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    chunks.push(Buffer.from(next.value));
                }
            } finally {
                reader.releaseLock();
            }
            strictEqual(Buffer.concat(chunks).toString(), '0123456789');
            strictEqual(source.stream(), stream);
            const finishedReader = source.stream().getReader();
            deepStrictEqual(await finishedReader.read(), { value: undefined, done: true });
            finishedReader.releaseLock();

            const sliced = source.slice(2, 5);
            const sliceStream = sliced.stream();
            strictEqual(sliced.stream(), sliceStream);
            strictEqual(sliceStream === stream, false);
            strictEqual(await new Response(sliceStream).text(), '234');

            const separate = file(fd);
            strictEqual(separate.stream() === stream, false);
            strictEqual(await new Response(separate.stream()).text(), '0123456789');
            const cancelled = file(fd);
            const cancelledStream = cancelled.stream();
            await cancelledStream.cancel();
            strictEqual(cancelled.stream(), cancelledStream);
            const cancelledReader = cancelled.stream().getReader();
            deepStrictEqual(await cancelledReader.read(), { value: undefined, done: true });
            cancelledReader.releaseLock();
            strictEqual(fstatSync(fd).size, 10);
            strictEqual(readCurrent(fd, 10).toString(), '0123456789');

            const pathSource = file(path);
            const pathStream = pathSource.stream();
            const otherPathStream = pathSource.stream();
            strictEqual(pathStream === otherPathStream, false);
            await pathStream.cancel();
            await otherPathStream.cancel();
        });
    });
});

Deno.test('bun: sliced descriptor bodies seek, bound reads, and keep the descriptor borrowed', async () => {
    await withTempDir('bun-fd-sliced-bodies', async root => {
        const path = join(root, 'source.txt');
        writeFileSync(path, '0123456789');
        const consumers: readonly [string, (source: ReturnType<typeof file>) => Promise<string>][] = [
            ['text', source => source.text()],
            ['bytes', async source => Buffer.from(await source.bytes()).toString()],
            ['arrayBuffer', async source => Buffer.from(await source.arrayBuffer()).toString()],
            ['Response', source => new Response(source).text()],
            ['Request', source => new Request('http://localhost', { method: 'POST', body: source }).text()],
            ['structuredClone', source => structuredClone(source).text()],
        ];
        for (const [name, consume] of consumers) {
            await withDescriptor(path, 'r', async fd => {
                strictEqual(readCurrent(fd, 4).toString(), '0123', name);
                const source = file(fd).slice(2, 5);
                strictEqual(await consume(source), '234', name);
                strictEqual(fstatSync(fd).size, 10, name);
                strictEqual(readCurrent(fd, 10).toString(), '56789', name);
                strictEqual(await source.text(), '234', `${name}: another read seeks again`);
                strictEqual(readCurrent(fd, 1).toString(), '5', name);
            });
        }
    });
});

Deno.test('bun: descriptor body slices preserve zero-start cursors and compose nonzero windows', async () => {
    await withTempDir('bun-fd-slice-cursors', async root => {
        const path = join(root, 'source.txt');
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r', async fd => {
            strictEqual(readCurrent(fd, 4).toString(), '0123');
            const source = file(fd).slice(0, 3);
            strictEqual(await new Response(source).text(), '456');
            strictEqual(await new Request('http://localhost', { method: 'POST', body: source }).text(), '789');
            strictEqual(readCurrent(fd, 1).length, 0);
            strictEqual(fstatSync(fd).size, 10);
        });
        await withDescriptor(path, 'r', async fd => {
            strictEqual(readCurrent(fd, 4).toString(), '0123');
            strictEqual(await file(fd).slice(0, -Infinity).text(), '');
            strictEqual(readCurrent(fd, 1).toString(), '4');
            strictEqual(await file(fd).slice(-Infinity, 3).text(), '567');
            strictEqual(readCurrent(fd, 10).toString(), '89');
            strictEqual(fstatSync(fd).size, 10);
        });
        await withDescriptor(path, 'r', async fd => {
            strictEqual(readCurrent(fd, 4).toString(), '0123');
            strictEqual(await file(fd).slice(5, 2).text(), '');
            strictEqual(readCurrent(fd, 10).toString(), '56789');
            strictEqual(await file(fd).slice(2, 8).slice(1, 4).text(), '345');
            strictEqual(readCurrent(fd, 10).toString(), '6789');
            strictEqual(await file(fd).slice(8, 20).text(), '89');
            strictEqual(readCurrent(fd, 1).length, 0);
            strictEqual(fstatSync(fd).size, 10);
        });
    });
});

Deno.test('bun: descriptor body slices stop exactly after a window spanning multiple read chunks', async () => {
    await withTempDir('bun-fd-slice-large', async root => {
        const path = join(root, 'source.bin');
        const input = Buffer.alloc(2 * 64 * 1024 + 101);
        for (let index = 0; index < input.length; index++) input[index] = index % 251;
        writeFileSync(path, input);
        await withDescriptor(path, 'r', async fd => {
            strictEqual(readCurrent(fd, 4).length, 4);
            const start = 13;
            const end = start + 64 * 1024 + 19;
            deepStrictEqual(await file(fd).slice(start, end).bytes(), new Uint8Array(input.subarray(start, end)));
            deepStrictEqual(readCurrent(fd, 16), input.subarray(end, end + 16));
            strictEqual(fstatSync(fd).size, input.length);
        });
    });
});

Deno.test('bun: write copies borrowed descriptor input from its cursor without the source slice window', async () => {
    await withTempDir('bun-fd-slice-write', async root => {
        const path = join(root, 'source.txt');
        const output = join(root, 'output.txt');
        writeFileSync(path, '0123456789');
        await withDescriptor(path, 'r', async fd => {
            strictEqual(readCurrent(fd, 4).toString(), '0123');
            strictEqual(await write(output, file(fd).slice(2, 5)), 6);
            strictEqual(readFileSync(output, 'utf8'), '456789');
            strictEqual(readCurrent(fd, 1).length, 0);
            strictEqual(fstatSync(fd).size, 10);
            strictEqual(await file(fd).slice(2, 5).text(), '234');
            strictEqual(readCurrent(fd, 1).toString(), '5');
        });
    });
});
