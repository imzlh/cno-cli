// @cno-host: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

test('TTY progress retains setup phases completed between paint ticks', async () => {
    let paint;
    let output = '';
    let tty = true;
    const native = {
        os: { STDOUT_FILENO: 1, guessHandle: () => tty ? 'tty' : 'file' },
        engine: { encodeString: value => Buffer.from(value) },
        fs: { write: (_fd, bytes) => { output = Buffer.from(bytes).toString(); } },
        timers: {
            setInterval: callback => { paint = callback; return callback; },
            clearInterval: () => { paint = undefined; },
        },
    };
    const bundle = await build({
        absWorkingDir: fileURLToPath(new URL('../../', import.meta.url)),
        entryPoints: ['cts/src/utils/progress.ts'],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        define: { 'import.meta.use': '__test_use__' },
        plugins: [{
            name: 'progress-test-host',
            setup(plugin) {
                plugin.onResolve({ filter: /^\.\/(?:misc|env)$/ }, args => ({
                    path: args.path,
                    namespace: 'progress-test-host',
                }));
                plugin.onLoad({ filter: /.*/, namespace: 'progress-test-host' }, args => ({
                    contents: args.path === './misc'
                        ? 'export const fmtBytes = value => `${value} B`;'
                        : 'export const readEnv = () => undefined;',
                }));
            },
        }],
    });
    const module = { exports: {} };
    runInNewContext(bundle.outputFiles[0].text, {
        module,
        exports: module.exports,
        Buffer,
        __test_use__: name => native[name],
    });

    const progress = new module.exports.PrecacheProgress(6, 'Precaching', true);
    const labels = ['Node', 'Bun', 'Shared', 'http store'];
    for (const label of labels) {
        const key = `setup:${label}`;
        progress.startTask(key, label, true);
        progress.finishTask(key, undefined, '7 copied · 215 up-to-date · 0 stale → …/.cts/node');
    }
    const completionFrame = stripVTControlCharacters(output);
    for (const label of labels) assert.ok(completionFrame.includes(`✓ ${label} · 7 copied`), completionFrame);
    progress.startResolve('active');
    paint();

    const setupFrame = stripVTControlCharacters(output);
    assert.ok(setupFrame.includes('resolve active'), setupFrame);
    for (const label of labels) {
        assert.ok(setupFrame.includes(`✓ ${label}`), setupFrame);
        assert.ok(setupFrame.includes('7 copied'), setupFrame);
        assert.ok(setupFrame.includes('215 up-to-date'), setupFrame);
        assert.ok(setupFrame.includes('→ …/.cts/node'), setupFrame);
    }

    progress.collapseRetained('Polyfills', '4 phases, 12 copied, 840 up-to-date, 0 stale removed → …/.cts');
    const collapsedFrame = stripVTControlCharacters(output);
    assert.ok(collapsedFrame.includes('✓ Polyfills · 4 phases, 12 copied'), collapsedFrame);
    assert.equal(collapsedFrame.includes('✓ Node ·'), false, collapsedFrame);

    progress.onDownloadProgress('download')(10, 10);
    progress.finishTask('download');
    paint();
    const downloadFrame = stripVTControlCharacters(output);
    assert.ok(downloadFrame.includes('downloaded 1'), downloadFrame);
    assert.ok(downloadFrame.includes('✓ fetch download'), downloadFrame);
    assert.ok(downloadFrame.includes('✓ Polyfills · 4 phases'), downloadFrame);

    for (let index = 0; index < 8; index++) progress.startResolve(`pending-${index}`);
    progress.startResolve('failed');
    progress.finishTask('failed', 'offline');
    paint();
    const crowdedFrame = stripVTControlCharacters(output);
    assert.ok(crowdedFrame.includes('✗ resolve failed offline'), crowdedFrame);
    assert.ok(crowdedFrame.includes('offline'), crowdedFrame);
    assert.ok(crowdedFrame.includes('resolve active'), crowdedFrame);
    assert.ok(crowdedFrame.includes('resolve pending-0'), crowdedFrame);
    assert.ok(crowdedFrame.includes('✓ Polyfills · 4 phases'), crowdedFrame);
    assert.equal(crowdedFrame.trimEnd().split('\n').length, 7);
    assert.equal(crowdedFrame.includes('✓ fetch download'), false, crowdedFrame);

    progress.startTask('empty-error', 'empty error');
    progress.finishTask('empty-error', '');
    paint();
    const emptyErrorFrame = stripVTControlCharacters(output);
    assert.ok(emptyErrorFrame.includes('✗ empty error'), emptyErrorFrame);
    assert.equal(emptyErrorFrame.includes('✓ empty error'), false, emptyErrorFrame);

    progress.pause();
    assert.equal(paint, undefined);
    progress.startResolve('after-pause');
    paint();
    const resumedFrame = stripVTControlCharacters(output);
    assert.ok(resumedFrame.includes('resolve after-pause'), resumedFrame);
    for (const label of labels) assert.equal(resumedFrame.includes(label), false, resumedFrame);
    assert.equal(resumedFrame.includes('offline'), false, resumedFrame);

    progress.stop();
    assert.equal(paint, undefined);
    progress.startResolve('stopped');
    assert.equal(paint, undefined);

    tty = false;
    const pipedModule = { exports: {} };
    runInNewContext(bundle.outputFiles[0].text, {
        module: pipedModule,
        exports: pipedModule.exports,
        Buffer,
        __test_use__: name => native[name],
    });
    const piped = new pipedModule.exports.PrecacheProgress(6, 'Precaching', true);
    piped.startTask('setup:Node', 'Node', true);
    piped.finishTask('setup:Node', undefined, '7 copied, 215 up-to-date, 0 stale removed → …/.cts/node');
    assert.match(stripVTControlCharacters(output), /✓ Node · 7 copied, 215 up-to-date, 0 stale removed → …\/\.cts\/node/);
    piped.stop();
});
