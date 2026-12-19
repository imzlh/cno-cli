import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { withServer } from '../_helpers/network.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage: npm configuration expands project values independently of cwd and lock directory', timeout: 45000 }, async () => {
    await withTempDir('cli-exec-project-cache', async (root) => {
        const scope = `@cno-exec-cache-${Deno.pid}-${Date.now().toString(36)}`;
        const packageName = `${scope}/tool`;
        const metadataPath = `/project/${packageName}`;
        const tarballPath = '/project-archive/package.tgz';
        const hostToken = 'host-fixture-token';
        const projectToken = 'project-fixture-token';
        const files = {
            'package.json': JSON.stringify({ name: packageName, version: '1.0.0', main: './index.js', bin: './cli.js' }),
            'cli.js': 'console.log("EXEC:" + JSON.stringify({ cwd: process.cwd(), cache: process.env.CTS_CACHE_DIR }));\n',
            'index.js': 'export const marker = "PROJECT";\n',
        };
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
        const shasum = createHash('sha1').update(tarball).digest('hex');
        const requests: string[] = [];
        const server = createServer((req, res) => {
            const requestPath = decodeURIComponent(req.url ?? '');
            requests.push(requestPath);
            res.setHeader('Connection', 'close');
            const expectedToken = requestPath === metadataPath ? projectToken : hostToken;
            if (req.headers.authorization !== `Bearer ${expectedToken}`) {
                res.writeHead(401);
                res.end();
                return;
            }
            if (requestPath === metadataPath) {
                const address = server.address();
                if (!address || typeof address === 'string') throw new Error('registry has no TCP address');
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({
                    versions: {
                        '1.0.0': {
                            version: '1.0.0',
                            dist: { tarball: `http://127.0.0.1:${address.port}${tarballPath}`, shasum },
                        },
                    },
                    'dist-tags': { latest: '1.0.0' },
                }));
            } else if (requestPath === tarballPath) {
                res.end(tarball);
            } else {
                res.writeHead(404);
                res.end();
            }
        });
        await withServer(server, async (port) => {
            const env = {
                NPM_CONFIG_REGISTRY: `http://127.0.0.1:${port}/fallback`,
                CNO_TEST_NPM_REGISTRY: `http://127.0.0.1:${port}/project`,
                CNO_TEST_NPM_AUTH_HOST: `127.0.0.1:${port}`,
                CNO_TEST_NPM_HOST_AUTH: hostToken,
                CNO_TEST_NPM_PROJECT_AUTH: projectToken,
                CTS_REQUEST_TIMEOUT: '2000',
                NODE_OPTIONS: '',
                HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
                http_proxy: '', https_proxy: '', all_proxy: '',
                NO_PROXY: '*', no_proxy: '*',
            };
            await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({
                dependencies: { 'unrelated-project-dependency': '1.0.0' },
            }));
            const localPackageDir = join(root, 'node_modules', packageName);
            await Deno.mkdir(localPackageDir, { recursive: true });
            await Deno.writeTextFile(join(localPackageDir, 'package.json'), JSON.stringify({
                name: packageName, version: '1.0.0', main: './index.js', bin: './cli.js',
            }));
            await Deno.writeTextFile(join(localPackageDir, 'index.js'), 'export const marker = "LOCAL";\n');
            await Deno.writeTextFile(join(localPackageDir, 'cli.js'), 'throw new Error("local binary must not run");\n');
            for (const mode of ['flag', 'environment']) {
                const auth = [
                    '//${CNO_TEST_NPM_AUTH_HOST}/:_authToken="${CNO_TEST_NPM_HOST_AUTH}"',
                    "//${CNO_TEST_NPM_AUTH_HOST}/project/:_authToken='${CNO_TEST_NPM_PROJECT_AUTH}'",
                ];
                if (mode === 'environment') auth.reverse();
                await Deno.writeTextFile(join(root, '.npmrc'), [
                    `${scope}:registry=${env.NPM_CONFIG_REGISTRY}`,
                    `${scope}:registry=\${CNO_TEST_NPM_REGISTRY} # project mirror`,
                    ...auth.map(line => `${line.slice(0, line.indexOf('='))}=stale`),
                    ...auth,
                    '',
                ].join('\n'));
                const cacheDir = `cache-${mode}`;
                const lockDir = `lock-${mode}`;
                const args = [`--lock-dir=${lockDir}`, 'exec'];
                if (mode === 'flag') args.push(`--cache-dir=${cacheDir}`);
                args.push(`npm:${packageName}@1.0.0`);
                const result = await runCno(args, root, {
                    ...env,
                    CTS_CACHE_DIR: cacheDir,
                });
                strictEqual(result.code, 0, result.stdout + result.stderr);
                const output = result.stdout.split(/\r?\n/).find(line => line.startsWith('EXEC:'));
                ok(output, result.stdout);
                deepStrictEqual(JSON.parse(output.slice('EXEC:'.length)), { cwd: root, cache: cacheDir });
                ok(existsSync(join(root, cacheDir, 'npm', `${packageName}@1.0.0`, 'cli.js')));
                ok(existsSync(join(root, lockDir, 'cts.lock')));
                ok(!existsSync(join(root, cacheDir, 'npm', 'unrelated-project-dependency@1.0.0')));
            }
            await Deno.remove(join(root, 'node_modules'), { recursive: true });

            const nested = join(root, 'src');
            const caller = join(root, 'caller');
            await Deno.mkdir(nested);
            await Deno.mkdir(caller);
            await Deno.writeTextFile(join(caller, 'package.json'), '{}');
            await Deno.writeTextFile(join(root, 'package.json'), JSON.stringify({
                dependencies: { [packageName]: '1.0.0' },
            }));
            const decoyConfig = `${scope}:registry=${env.NPM_CONFIG_REGISTRY}\n`;
            await Deno.writeTextFile(join(nested, '.npmrc'), decoyConfig);
            await Deno.writeTextFile(join(caller, '.npmrc'), decoyConfig);
            const entry = join(nested, 'main.ts');
            const standalone = join(root, 'standalone.ts');
            await Deno.writeTextFile(standalone, `
                const os = import.meta.use('os');
                os.args.splice(1, os.args.length - 1, ...Deno.args);
                await import(${JSON.stringify(new URL('../../cts/main.ts', import.meta.url).href)});
            `);
            await Deno.writeTextFile(entry, `
                Deno.chdir(${JSON.stringify(caller)});
                const specifier = ${JSON.stringify(`npm:${packageName}@1.0.0`)};
                const { marker } = await import(specifier);
                console.log("LOADED:" + marker);
            `);
            for (const context of [
                { name: 'nested', cwd: nested, entry: 'main.ts', cacheEntries: [] },
                { name: 'external', cwd: caller, entry, cacheEntries: [entry] },
            ]) {
                const lockDir = join(root, `lock-${context.name}`);
                await Deno.mkdir(lockDir);
                await Deno.writeTextFile(join(lockDir, '.npmrc'), decoyConfig);
                const lockFlag = `--lock-dir=${lockDir}`;
                const cached = await runCno([
                    'cache', `--cache-dir=${join(root, `cache-${context.name}`)}`, lockFlag, ...context.cacheEntries,
                ], context.cwd, env);
                strictEqual(cached.code, 0, cached.stdout + cached.stderr);
                ok(existsSync(join(lockDir, 'cts.lock')));

                const runCacheDir = join(root, `run-cache-${context.name}`);
                const executed = await runCno([
                    'run', `--cache-dir=${runCacheDir}`, '--no-lock', context.entry,
                ], context.cwd, env);
                strictEqual(executed.code, 0, executed.stdout + executed.stderr);
                strictEqual(executed.stdout.trim(), 'LOADED:PROJECT');
                ok(existsSync(join(runCacheDir, 'npm', `${packageName}@1.0.0`, 'index.js')));
            }
            for (const context of [
                { name: 'nested', cwd: nested, entry: 'main.ts' },
                { name: 'external', cwd: caller, entry },
                { name: 'url', cwd: caller, entry: pathToFileURL(entry).href },
            ]) {
                const cacheDir = join(root, `standalone-cache-${context.name}`);
                const executed = await runCno([
                    'run', '--no-lock', standalone, 'run', '--no-lock',
                    `--lock-dir=${join(root, 'lock-external')}`, context.entry,
                ], context.cwd, { ...env, CTS_CACHE_DIR: cacheDir });
                strictEqual(executed.code, 0, executed.stdout + executed.stderr);
                strictEqual(executed.stdout.trim(), 'LOADED:PROJECT');
                ok(existsSync(join(cacheDir, 'npm', `${packageName}@1.0.0`, 'index.js')));
            }
            strictEqual(requests.filter(path => path === metadataPath).length, 9);
            strictEqual(requests.filter(path => path === tarballPath).length, 9);
            strictEqual(requests.some(path => path.startsWith('/fallback/')), false);
            strictEqual(requests.some(path => path.includes('unrelated-project-dependency')), false);
        });
    });
});
