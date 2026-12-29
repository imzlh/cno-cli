// @cno-host: false
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const bundle = await build({
    absWorkingDir: repository,
    entryPoints: ['cts/src/pack/integrity.ts'],
    bundle: true, write: false, format: 'cjs', platform: 'node',
    define: { 'import.meta.use': '__test_use__' },
    plugins: [{
        name: 'pack-io-path',
        setup(plugin) {
            plugin.onResolve({ filter: /^\.\.\/utils\/path$/ }, () => ({
                path: 'dirname', namespace: 'pack-io-path',
            }));
            plugin.onLoad({ filter: /./, namespace: 'pack-io-path' }, () => ({
                contents: 'export const dirname = __test_dirname__;',
            }));
        },
    }],
});

function fixture(context, fault, identical = false) {
    const directory = fs.mkdtempSync(join(tmpdir(), 'cno-pack-io-'));
    const target = join(directory, 'artifact.jspack');
    const replacement = Buffer.from('complete replacement artifact');
    const original = identical ? replacement : Buffer.from('healthy previous artifact');
    fs.writeFileSync(target, original);
    const calls = [];
    const descriptors = new Set();
    const openDescriptors = new Set();
    const failure = new Error(`injected ${fault} failure`);
    const collision = Buffer.from('temporary file owned by another writer');
    const concurrent = Buffer.from('destination published by another writer');
    let openError;
    let renameError;
    let writes = 0;
    let closes = 0;
    context.after(() => {
        for (const descriptor of openDescriptors) fs.closeSync(descriptor);
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const native = {
        open(path, flags, mode) {
            calls.push({ type: 'open', path, flags, mode });
            if (fault === 'collision') fs.writeFileSync(path, collision);
            let descriptor;
            try { descriptor = fs.openSync(path, flags, mode); }
            catch (error) { openError = error; throw error; }
            descriptors.add(descriptor);
            openDescriptors.add(descriptor);
            return descriptor;
        },
        write(descriptor, bytes) {
            calls.push({ type: 'write', descriptor });
            if (fault === 'write' && ++writes === 2) throw failure;
            return fs.writeSync(descriptor, bytes, 0, Math.min(4, bytes.byteLength));
        },
        fsync(descriptor) {
            calls.push({ type: 'fsync', descriptor });
            if (fault === 'fsync') throw failure;
            fs.fsyncSync(descriptor);
        },
        close(descriptor) {
            calls.push({ type: 'close', descriptor });
            if (fault === 'close' && ++closes === 1) throw failure;
            fs.closeSync(descriptor);
            openDescriptors.delete(descriptor);
        },
        rename(source, destination) {
            calls.push({ type: 'rename', source, destination });
            if (fault === 'concurrent') fs.writeFileSync(target, concurrent);
            if (['publish', 'identical', 'concurrent'].includes(fault)) throw failure;
            try { fs.renameSync(source, destination); }
            catch (error) { renameError = error; throw error; }
        },
        unlink(path) {
            calls.push({ type: 'unlink', path });
            fs.unlinkSync(path);
        },
        lstat(path) {
            const stat = fs.lstatSync(path);
            return { size: stat.size, isFile: stat.isFile() };
        },
        readFile: fs.readFileSync,
    };
    const module = { exports: {} };
    runInNewContext(bundle.outputFiles[0].text, {
        module,
        exports: module.exports,
        __test_dirname__: dirname,
        __test_use__(name) {
            if (name === 'fs') return native;
            if (name === 'crypto') return { randomUUID };
            if (name === 'algorithm') return { bytesEqual: (left, right) => Buffer.from(left).equals(right) };
            throw new Error(`Unexpected native module: ${name}`);
        },
    }, { filename: 'pack-integrity.cjs' });
    const api = module.exports;
    return {
        directory, target, original, replacement, calls, descriptors, openDescriptors,
        failure, collision, concurrent,
        get openError() { return openError; },
        get renameError() { return renameError; },
        files: () => fs.readdirSync(directory).sort(),
        run(kind) {
            const ensureParent = path => fs.mkdirSync(path, { recursive: true });
            if (kind === 'buffered') {
                api.writeAtomically(target, replacement, ensureParent);
            } else {
                api.writeAtomicallyStreamed(target, descriptor => {
                    if (fault === 'body') {
                        api.writeAll(descriptor, replacement.subarray(0, 4));
                        throw failure;
                    }
                    api.writeAll(descriptor, replacement);
                }, ensureParent, identical ? replacement : undefined);
            }
        },
    };
}

function assertClosed(fixture, count = 1) {
    assert.equal(fixture.openDescriptors.size, 0, 'temporary descriptor remains open');
    assert.equal(fixture.descriptors.size, count);
    for (const descriptor of fixture.descriptors) {
        assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
    }
}

function assertClean(fixture, files = [basename(fixture.target)]) {
    assertClosed(fixture);
    assert.deepEqual(fixture.files(), [...files].sort(), 'unexpected temporary file remains');
}

function assertSingleRename(fixture) {
    const renames = fixture.calls.filter(call => call.type === 'rename');
    assert.equal(renames.length, 1, 'publication must not retry or park the destination');
    assert.equal(renames[0].source, fixture.calls.find(call => call.type === 'open').path);
    assert.equal(renames[0].destination, fixture.target);
    assert.equal(fixture.calls.some(call => call.type === 'unlink' && call.path === fixture.target), false);
}

for (const kind of ['buffered', 'streamed']) {
    test(`${kind} pack writes preserve files and release resources across failures`, async context => {
        const faults = kind === 'streamed' ? ['write', 'body', 'fsync', 'close'] : ['write', 'fsync', 'close'];
        for (const fault of faults) {
            await context.test(`${fault} failure before publication`, context => {
                const state = fixture(context, fault);
                assert.throws(() => state.run(kind), error => error === state.failure);
                assert.deepEqual(fs.readFileSync(state.target), state.original);
                assert.equal(state.calls.some(call => call.type === 'rename'), false);
                assert.equal(state.calls.filter(call => call.type === 'close').length, fault === 'close' ? 2 : 1);
                assertClean(state);
            });
        }

        await context.test('short writes complete before fsync, close, and publication', context => {
            const state = fixture(context);
            state.run(kind);
            assert.deepEqual(fs.readFileSync(state.target), state.replacement);
            const actions = state.calls.map(call => call.type);
            assert.ok(actions.filter(type => type === 'write').length > 1);
            assert.ok(actions.lastIndexOf('write') < actions.indexOf('fsync'));
            assert.deepEqual(actions.filter(type => ['fsync', 'close', 'rename'].includes(type)),
                ['fsync', 'close', 'rename']);
            const opened = state.calls.find(call => call.type === 'open');
            assert.equal(dirname(opened.path), state.directory);
            assert.equal(opened.flags, 'wx');
            assert.equal(opened.mode, 0o600);
            assertSingleRename(state);
            assertClean(state);
        });

        await context.test('matching destination survives the first publication failure', context => {
            const state = fixture(context, 'identical', true);
            state.run(kind);
            assert.deepEqual(fs.readFileSync(state.target), state.original);
            assertSingleRename(state);
            assertClean(state);
        });

        for (const destination of ['existing', 'missing', 'concurrent']) {
            await context.test(`publication failure preserves the ${destination} destination`, context => {
                const state = fixture(context, destination === 'concurrent' ? 'concurrent' : 'publish');
                if (destination === 'missing') fs.unlinkSync(state.target);
                assert.throws(() => state.run(kind), error => error === state.failure);
                assertSingleRename(state);
                if (destination === 'missing') assert.equal(fs.existsSync(state.target), false);
                else assert.deepEqual(fs.readFileSync(state.target),
                    destination === 'concurrent' ? state.concurrent : state.original);
                assertClean(state, destination === 'missing' ? [] : [basename(state.target)]);
            });
        }

        await context.test('a destination directory retains the native rename failure', context => {
            const state = fixture(context);
            fs.unlinkSync(state.target);
            fs.mkdirSync(state.target);
            const child = join(state.target, 'retained');
            fs.writeFileSync(child, state.original);
            assert.throws(() => state.run(kind), error => error === state.renameError);
            assert.deepEqual(fs.readFileSync(child), state.original);
            assertSingleRename(state);
            assertClean(state);
        });

        await context.test('native rename replaces a symlink without changing its referent', context => {
            const state = fixture(context);
            const referent = join(state.directory, 'referent');
            fs.renameSync(state.target, referent);
            try { fs.symlinkSync(referent, state.target, 'file'); }
            catch (error) {
                if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
                context.skip(`file symlinks unavailable: ${error.code}`);
                return;
            }
            state.run(kind);
            assert.equal(fs.lstatSync(state.target).isSymbolicLink(), false);
            assert.deepEqual(fs.readFileSync(state.target), state.replacement);
            assert.deepEqual(fs.readFileSync(referent), state.original);
            assertSingleRename(state);
            assertClean(state, [basename(state.target), basename(referent)]);
        });

        await context.test('exclusive-open collision never removes another writer temporary file', context => {
            const state = fixture(context, 'collision');
            assert.throws(() => state.run(kind), error => error === state.openError && error.code === 'EEXIST');
            const temporary = state.calls.find(call => call.type === 'open').path;
            assert.deepEqual(fs.readFileSync(temporary), state.collision);
            assert.deepEqual(fs.readFileSync(state.target), state.original);
            assert.deepEqual(state.calls.map(call => call.type), ['open']);
            assertClosed(state, 0);
            assert.deepEqual(state.files(), [basename(state.target), basename(temporary)].sort());
        });
    });
}
