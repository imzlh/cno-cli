import { ok, strictEqual } from 'node:assert';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { collectOutput } from '../_helpers/node-stream.ts';
import { withTempPath } from '../_helpers/temp.ts';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test('fs streams: bare constructors read and write with and without options', () =>
    withTempPath('fs-callable', async file => {
        const writer = (fs.WriteStream as unknown as typeof fs.createWriteStream)(file);
        ok(writer instanceof fs.WriteStream);
        const closed = once(writer, 'close');
        writer.end('ABCDEFGHIJ');
        await withTimeout(closed, 3000, 'bare write');
        strictEqual(fs.readFileSync(file, 'utf8'), 'ABCDEFGHIJ');

        const read = fs.ReadStream as unknown as typeof fs.createReadStream;
        const reader = read(file);
        ok(reader instanceof fs.ReadStream);
        strictEqual((await withTimeout(collectOutput(reader), 3000, 'bare read')).toString(), 'ABCDEFGHIJ');
        const slice = read(file, { start: 2, end: 5 });
        strictEqual((await withTimeout(collectOutput(slice), 3000, 'bare range read')).toString(), 'CDEF');
    }));

Deno.test('fs streams: apply initializes caller-supplied objects in place', () =>
    withTempPath('fs-applied', async file => {
        const writer = Object.create(fs.WriteStream.prototype) as fs.WriteStream;
        Reflect.apply(fs.WriteStream, writer, [file]);
        strictEqual(writer.path, file);
        const closed = once(writer, 'close');
        writer.end('applied');
        await withTimeout(closed, 3000, 'applied write');
        strictEqual(fs.readFileSync(file, 'utf8'), 'applied');

        const reader = Object.create(fs.ReadStream.prototype) as fs.ReadStream;
        Reflect.apply(fs.ReadStream, reader, [file]);
        strictEqual(reader.path, file);
        strictEqual((await withTimeout(collectOutput(reader), 3000, 'applied read')).toString(), 'applied');
    }));

Deno.test('fs streams: the graceful-fs ES5 subclass works with and without new', () =>
    withTempPath('fs-graceful', async file => {
        fs.writeFileSync(file, 'graceful-fs');
        function LegacyReadStream(this: unknown, path: string): fs.ReadStream {
            if (!(this instanceof LegacyReadStream)) {
                return LegacyReadStream.call(Object.create(LegacyReadStream.prototype), path);
            }
            Reflect.apply(fs.ReadStream, this, [path]);
            return this as fs.ReadStream;
        }
        LegacyReadStream.prototype = Object.create(fs.ReadStream.prototype);

        for (const create of [() => Reflect.construct(LegacyReadStream, [file]), () => LegacyReadStream(file)]) {
            const reader = create();
            ok(reader instanceof LegacyReadStream);
            ok(reader instanceof fs.ReadStream);
            strictEqual((await withTimeout(collectOutput(reader), 3000, 'subclass read')).toString(), 'graceful-fs');
        }
    }));
