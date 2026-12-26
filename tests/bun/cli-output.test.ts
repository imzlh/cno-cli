import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { jsonLine, outputOf, prepareCache, runCno } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'bun cli: only top-level server exports start a listener and consume the print result', timeout: 90000 }, async () => {
    await withTempDir('bun-serve-entry', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const run = (args: string[], production = false) => runCno(args, root, cache, {
            BUN_ENV: '', NODE_ENV: production ? 'production' : 'development', BUN_PORT: '', PORT: '', NODE_PORT: '',
        });
        const options = `{
            hostname: '127.0.0.1',
            fetch(request, server) {
                if (this !== server) throw new Error('unexpected fetch receiver');
                return new Response('SERVED:' + new URL(request.url).pathname);
            },
        }`;
        const setup = `
            const serve = Bun.serve;
            Bun.serve = function (options) {
                if (this !== Bun) throw new Error('unexpected serve receiver');
                const server = serve(options);
                const timeout = setTimeout(() => Deno.exit(30), 10000);
                queueMicrotask(async () => {
                    try {
                        const response = await fetch(new URL('/entry', server.url));
                        console.log(await response.text());
                    } finally {
                        await server.stop(true);
                        clearTimeout(timeout);
                    }
                });
                return server;
            };
            Deno.env.set('NODE_ENV', 'development');
        `;
        Deno.writeTextFileSync(join(root, 'server.ts'), setup + 'export default await Promise.resolve(' + options + ');');
        Deno.writeTextFileSync(join(root, 'server.cjs'), setup + 'module.exports = ' + options + ';');
        for (const args of [
            ['bun', '--silent', '--port=0', './server.ts'],
            ['bun', 'run', '--port=0', './server.cjs'],
            ['bun', '--port=0', '-p', setup + 'export default ' + options + '; 42;'],
        ]) {
            const production = args.includes('-p');
            const result = await run(args, production);
            strictEqual(result.code, 0, outputOf(result));
            const [banner, response, ...rest] = result.stdout.trim().split(/\r?\n/);
            const prefix = production ? 'Started server: ' : 'Started development server: ';
            ok(banner.startsWith(prefix + 'http://127.0.0.1:'), outputOf(result));
            ok(Number(new URL(banner.slice(prefix.length)).port) > 0, outputOf(result));
            strictEqual(response, 'SERVED:/entry', outputOf(result));
            strictEqual(rest.length, 0, outputOf(result));
        }
        Deno.writeTextFileSync(join(root, 'other.ts'), 'export default { get fetch() { throw new Error("not the entry"); } };');
        Deno.writeTextFileSync(join(root, 'other.test.ts'), 'export { default } from "./other.ts"; test("ok", () => {});');
        for (const args of [
            ['run', './other.ts'], ['bun', 'test', './other.test.ts'],
            ['bun', '-r', './other.ts', '-e', 'import "./other.ts"; export default { fetch() {}, stop() {} };'],
            ['bun', '-e', 'export default Promise.resolve({ fetch() {} });'],
            ['bun', '-e', 'export default { routes: {} };'],
        ]) {
            const result = await run(args);
            strictEqual(result.code, 0, outputOf(result));
            ok(!result.stdout.includes('Started '), outputOf(result));
        }
        const invalid = await run(['bun', './other.ts']);
        ok(invalid.code !== 0 && invalid.stderr.includes('not the entry'), outputOf(invalid));
    });
});

