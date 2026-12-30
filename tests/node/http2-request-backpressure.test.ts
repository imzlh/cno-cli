import { ok, strictEqual } from 'node:assert';
import * as http2 from 'node:http2';
import { h2Available } from '@cnojs/http/h2-native';
import { listenPort } from '../_helpers/network';
import { closeServer, once } from './http2-fixture.ts';
import { withTimeout } from '../_helpers/timeout';

Deno.test({
    name: 'http2: paused request bodies stay bounded until the consumer resumes',
    ignore: !h2Available(),
    timeout: 15000,
}, async () => {
    const requestSeen = Promise.withResolvers<{
        readableLength: number;
        readableHighWaterMark: number;
        pause(): unknown;
        resume(): unknown;
        on(event: string, listener: () => void): unknown;
    }>();
    const server = http2.createServer((request, response) => {
        const incoming = request as unknown as {
            readableLength: number;
            readableHighWaterMark: number;
            pause(): unknown;
            resume(): unknown;
            on(event: string, listener: () => void): unknown;
        };
        incoming.pause();
        requestSeen.resolve(incoming);
        incoming.on('end', () => response.end('ok'));
    });
    let session: http2.ClientHttp2Session | undefined;
    try {
        const port = await listenPort(server);
        const activeSession = session = http2.connect(`http://127.0.0.1:${port}`);
        await once(activeSession, 'connect');

        const outgoing = activeSession.request({
            ':method': 'POST',
            ':path': '/upload',
            ':scheme': 'http',
            ':authority': `127.0.0.1:${port}`,
        }, { endStream: false });
        const responseBody = new Promise<string>((resolve, reject) => {
            const chunks: Uint8Array[] = [];
            outgoing.on('data', (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)));
            outgoing.once('end', () => resolve(Buffer.concat(chunks).toString()));
            outgoing.once('error', reject);
        });

        const incoming = await requestSeen.promise;
        const chunk = Buffer.alloc(16 * 1024, 0x61);
        let uploadFinished = false;
        const waitForDrain = () => new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                outgoing.removeListener('drain', onDrain);
                outgoing.removeListener('error', onError);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onError = (error: Error) => { cleanup(); reject(error); };
            outgoing.once('drain', onDrain);
            outgoing.once('error', onError);
        });
        const upload = (async () => {
            for (let index = 0; index < 128; index++) {
                if (!outgoing.write(chunk)) await waitForDrain();
            }
            outgoing.end();
            uploadFinished = true;
        })();

        await withTimeout((async () => {
            while (incoming.readableLength < incoming.readableHighWaterMark) {
                await new Promise(resolve => setTimeout(resolve, 5));
            }
        })(), 2000, 'paused request reaching its high water mark');
        await new Promise(resolve => setTimeout(resolve, 150));
        ok(!uploadFinished, 'unread HTTP/2 input must stop the client upload at the request high water mark');
        ok(
            incoming.readableLength <= incoming.readableHighWaterMark + chunk.byteLength,
            `request buffer grew to ${incoming.readableLength} bytes at HWM ${incoming.readableHighWaterMark}`,
        );

        incoming.resume();
        await withTimeout(Promise.all([upload, responseBody]), 8000, 'resumed request body');
        strictEqual(await responseBody, 'ok');
    } finally {
        session?.destroy();
        await closeServer(server);
    }
});
