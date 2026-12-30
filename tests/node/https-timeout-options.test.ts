import { strictEqual, throws } from 'node:assert';
import * as https from 'node:https';

const ssl = import.meta.use('ssl');

Deno.test('https: server timeout defaults follow requestTimeout', () => {
    const { cert, key } = ssl.createSelfSignedCert({ commonName: '127.0.0.1', days: 1 });
    const create = (options: { headersTimeout?: number; requestTimeout?: number } = {}) =>
        https.createServer({ cert, key, ...options }, () => {});

    const defaults = create();
    strictEqual(defaults.requestTimeout, 300_000);
    strictEqual(defaults.headersTimeout, 60_000);

    const disabled = create({ requestTimeout: 0 });
    strictEqual(disabled.requestTimeout, 0);
    strictEqual(disabled.headersTimeout, 0);

    const short = create({ requestTimeout: 100 });
    strictEqual(short.requestTimeout, 100);
    strictEqual(short.headersTimeout, 100);

    const explicit = create({ requestTimeout: 100, headersTimeout: 50 });
    strictEqual(explicit.headersTimeout, 50);

    const independentDeadlines = create({ requestTimeout: 0, headersTimeout: 101 });
    strictEqual(independentDeadlines.headersTimeout, 101);
    throws(() => create({ requestTimeout: 125, headersTimeout: 5000 }), { code: 'ERR_OUT_OF_RANGE' });
    throws(() => create({ requestTimeout: 100.5 }), { code: 'ERR_OUT_OF_RANGE' });
    throws(() => create({ headersTimeout: -1 }), { code: 'ERR_OUT_OF_RANGE' });
});