Deno.test({ name: 'bun cli: serve resolves the startup port before preloads and honors explicit zero', timeout: 90000 }, async () => {
    await withTempDir('bun-serve-port', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const address = { hostname: '127.0.0.1', port: 0 };
        const reserved = Deno.listen(address);
        try {
            const unavailable = String(reserved.addr.port);
            const env = { BUN_PORT: '', PORT: '', NODE_PORT: '' };
            Deno.writeTextFileSync(join(root, 'init.ts'), `Deno.env.set('BUN_PORT', '${unavailable}');`);
            Deno.writeTextFileSync(join(root, 'server.ts'), `
                const server = Bun.serve({
                    hostname: '127.0.0.1',
                    port: Deno.args.includes('explicit') ? 0 : undefined,
                    fetch() { return new Response('ok'); },
                });
                try {
                    console.log({ startup: { nested: { marker: 'expanded' } } });
                    console.log('PORT:' + JSON.stringify({ port: server.port, url: server.url.port }));
                } finally {
                    await server.stop(true);
                }
            `);
            Deno.writeTextFileSync(join(root, 'worker.ts'), `
                import { Worker } from 'node:worker_threads';
                const worker = new Worker(new URL('./server.ts', import.meta.url));
                const timer = setTimeout(() => { void worker.terminate(); process.exitCode = 1; }, 30000);
                worker.once('error', error => { console.error(error); process.exitCode = 1; });
                worker.once('exit', code => { clearTimeout(timer); if (code) process.exitCode = code; });
            `);
            const probe = async (options: string[], variables: Record<string, string>, args: string[] = []) => {
                const result = await runCno(['bun', ...options, './server.ts', ...args], root, cache, { ...env, ...variables });
                strictEqual(result.code, 0, `${JSON.stringify({ options, variables, args })}: ${outputOf(result)}`);
                const binding = jsonLine(result, 'PORT:');
                ok(typeof binding.port === 'number' && binding.port > 0);
                strictEqual(binding.url, String(binding.port));
                return binding.port;
            };
            const config = join(root, 'bunfig.toml');
            const defaults = 'preload = "./init.ts"\n[console]\ndepth = 1\n[serve]\nport = ';
            Deno.writeTextFileSync(config, defaults + unavailable);
            await probe(['--port=0'], {});
            await probe(['--port', unavailable], { NODE_PORT: '0' });
            await probe([], { BUN_PORT: 'invalid', PORT: '0', NODE_PORT: unavailable });
            await probe([], { BUN_PORT: '0', PORT: unavailable, NODE_PORT: unavailable });
            const worker = await runCno(['bun', './worker.ts'], root, cache, { ...env, BUN_PORT: '0' });
            strictEqual(worker.code, 0, outputOf(worker));
            ok(worker.stdout.includes('startup') && !worker.stdout.includes('expanded'), outputOf(worker));
            ok(Number(jsonLine(worker, 'PORT:').port) > 0, outputOf(worker));
            const available = await probe([], { BUN_PORT: unavailable }, ['explicit']);
            Deno.writeTextFileSync(config, defaults + (available + 0.75));
            strictEqual(await probe([], {}), available);
        } finally {
            reserved.close();
        }
    });
});

Deno.test({ name: 'bun cli: console depth respects placeholders, explicit dir depth and ordinary cno defaults', timeout: 30000 }, async () => {
    await withTempDir('bun-console-depth', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        const config = join(root, 'bunfig.toml');
        Deno.writeTextFileSync(config, '[console]\ndepth = 1.5\n');
        Deno.writeTextFileSync(join(root, 'log.ts'), `
            const value = { one: { two: { three: { leaf: 42 } } } };
            console.log('object:', value);
            console.info('inspect: %o %O', value, value);
            console.warn('coercions: %% %s %d %j', value, [7], value);
            console.log({ literal: '%s' }, 'preserved');
            console.dir(value);
            console.log('explicit:');
            console.dir(value, { depth: 3 });
        `);
        const cases: [string[], number, number][] = [
            [['bun'], 0, 0],
            [['bun', '--no-config'], 4, 0],
            [['bun', 'run', '--console-depth=0'], 4, 4],
            [['run'], 4, 2],
        ];
        for (const [command, expanded, leaves] of cases) {
            const result = await runCno([...command, './log.ts'], root, cache);
            strictEqual(result.code, 0, outputOf(result));
            const [general, explicit] = result.stdout.split('explicit:');
            strictEqual(general.match(/three/g)?.length ?? 0, expanded, outputOf(result));
            strictEqual(general.match(/leaf/g)?.length ?? 0, leaves, outputOf(result));
            ok(explicit.includes('leaf') && general.includes('%s') && general.includes('preserved'), outputOf(result));
            strictEqual(result.stderr.trim(), 'coercions: % [object Object] 7 {"one":{"two":{"three":{"leaf":42}}}}');
        }
        for (const option of ['--port=65536', '--port=1.5', '--console-depth=-1', '--console-depth=65536']) {
            const result = await runCno(['bun', option, './log.ts'], root, cache, { BUN_PORT: '0' });
            ok(result.code !== 0 && result.stderr.includes(option.split('=')[0]), outputOf(result));
            strictEqual(result.stdout, '', outputOf(result));
        }
        for (const setting of ['[serve]\nport = "8080"', '[console]\ndepth = false']) {
            Deno.writeTextFileSync(config, setting);
            const result = await runCno(['bun', './log.ts'], root, cache);
            ok(result.code !== 0 && result.stderr.includes('bunfig.toml'), outputOf(result));
            strictEqual(result.stdout, '', outputOf(result));
        }
    });
});
