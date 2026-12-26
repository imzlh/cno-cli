import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { Buffer } from 'node:buffer';
import { basename, join } from 'node:path';
import { jsonLine, outputOf, prepareCache, prepareLocalSetupSource, runCno } from '../_helpers/bun-cli.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { memoryImportWasm } from '../_helpers/wasm.ts';

const offline = ['--cached-only', '--no-http', '--no-jsr', '--no-oxc'];

Deno.test({ name: 'bun cli: configured loaders survive frozen resolution without changing ordinary cno imports', timeout: 90000 }, async () => {
    await withTempDir('bun-loaders', async root => {
        const cache = join(root, 'cache');
        prepareLocalSetupSource(root);
        const options = [...offline, '--lock-dir=' + root];
        Deno.writeTextFileSync(join(root, 'bunfig.toml'),
            '[loader]\n".fancy" = "ts"\n".raw" = "text"\n".data" = "json"\n".asset" = "file"\n');
        Deno.writeFileSync(join(root, '图片 1.asset'), new Uint8Array([0, 255, 128]));
        Deno.writeTextFileSync(join(root, 'value.data'), '{"answer":42}');
        Deno.writeTextFileSync(join(root, 'label.raw'), 'literal text');
        Deno.writeTextFileSync(join(root, 'config.toml'),
            '[app]\nenabled = true\nwhen = 1979-05-27\nnotANumber = nan\n');
        Deno.writeTextFileSync(join(root, 'mod.fancy'),
            "import value from './value.data'; export const answer: number = value.answer;");
        const entry = join(root, 'entry.ts');
        Deno.writeTextFileSync(entry, `
            import * as mod from './mod.fancy';
            import source from './mod.fancy' with { type: 'text' };
            import label from './label.raw';
            import config, * as settings from './config.toml';
            import asset, * as file from './图片 1.asset';
            import bytes from './图片 1.asset' with { type: 'bytes' };
            if (label instanceof Uint8Array) {
                console.log('ORDINARY:' + JSON.stringify({
                    bytes: mod.default instanceof Uint8Array && config instanceof Uint8Array && asset instanceof Uint8Array,
                }));
            } else console.log('LOADERS:' + JSON.stringify({
                answer: mod.answer, label, enabled: config.app.enabled,
                named: settings.app === config.app, when: config.app.when,
                nan: Number.isNaN(config.app.notANumber),
                typed: source.includes('answer: number'),
                identity: mod === await import('./mod.fancy') && mod === require('./mod.fancy'),
                asset, bytes: [...bytes],
                sameFile: file.__esModule && file === await import('./图片 1.asset') && file === require('./图片 1.asset'),
            }));
        `);
        const cached = await runCno(['cache', '--bun', '--conditions=module-sync', ...options, entry], root, cache);
        strictEqual(cached.code, 0, outputOf(cached));
        const frozen = await runCno(['bun', 'run', '--conditions=module-sync', ...options, '--frozen', entry], root, cache);
        strictEqual(frozen.code, 0, outputOf(frozen));
        deepStrictEqual(jsonLine(frozen, 'LOADERS:'), {
            answer: 42, label: 'literal text', enabled: true, named: true,
            when: '1979-05-27', nan: true, typed: true, identity: true,
            asset: join(root, '图片 1.asset'), bytes: [0, 255, 128], sameFile: true,
        });
        const ordinary = ['--conditions=bun', 'run', ...options];
        const incompatible = await runCno([...ordinary, '--frozen', entry], root, cache);
        ok(incompatible.code !== 0 && outputOf(incompatible).includes('Resolved edge not in lock'), outputOf(incompatible));
        const plain = await runCno([...ordinary, entry], root, cache);
        strictEqual(plain.code, 0, outputOf(plain));
        strictEqual(jsonLine(plain, 'ORDINARY:').bytes, true);
        const recached = await runCno(['--conditions=bun', 'cache', ...options, entry], root, cache);
        strictEqual(recached.code, 0, outputOf(recached));
        const replay = await runCno([...ordinary, '--frozen', entry], root, cache);
        strictEqual(replay.code, 0, outputOf(replay));
        strictEqual(jsonLine(replay, 'ORDINARY:').bytes, true);
    });
});

