import { strictEqual, throws } from 'node:assert';
import * as http from 'node:http';

Deno.test('http: headersTimeout defaults to min(requestTimeout, 60000)', () => {
    const defaults = http.createServer(() => {});
    strictEqual(defaults.headersTimeout, 60_000);

    const shortRequestTimeout = http.createServer({ requestTimeout: 125 }, () => {});
    strictEqual(shortRequestTimeout.headersTimeout, 125);

    const explicitHeadersTimeout = http.createServer({ requestTimeout: 125, headersTimeout: 100 }, () => {});
    strictEqual(explicitHeadersTimeout.headersTimeout, 100);

    const disabledRequestTimeout = http.createServer({ requestTimeout: 0, headersTimeout: 100 }, () => {});
    strictEqual(disabledRequestTimeout.requestTimeout, 0);
    strictEqual(disabledRequestTimeout.headersTimeout, 100);

    throws(() => http.createServer({ requestTimeout: 125, headersTimeout: 5000 }), { code: 'ERR_OUT_OF_RANGE' });
    throws(() => http.createServer({ requestTimeout: 100.5 }), { code: 'ERR_OUT_OF_RANGE' });
    throws(() => http.createServer({ headersTimeout: -1 }), { code: 'ERR_OUT_OF_RANGE' });
});
