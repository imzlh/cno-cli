import { strictEqual } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';
import { joinPaths, toFileUrl } from '../../cts/src/utils/path.ts';
import { LockStore } from '../../cts/src/lock.ts';
import { prepareLocalSetupSource } from './_cache-command.ts';

const decoder = new TextDecoder();

Deno.test('cache command: subdirectories rebuild older locks and preserve newer or unused locks', async () =>
    withPosixTempDir('cache-nested-legacy-lock', async root => {
        const project = join(root, 'project');
        const nested = join(project, 'src');
        const cacheDir = join(root, 'cache');
        const lockPath = join(project, 'cts.lock');
        const backupPath = lockPath + '.bak';
        const dependency = joinPaths(project, 'dependency.ts');
        const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
        mkdirSync(nested, { recursive: true });
        prepareLocalSetupSource(nested);
        writeFileSync(join(project, 'deno.json'), JSON.stringify({ imports: { dependency: './dependency.ts' } }));
        writeFileSync(dependency, 'export const value = 1;\n');
        const seed = new LockStore(project, false);
        seed.setModule({ specPath: 'npm:legacy@1.0.0/index.js', localPath: dependency, fileKind: 'source' });
        seed.close();
        const original = readFileSync(lockPath);
        original.writeUInt32BE(0, 60);
        writeFileSync(lockPath, original);

        const cache = async () => {
            const output = await new Deno.Command(execPath, {
                args: ['cache', '--silent', '--no-oxc', '--ignore-scripts', `--cache-dir=${cacheDir}`],
                cwd: nested,
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            return { code: output.code, text: decoder.decode(output.stdout) + decoder.decode(output.stderr) };
        };
        const rebuilt = await cache();
        strictEqual(rebuilt.code, 0, rebuilt.text);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);
        strictEqual(existsSync(join(nested, 'cts.lock')), false);
        const lock = new LockStore(project, true);
        try {
            strictEqual(lock.findModuleSpecsByPrefix('file:').some(spec => lock.getModule(spec)?.localPath === dependency), true);
        } finally {
            lock.close();
        }
        const reopened = await cache();
        strictEqual(reopened.code, 0, reopened.text);
        strictEqual(reopened.text.includes('unsupported lock schema'), false, reopened.text);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);

        const future = readFileSync(lockPath);
        const expectedVersion = future.readUInt32BE(60);
        future.writeUInt32BE(expectedVersion + 1, 60);
        writeFileSync(lockPath, future);
        const newer = await cache();
        strictEqual(newer.code, 1, newer.text);
        strictEqual(newer.text.includes(`found ${expectedVersion + 1}, expected ${expectedVersion}`), true, newer.text);
        strictEqual(newer.text.includes('use a newer cno'), true, newer.text);
        strictEqual(Buffer.compare(readFileSync(lockPath), future), 0);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);

        writeFileSync(join(project, 'deno.json'), '{}\n');
        writeFileSync(lockPath, original);
        const empty = await cache();
        strictEqual(empty.code, 1, empty.text);
        strictEqual(empty.text.includes('No imports'), true, empty.text);
        strictEqual(Buffer.compare(readFileSync(lockPath), original), 0);
        strictEqual(Buffer.compare(readFileSync(backupPath), original), 0);
    }));

