import { deepStrictEqual, strictEqual } from 'node:assert';
import { runCnoFixture } from './run-cno-fixture.ts';

function checkRejections(name: string, source: string, expected: string[]): void {
    const result = runCnoFixture('cno-ahrej-', name, `
        const seen = [];
        process.on('unhandledRejection', reason => seen.push(reason.message));
        process.on('exit', () => Deno.writeTextFileSync(process.argv[2], JSON.stringify(seen.sort())));
        ${source}
    `);
    strictEqual(result.status, 0, result.stderr);
    deepStrictEqual(JSON.parse(result.marker ?? 'null'), expected, result.stderr);
}

for (const mode of ['baseline', 'loaded', 'enabled']) {
    Deno.test('async_hooks: handled and unhandled chains report once per genuine rejection (' + mode + ')', () => {
        const setup = mode === 'baseline' ? '' : mode === 'loaded'
            ? "import 'node:async_hooks';"
            : "import { createHook } from 'node:async_hooks'; createHook({}).enable();";
        checkRejections(mode, `
            ${setup}
            const reject = name => Promise.reject(new Error(name));
            reject('handled').then(() => {}).catch(() => {});
            reject('deep-handled').then(() => {}).then(() => {}).then(() => {}).catch(() => {});
            reject('bare');
            reject('chain').then(() => {}).then(() => {});
            reject('hop').then(() => {});
            const late = reject('late').then(() => {});
            setImmediate(() => late.catch(() => {}));
        `, ['bare', 'chain', 'hop', 'late']);
    });
}

Deno.test('async_hooks: only the detached rejection in an HTTP listener is unhandled', () => {
    checkRejections('listener', `
        import 'node:async_hooks';
        import http from 'node:http';
        const server = http.createServer((request, response) => {
            Promise.reject(new Error('detached')).then(() => {});
            return Promise.reject(new Error('handled')).then(() => {}).catch(() => response.end('ok'));
        });
        server.on('error', error => { throw error; });
        server.listen(0, '127.0.0.1', () => {
            const request = http.get({ host: '127.0.0.1', port: server.address().port }, response => {
                response.on('end', () => server.close());
                response.resume();
            });
            request.on('error', error => { throw error; });
        });
    `, ['detached']);
});
