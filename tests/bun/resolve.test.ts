import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { join, resolve as resolvePath } from 'node:path';
import { getCtsBridge } from '../../cno/src/node/_internal/cts-bridge.ts';
import { resolve, resolveSync } from '../../cno/src/bun/resolve.ts';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test('Bun resolve returns a host-formatted path for local modules', async () => {
    await withTempDir('bun-resolve-path', async root => {
        const entry = join(root, 'entry.mjs');
        await Deno.writeTextFile(entry, 'export default 1;');
        strictEqual(resolveSync('./entry.mjs', root), entry);
        strictEqual(await resolve('./entry.mjs', root), entry);
    });
});

Deno.test('Bun resolve wrapper passes a directory as a synthetic importer and returns the bridge result', async () => {
    const bridge = getCtsBridge()!;
    const previous = bridge.resolveEsmForInspection;
    const calls: Array<[string, string, boolean]> = [];
    bridge.resolveEsmForInspection = (spec: string, parent: string, esm: boolean) => {
        calls.push([spec, parent, esm]);
        return 'node:fs';
    };
    try {
        strictEqual(resolveSync('fs', '/tmp/project'), 'node:fs');
        strictEqual(await resolve('fs', '/tmp/project'), 'node:fs');
        const importer = resolvePath('/tmp/project/__bun_resolve__.js');
        deepStrictEqual(calls, [['fs', importer, true], ['fs', importer, true]]);
        throws(() => Reflect.apply(resolveSync, undefined, []), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'Expected a specifier and a from path' });
        throws(() => Reflect.apply(resolveSync, undefined, [undefined]), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'specifier must be a string' });
        throws(() => Reflect.apply(resolveSync, undefined, ['fs']), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'Expected a from path' });
        await rejects(Reflect.apply(resolve, undefined, ['fs']), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
        throws(() => resolveSync('fs', '/tmp/project', null as unknown as boolean), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'esm must be a boolean' });
        throws(() => Reflect.apply(resolveSync, undefined, ['fs', '/tmp/project', undefined]), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'esm must be a boolean' });
        throws(() => Reflect.apply(resolveSync, undefined, [null, '/tmp/project', 'bad']), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'specifier must be a string' });
        throws(() => Reflect.apply(resolveSync, undefined, ['fs', null, 'bad']), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'from must be a string' });
        strictEqual(resolveSync('fs', '/tmp/project', false), 'node:fs');
        strictEqual(resolveSync('fs', '/tmp/project', true), 'node:fs');
        strictEqual(resolveSync(1, 2), 'node:fs');
        deepStrictEqual(calls.slice(-3).map(([spec, , mode]) => [spec, mode]), [
            ['fs', false],
            ['fs', true],
            ['1', true],
        ]);
        throws(() => resolveSync(Symbol('fs'), '/tmp/project'), { name: 'TypeError', message: 'Cannot convert a symbol to a string' });
        const coercions: string[] = [];
        throws(() => resolveSync({ [Symbol.toPrimitive]: () => Symbol('fs') }, '/tmp/project'), {
            name: 'TypeError',
            message: 'Cannot convert a symbol to a string',
        });
        throws(() => resolveSync({ toString: () => { coercions.push('specifier'); return 'fs'; } }, Symbol('/tmp/project')), {
            name: 'TypeError',
            message: 'Cannot convert a symbol to a string',
        });
        deepStrictEqual(coercions, ['specifier']);
        const invalid = Object.assign(new Error('invalid'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
        bridge.resolveEsmForInspection = () => { throw invalid; };
        throws(() => resolveSync('invalid', '/tmp', false), error => error === invalid);
        throws(() => resolveSync('', '/tmp'), { name: 'ResolveMessage', code: 'ERR_MODULE_NOT_FOUND', message: "Cannot find module '' imported from /tmp" });
        await rejects(resolve('', '', false), { name: 'ResolveMessage', code: 'MODULE_NOT_FOUND', message: "Cannot find module ''", requireStack: [] });
        bridge.resolveEsmForInspection = () => { throw Object.assign(new Error('missing'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' }); };
        for (const esm of [true, false]) {
            throws(() => resolveSync('node:missing', '/tmp', esm), {
                name: 'ResolveMessage', code: 'ERR_UNKNOWN_BUILTIN_MODULE', message: 'No such built-in module: node:missing',
            });
        }
        bridge.resolveEsmForInspection = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
        for (const [spec, parent, message] of [
            ['pkg/sub', '/tmp', "Cannot find package 'pkg' imported from /tmp"],
            ['@scope/pkg/sub', '/', "Cannot find package '@scope/pkg' imported from /"],
            ['./missing', '/tmp', "Cannot find module './missing' imported from /tmp"],
            ['pkg', '', "Cannot find package 'pkg' from ''"],
            ['pkg/sub', '', "Cannot find module 'pkg/sub' from ''"],
        ] as const) {
            const expected = { name: 'ResolveMessage', code: 'ERR_MODULE_NOT_FOUND', message };
            throws(() => resolveSync(spec, parent), expected);
            await rejects(resolve(spec, parent), expected);
        }
        throws(() => resolveSync('pkg/sub', '/', false), {
            name: 'ResolveMessage', code: 'MODULE_NOT_FOUND', message: "Cannot find module 'pkg/sub'\nRequire stack:\n- /", requireStack: ['/'],
        });
        await rejects(resolve('./missing', '', false), {
            name: 'ResolveMessage', code: 'MODULE_NOT_FOUND', message: "Cannot find module './missing'", requireStack: [],
        });
    } finally {
        bridge.resolveEsmForInspection = previous;
    }
});
