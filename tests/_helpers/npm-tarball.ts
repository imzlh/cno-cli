import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export function makeNpmTarball(files: Record<string, string>) {
    const blocks: Buffer[] = [];
    for (const [name, source] of Object.entries(files)) {
        const body = Buffer.from(source);
        const header = Buffer.alloc(512);
        header.write(`package/${name}`);
        header.write('0000755\0', 100);
        header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
        header.fill(0x20, 148, 156);
        header[156] = 0x30;
        header.write('ustar\0', 257);
        header.write('00', 263);
        const checksum = header.reduce((sum, byte) => sum + byte, 0);
        header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
        blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
    }
    const tarball = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
    return { tarball, shasum: createHash('sha1').update(tarball).digest('hex') };
}