Deno.test({ name: 'bun cli: repeatable loader flags preserve setup modules and stop at the entry', timeout: 90000 }, async () => {
    await withTempDir('bun-loader-flags', async root => {
        const cache = join(root, 'cache');
        prepareCache(cache);
        Deno.writeTextFileSync(join(root, 'note.ts'), 'not TypeScript');
        Deno.writeTextFileSync(join(root, 'asset.txt'), 'not JavaScript');
        Deno.writeTextFileSync(join(root, 'config.data'), '{"prefix":"custom"}');
        Deno.writeTextFileSync(join(root, 'value.fancy'), 'export const value: number = 7;');
        const entry = join(root, 'entry.js');
        Deno.writeTextFileSync(entry, `
            import Bun from 'bun';
            import { basename } from 'node:path';
            import note from './note.ts';
            import path from './asset.txt';
            import text from './asset.txt' with { type: 'text' };
            import config from './config.data';
            import { value } from './value.fancy';
            console.log('FLAGS:' + JSON.stringify({
                note, value, prefix: basename('dir/' + config.prefix), builtin: Bun === globalThis.Bun, args: Deno.args,
                path, text,
            }));
        `);
        const run = await runCno([
            'bun', 'run', ...offline, '--no-lock', '-l', '.ts:text', '--loader=.data:json', '--loader', '.fancy:ts',
            '--loader=.txt:file', entry, '--loader=.ts:js',
        ], root, cache);
        strictEqual(run.code, 0, outputOf(run));
        deepStrictEqual(jsonLine(run, 'FLAGS:'), {
            note: 'not TypeScript', value: 7, prefix: 'custom', builtin: true, args: ['--loader=.ts:js'],
            path: join(root, 'asset.txt'), text: 'not JavaScript',
        });
    });
});

Deno.test({ name: 'bun cli: packs retain custom Wasm edges, virtual file paths and source views', timeout: 90000 }, async () => {
    await withTempDir('bun-loader-pack', async root => {
        const project = join(root, 'project');
        const cache = join(root, 'cache');
        prepareCache(cache);
        Deno.mkdirSync(project);
        Deno.writeTextFileSync(join(project, 'bunfig.toml'),
            '[define]\nPACK_VALUE = "17"\n[loader]\n".binary" = "wasm"\n".provider" = "ts"\n".settings" = "toml"\n".asset" = "file"\n');
        Deno.writeFileSync(join(project, 'logo 1.asset'), new Uint8Array([0, 255, 128]));
        Deno.writeTextFileSync(join(project, 'app.settings'), 'title = "offline"\nnotANumber = nan\n');
        Deno.writeTextFileSync(join(project, 'mem.provider'),
            'const initial: number = PACK_VALUE; export const memory = new WebAssembly.Memory({ initial });');
        Deno.writeFileSync(join(project, 'mod.binary'), memoryImportWasm('./mem.provider'));
        const entry = join(project, 'entry.js');
        Deno.writeTextFileSync(entry, `
            import { memory } from './mod.binary';
            import provider from './mem.provider' with { type: 'text' };
            import settings from './app.settings';
            import source from './app.settings' with { type: 'text' };
            import logo from './logo 1.asset';
            import bytes from './logo 1.asset' with { type: 'bytes' };
            console.log('PACK:' + JSON.stringify({
                title: settings.title, nan: Number.isNaN(settings.notANumber), source,
                size: memory.buffer.byteLength, raw: provider.includes('PACK_VALUE'),
                logo, bytes: [...bytes],
            }));
        `);
        const pack = join(root, 'offline.jspack');
        const packed = await runCno(['pack', '--bun', ...offline, '--no-lock', '--out=' + pack, entry], project, cache);
        strictEqual(packed.code, 0, outputOf(packed));
        strictEqual(Buffer.from(Deno.readFileSync(pack)).includes(basename(root)), false);
        Deno.removeSync(project, { recursive: true });
        const result = await runCno([
            'bun', 'run', ...offline, '--no-lock', '--loader=.provider:text', '--loader=.settings:text',
            '--loader=.asset:text', '--define=PACK_VALUE:99', pack,
        ], root, cache);
        strictEqual(result.code, 0, outputOf(result));
        deepStrictEqual(jsonLine(result, 'PACK:'), {
            title: 'offline', nan: true, source: 'title = "offline"\nnotANumber = nan\n', size: 17 * 65536, raw: true,
            logo: 'pack:/logo%201.asset', bytes: [0, 255, 128],
        });
    });
});
