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
    let now = 0;
    const Clock = class extends Date { static now() { return now; } };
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
        Date: Clock,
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

    now = 600;
    progress.onDownloadProgress('download')(6000, 12000);
    paint();
    assert.ok(stripVTControlCharacters(output).includes('10000 B/s'), output);
    progress.finishTask('download');
    paint();
    const downloadFrame = stripVTControlCharacters(output);
    assert.ok(downloadFrame.includes('downloaded 1'), downloadFrame);
    assert.ok(downloadFrame.includes('✓ fetch download'), downloadFrame);
    assert.ok(downloadFrame.includes('✓ Polyfills · 4 phases'), downloadFrame);
    const nextDownload = progress.onDownloadProgress('next-download');
    now = 1200;
    nextDownload(6000, 12000);
    paint();
    assert.ok(stripVTControlCharacters(output).includes('10000 B/s'), output);
    now = 1800;
    nextDownload(1200, 12000);
    paint();
    assert.ok(stripVTControlCharacters(output).includes('2000 B/s'), output);
    now = 2400;
    nextDownload(4200, 12000);
    paint();
    assert.ok(stripVTControlCharacters(output).includes('5000 B/s'), output);
    const concurrentDownload = progress.onDownloadProgress('concurrent-download');
    now = 2500;
    concurrentDownload(100000, 200000, 100000);
    now = 2600;
    concurrentDownload(1000, 2000, 1000);
    now = 2700;
    concurrentDownload(100000, 200000, 0);
    now = 3000;
    concurrentDownload(1000, 2000, 0);
    paint();
    assert.ok(stripVTControlCharacters(output).includes(`${101000 / 0.6} B/s`), output);
    now = 3100;
    concurrentDownload(100000, 200000, 0);
    now = 3200;
    concurrentDownload(1000, 2000, 0);
    now = 3300;
    concurrentDownload(100000, 200000, 0);
    now = 3600;
    nextDownload(4200, 12000);
    paint();
    assert.equal(stripVTControlCharacters(output).includes(' B/s'), false, output);
    progress.finishTask('concurrent-download');
    progress.finishTask('next-download');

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

    now = 3900;
    progress.onDownloadProgress('pending-download')(1500, 3000);
    progress.pause();
    assert.equal(paint, undefined);
    progress.startResolve('after-pause');
    paint();
    const resumedFrame = stripVTControlCharacters(output);
    assert.ok(resumedFrame.includes('resolve after-pause'), resumedFrame);
    for (const label of labels) assert.equal(resumedFrame.includes(label), false, resumedFrame);
    assert.equal(resumedFrame.includes('offline'), false, resumedFrame);
    assert.equal(resumedFrame.includes(' B/s'), false, resumedFrame);
    now = 4500;
    progress.onDownloadProgress('after-pause')(3000, 6000);
    paint();
    assert.ok(stripVTControlCharacters(output).includes('5000 B/s'), output);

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
        Date: Clock,
        __test_use__: name => native[name],
    });
    const piped = new pipedModule.exports.PrecacheProgress(6, 'Precaching', true);
    piped.startTask('setup:Node', 'Node', true);
    piped.finishTask('setup:Node', undefined, '7 copied, 215 up-to-date, 0 stale removed → …/.cts/node');
    assert.match(stripVTControlCharacters(output), /✓ Node · 7 copied, 215 up-to-date, 0 stale removed → …\/\.cts\/node/);
    piped.stop();
});
