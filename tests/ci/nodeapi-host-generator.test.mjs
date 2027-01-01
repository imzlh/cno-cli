import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const generator = join(repository, 'circu.js/scripts/generate-nodeapi-host-def.mjs');

function parseMappings(source, pattern, label) {
    return source.trim().split(/\r?\n/).map(line => {
        const match = pattern.exec(line.trim());
        assert.ok(match, `${label}: invalid mapping ${line}`);
        return match.slice(1);
    });
}

function parseAssemblyMappings(assembly, architecture) {
    const blocks = architecture === 'x64'
        ? /^EXTERN (cno_nodeapi_host_target_\d+):QWORD\r?\nPUBLIC (cno_nodeapi_host_proxy_\d+)\r?\n(.*?) PROC\r?\n([\s\S]*?)^(.*?) ENDP$/gm
        : /^        IMPORT  (cno_nodeapi_host_target_\d+)\r?\n        EXPORT  (cno_nodeapi_host_proxy_\d+)\r?\n(.*?)\r?\n([\s\S]*?)(?=^        IMPORT |^        END$)/gm;
    return [...assembly.matchAll(blocks)].map(([, target, proxy, label, body, end]) => {
        assert.equal(label, proxy, `${architecture}: exported proxy must name its entry point`);
        const instructions = body.trim().split(/\r?\n/).map(line => line.trim().replace(/\s+/g, ' '));
        if (architecture === 'x64') {
            assert.equal(end, proxy, `${architecture}: proxy must end at its own ENDP`);
            assert.deepEqual(instructions, [`jmp QWORD PTR [${target}]`], proxy);
        } else {
            assert.deepEqual(instructions, [`LDR x16, =${target}`, 'LDR x16, [x16]', 'BR x16'], proxy);
        }
        return [proxy, target];
    });
}

test('Node-API host generator emits proxy bindings for x64 and ARM64', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'cno-nodeapi-generator-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const work = join(directory, 'work');
    const archive = join(directory, 'uv.lib');
    const nodeApi = join(directory, 'mod_nodeapi.c');
    const preloader = join(directory, 'dumpbin-preload.mjs');
    mkdirSync(work);
    writeFileSync(preloader, [
        "import childProcess from 'node:child_process';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const spawnSync = childProcess.spawnSync;',
        'childProcess.spawnSync = (command, ...args) => {',
        '    if (command !== "dumpbin.exe") return spawnSync(command, ...args);',
        '    return { status: 0, stdout: "uv_async_init\\nuv_loop_init\\nuv_queue_work\\nuv_async_init\\nuv__work_submit\\n", stderr: "" };',
        '};',
        'syncBuiltinESMExports();',
    ].join('\n'));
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
        const result = spawnSync(process.execPath, ['--import', preloader, ...args], { encoding: 'utf8' });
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
        const expected = names.map((name, index) => ({
            name, proxy: `cno_nodeapi_host_proxy_${index}`, target: `cno_nodeapi_host_target_${index}`,
        }));
        const shimLines = shimDef.trim().split(/\r?\n/);
        assert.deepEqual(shimLines.splice(0, 2), ['LIBRARY node.exe', 'EXPORTS']);
        assert.deepEqual(
            parseMappings(shimLines.join('\n'), /^(\w+)=(cno_nodeapi_host_proxy_\d+)$/, `${architecture} shim`),
            expected.map(({ name, proxy }) => [name, proxy]),
        );
        const bindingTable = bindings.match(/^static const CnoNodeApiHostBinding cno_nodeapi_host_bindings\[\] = \{\r?\n([\s\S]*?)^\};$/m);
        assert.ok(bindingTable, `${architecture}: missing binding table`);
        assert.deepEqual(
            parseMappings(bindingTable[1], /^\{"(\w+)", &(cno_nodeapi_host_target_\d+)\},$/, `${architecture} header`),
            expected.map(({ name, target }) => [name, target]),
        );
        const bindingCount = bindings.match(/^#define CNO_NODEAPI_HOST_BINDING_COUNT (\d+)$/m);
        assert.ok(bindingCount, `${architecture}: missing binding count`);
        assert.equal(Number(bindingCount[1]), expected.length);
        assert.equal(
            (bindings.match(/&cno_nodeapi_host_target_\d+/g) ?? []).length,
            expected.length,
            architecture + ' binding target count',
        );
        const declarationCount = pattern => [...assembly.matchAll(pattern)].length;
        if (architecture === 'x64') {
            assert.equal(declarationCount(/^EXTERN\s+.+$/gm), expected.length, 'x64 extern count');
            assert.equal(declarationCount(/^PUBLIC\s+.+$/gm), expected.length, 'x64 public count');
            assert.equal(declarationCount(/^cno_nodeapi_host_proxy_\d+ PROC$/gm), expected.length, 'x64 procedure count');
            assert.equal(declarationCount(/^cno_nodeapi_host_proxy_\d+ ENDP$/gm), expected.length, 'x64 procedure end count');
        } else {
            assert.equal(declarationCount(/^        IMPORT\s+.+$/gm), expected.length, 'ARM64 import count');
            assert.equal(declarationCount(/^        EXPORT\s+.+$/gm), expected.length, 'ARM64 export count');
            assert.equal(declarationCount(/^        END$/gm), 1, 'ARM64 end marker count');
        }
        assert.deepEqual(
            parseAssemblyMappings(assembly, architecture),
            expected.map(({ proxy, target }) => [proxy, target]),
        );
    }

    const args = [
        generator, archive, join(repository, 'circu.js/src/mod_nodeapi.c'),
        join(work, 'runtime-host.def'),
        join(work, 'runtime-shim.def'),
        join(work, 'runtime-bindings.h'),
        join(work, 'runtime-masm.asm'), 'x64',
    ];
    const result = spawnSync(process.execPath, ['--import', preloader, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const shim = readFileSync(args[4], 'utf8');
    const exported = new Set(shim.trim().split(/\r?\n/).slice(2).map(line => line.trim().split('=')[0]));
    for (const name of [
        'node_api_create_external_string_latin1',
        'node_api_create_external_string_utf16',
        'node_api_create_property_key_latin1',
        'node_api_create_property_key_utf8',
        'node_api_create_property_key_utf16',
        'node_api_create_buffer_from_arraybuffer',
    ]) {
        assert.ok(exported.has(name), `stable Node-API v10 export: ${name}`);
    }
    for (const name of [
        'node_api_post_finalizer',
        'node_api_create_object_with_properties',
        'node_api_set_prototype',
        'node_api_create_external_sharedarraybuffer',
        'node_api_is_sharedarraybuffer',
        'node_api_create_sharedarraybuffer',
    ]) {
        assert.ok(!exported.has(name), `experimental Node-API export: ${name}`);
    }
});