Deno.test('cache command: absolute entry discovers its project config and runs frozen outside the invocation cwd', async () =>
    withPosixTempDir('cache-absolute-entry-config', async root => {
        const caller = join(root, 'caller');
        const project = join(root, 'project');
        const cacheDir = join(root, 'cache');
        const entry = join(project, 'src', 'main.ts');
        const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
        mkdirSync(caller, { recursive: true });
        mkdirSync(join(project, 'src'), { recursive: true });
        writeFileSync(join(caller, 'deno.json'), JSON.stringify({
            imports: { 'configured-dependency': './wrong-dependency.ts' },
        }));
        writeFileSync(join(project, 'deno.json'), JSON.stringify({
            imports: { 'configured-dependency': './dependency.ts' },
        }));
        writeFileSync(join(project, 'dependency.ts'), 'export const configured = true;\n');
        writeFileSync(join(project, 'src', 'relative.ts'), 'export const relative = true;\n');
        writeFileSync(entry, `
            import { createRequire } from 'node:module';
            import { configured } from 'configured-dependency';
            import { relative } from './relative.ts';
            const lexical = require('configured-dependency');
            const request = 'configured-dependency';
            const required = createRequire(import.meta.url)(request);
            console.log('FROZEN:' + (configured && relative && lexical === required));
        `);
        const linkedEntry = join(caller, 'linked #entry.ts');
        const linkedSuffix = '?cache=1#entry';
        const cacheEntries = [entry];
        let linked = false;
        try {
            symlinkSync(entry, linkedEntry, 'file');
            linked = true;
        } catch (error) {
            if (Deno.build.os !== 'windows') throw error;
        }
        if (linked) cacheEntries.unshift(linkedEntry, toFileUrl(linkedEntry) + linkedSuffix);

        const output = await new Deno.Command(execPath, {
            args: ['cache', '--no-oxc', `--cache-dir=${cacheDir}`, ...cacheEntries],
            cwd: caller,
            env: {
                CTS_SILENT: 'false',
                ALL_PROXY: '', HTTPS_PROXY: '', HTTP_PROXY: '',
                all_proxy: '', https_proxy: '', http_proxy: '',
                NO_PROXY: '*', no_proxy: '*',
            },
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);

        strictEqual(output.code, 0, text);
        strictEqual(text.includes('modules cached'), true, text);
        strictEqual(/(?:Node|Bun|Shared) polyfills:|polyfills ready at:|@cnojs\/http@\S+ store:/.test(text), false, text);
        for (const source of ['node/fs/index.ts', 'bun/index.ts', 'utils/path.ts']) {
            strictEqual(existsSync(join(cacheDir, source)), true, source);
        }
        strictEqual(existsSync(join(project, 'cts.lock')), true, 'lock belongs to the entry project');
        strictEqual(existsSync(join(caller, 'cts.lock')), false, 'invocation cwd does not own the entry lock');
        if (linked) {
            const lock = new LockStore(project, true);
            try {
                strictEqual(lock.getModule(toFileUrl(Deno.realPathSync(entry)) + linkedSuffix) !== undefined, true,
                    'file URL entries retain query/hash identity at the real source path');
                strictEqual(lock.getModule(toFileUrl(linkedEntry)), undefined,
                    'the symlink must not create a separate execution identity');
            } finally {
                lock.close();
            }
        }

        const run = (target = entry) => new Deno.Command(execPath, {
            args: ['run', '--silent', '--no-oxc', '--frozen', `--cache-dir=${cacheDir}`, target],
            cwd: caller,
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const frozen = await run();
        strictEqual(frozen.code, 0, decoder.decode(frozen.stderr));
        strictEqual(decoder.decode(frozen.stdout).trim(), 'FROZEN:true');
        if (linked) {
            for (const target of [linkedEntry, toFileUrl(linkedEntry) + linkedSuffix, toFileUrl(entry) + linkedSuffix]) {
                const frozenLink = await run(target);
                strictEqual(frozenLink.code, 0, decoder.decode(frozenLink.stderr));
                strictEqual(decoder.decode(frozenLink.stdout).trim(), 'FROZEN:true');
            }
        }

        writeFileSync(entry, `import ${JSON.stringify(join(project, 'dependency.ts'))};\n`);
        const missingEdge = await run();
        strictEqual(missingEdge.code, 1, decoder.decode(missingEdge.stdout) + decoder.decode(missingEdge.stderr));
        strictEqual(decoder.decode(missingEdge.stderr).includes('Resolved edge not in lock'), true,
            decoder.decode(missingEdge.stderr));
    }));
