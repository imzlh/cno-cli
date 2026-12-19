import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const generator = join(repository, 'circu.js/scripts/generate-nodeapi-host-def.mjs');

test('Node-API host generator emits proxy bindings for x64 and ARM64', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'cno-nodeapi-generator-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const tools = join(directory, 'tools');
    const work = join(directory, 'work');
    const archive = join(directory, 'uv.lib');
    const nodeApi = join(directory, 'mod_nodeapi.c');
    const dumpbin = join(tools, 'dumpbin.exe');
    const split = process.platform === 'win32' ? ';' : delimiter;
    const pathName = Object.keys(process.env).find(name => name.toLowerCase() === 'path') ?? 'PATH';
    const env = { ...process.env, [pathName]: `${tools}${split}${process.env[pathName] ?? ''}` };
    mkdirSync(tools);
    mkdirSync(work);
    writeFileSync(dumpbin, '#!/bin/sh\nprintf "%s\\n" "uv_async_init" "uv_loop_init" "uv_queue_work"\n');
    chmodSync(dumpbin, 0o755);
    writeFileSync(archive, 'fixture');
    writeFileSync(nodeApi, [
        'NAPI_EXTERN napi_status NAPI_CDECL napi_get_last_error_info(void);',
        'NAPI_EXTERN napi_status NAPI_CDECL napi_create_object(void);',
    ].join('\n'));

    for (const architecture of ['x64', 'arm64']) {
        const output = architecture === 'x64' ? 'nodeapi-host-masm.asm' : 'nodeapi-host-armasm64.asm';
        const args = [
            generator, archive, nodeApi,
            join(work, `${architecture}-host.def`),
            join(work, `${architecture}-shim.def`),
            join(work, `${architecture}-bindings.h`),
            join(work, output), architecture,
        ];
        const result = spawnSync(process.execPath, args, { encoding: 'utf8', env });
        assert.equal(result.status, 0, result.stderr || result.error?.message);

        const hostDef = readFileSync(args[3], 'utf8');
        const shimDef = readFileSync(args[4], 'utf8');
        const bindings = readFileSync(args[5], 'utf8');
        const assembly = readFileSync(args[6], 'utf8');
        const names = [
            'napi_create_object', 'napi_get_last_error_info',
            'uv_async_init', 'uv_loop_init', 'uv_queue_work',
        ];
        assert.deepEqual(hostDef.trim().split(/\r?\n/), [
            'EXPORTS', '    uv_async_init', '    uv_loop_init', '    uv_queue_work',
        ]);
        assert.match(shimDef, /^LIBRARY node\.exe\nEXPORTS/m);
        assert.match(shimDef, /napi_get_last_error_info=cno_nodeapi_host_proxy_\d+/);
        assert.match(shimDef, /uv_async_init=cno_nodeapi_host_proxy_\d+/);
        assert.doesNotMatch(shimDef, /cno\.exe|cjs\.exe/);
        assert.match(bindings, /CNO_NODEAPI_HOST_BINDING_COUNT 5/);
        for (const [index, name] of names.entries()) {
            const target = 'cno_nodeapi_host_target_' + index;
            const proxy = 'cno_nodeapi_host_proxy_' + index;
            assert.ok(shimDef.includes('    ' + name + '=' + proxy), architecture + ' shim is missing ' + name);
            assert.ok(bindings.includes('    {"' + name + '", &' + target + '},'), architecture + ' binding is missing ' + name);
            const start = assembly.indexOf(architecture === 'x64'
                ? 'PUBLIC ' + proxy
                : '        IMPORT  ' + target);
            assert.notEqual(start, -1, architecture + ' assembly is missing ' + proxy);
            const block = assembly.slice(start, start + 240);
            if (architecture === 'x64') {
                assert.ok(block.includes(proxy + ' PROC'));
                assert.ok(block.includes('jmp QWORD PTR [' + target + ']'));
            } else {
                assert.ok(block.includes('IMPORT  ' + target));
                assert.ok(block.includes('LDR     x16, =' + target));
                assert.ok(block.includes('BR      x16'));
            }
        }
        for (const name of names) assert.match(shimDef, new RegExp(`^    ${name}=`, 'm'));
        assert.equal((bindings.match(/&cno_nodeapi_host_target_\d+/g) ?? []).length, names.length);
        if (architecture === 'x64') {
            assert.equal((assembly.match(/^PUBLIC cno_nodeapi_host_proxy_\d+/gm) ?? []).length, names.length);
            assert.match(assembly, /jmp QWORD PTR \[cno_nodeapi_host_target_/);
        } else {
            assert.equal((assembly.match(/^        EXPORT  cno_nodeapi_host_proxy_\d+/gm) ?? []).length, names.length);
            assert.match(assembly, /IMPORT  cno_nodeapi_host_target_/);
            assert.match(assembly, /BR      x16/);
        }
    }
});
