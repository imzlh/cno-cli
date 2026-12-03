import type { Readable } from 'node:stream';

export function collectOutput(stream: Readable, ...errorSources: Readable[]): Promise<Buffer> {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    return new Promise((resolve, reject) => {
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        for (const source of [...errorSources, stream]) source.on('error', reject);
    });
}
