// Run with: node --test tests/cts/cli-lifecycle.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const sources = new Map();

async function compile(entry) {
    if (!sources.has(entry)) {
        sources.set(entry, build({
            absWorkingDir: repository,
            entryPoints: [entry], bundle: true, write: false, format: 'cjs', platform: 'node',
            define: { 'import.meta.use': '__test_use__' },
            plugins: [{
                name: 'inspector-host',
                setup(plugin) {
                    plugin.onResolve({ filter: /^\.\/main\/inspector$/ }, () => ({ path: 'inspector', namespace: 'fixture' }));
                    plugin.onLoad({ filter: /./, namespace: 'fixture' }, () => ({
                        contents: 'export const Inspector = __test_inspector__;',
                    }));
                },
            }],
        }).then(result => result.outputFiles[0].text));
    }
    return sources.get(entry);
}

async function fixture(entry, globals) {
    const module = { exports: {} };
    runInNewContext(await compile(entry), { module, exports: module.exports, ...globals });
    return module.exports;
}

async function bridgeFixture(t, { holdAttach = false } = {}) {
    const instances = [];
    const values = new Map();
    const evbus = {
        get(namespace, key) {
            return values.get(`${namespace}:${key}`);
        },
        set(namespace, key, value) {
            values.set(`${namespace}:${key}`, value);
        },
        delete(namespace, key) {
            values.delete(`${namespace}:${key}`);
        },
    };
    class Inspector {
        inspectorUrl = '';
        detached = false;
        constructor(options) {
            this.options = options;
            instances.push(this);
        }
        async attach() {
            if (holdAttach) await new Promise((resolve, reject) => {
                this.finishAttach = resolve;
                this.cancelAttach = reject;
            });
            if (this.detached) throw new Error('attach cancelled');
            this.inspectorUrl = 'ws://127.0.0.1/' + instances.indexOf(this);
        }
        async detach() {
            this.detached = true;
            this.inspectorUrl = '';
            this.cancelAttach?.(new Error('attach cancelled'));
        }
    }
    const { installInspectorBridge } = await fixture('src/inspector/bridge.ts', {
        __test_inspector__: Inspector,
        __test_use__: name => name === 'evbus' ? evbus : undefined,
    });
    const bridge = installInspectorBridge({ entryFile: 'fixture.ts' });
    t.after(() => bridge.dispose());
    return { bridge, instances };
}

test('inspector concurrent opens share loading and attach', async t => {
    const { bridge, instances } = await bridgeFixture(t);
    const urls = await Promise.all([bridge.open({ port: 1234 }), bridge.open({ port: 5678 })]);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].options.port, 1234);
    assert.equal(urls[0], urls[1]);
    assert.equal(bridge.url(), urls[0]);
});

test('inspector close during loading cancels construction and allows reopening', async t => {
    const { bridge, instances } = await bridgeFixture(t);
    const rejected = assert.rejects(bridge.open(), /Inspector bridge is closed/);
    await bridge.close();
    await rejected;
    assert.equal(instances.length, 0);
    assert.equal(bridge.url(), undefined);
    assert.equal(bridge.isActive(), false);
    assert.match(await bridge.open(), /^ws:/);
    assert.equal(instances.length, 1);
});

test('inspector disposal during loading cancels construction permanently', async t => {
    const { bridge, instances } = await bridgeFixture(t);
    const rejected = assert.rejects(bridge.open(), /Inspector bridge is closed/);
    await bridge.dispose();
    await rejected;
    assert.equal(instances.length, 0);
    await assert.rejects(bridge.open(), /Inspector bridge is closed/);
});

test('inspector close cancels an attach already in progress', async t => {
    const { bridge, instances } = await bridgeFixture(t, { holdAttach: true });
    const rejected = assert.rejects(bridge.open(), /attach cancelled/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(instances.length, 1);
    await bridge.close();
    await rejected;
    assert.equal(instances[0].detached, true);
    assert.equal(bridge.isActive(), false);
});

test('inspector can reopen while an earlier close is completing', async t => {
    const { bridge, instances } = await bridgeFixture(t);
    await bridge.open();
    const closing = bridge.close();
    const reopening = bridge.open();
    await closing;
    assert.match(await reopening, /^ws:/);
    assert.equal(instances.length, 2);
    assert.equal(instances[0].detached, true);
    assert.equal(instances[1].detached, false);
});

test('REPL configures raw VT input and restores normal mode', async () => {
    const modes = [];
    let failRestore = false;
    class TTY {
        size = { width: 80, height: 24 };
        constructor(fd) { this.fd = fd; }
        setRaw(enabled, cbreak) { rawModes.push([this.fd, enabled, cbreak]); }
        set mode(value) {
            if (failRestore) throw new Error('TTY is closing');
            modes.push([this.fd, value]);
        }
    }
    const rawModes = [];
    const native = {
        os: { STDIN_FILENO: 0, STDOUT_FILENO: 1, guessHandle: () => 'tty' },
        streams: { TTY },
        fs: {},
    };
    const { LineEditor } = await fixture('src/commands/repl/line-editor.ts', { __test_use__: name => native[name] });
    const editor = new LineEditor({}, { tty: true, output: new TTY(1) });
    assert.deepEqual(rawModes, [[0, true, true]]);
    assert.deepEqual(modes, []);
    editor.setTerminalMode(0);
    assert.deepEqual(modes, [[0, 0]]);
    failRestore = true;
    assert.throws(() => editor.setTerminalMode(0), /TTY is closing/);
});

test('REPL file input finalizes plain tails without committing incomplete editor state', async () => {
    let terminals = 0;
    const native = {
        os: { STDIN_FILENO: 0, STDOUT_FILENO: 1, guessHandle: () => 'file' },
        streams: { TTY: class { constructor() { terminals++; } } },
        fs: {},
    };
    const { LineEditor } = await fixture('src/commands/repl/line-editor.ts', { __test_use__: name => native[name] });
    const host = {
        config: { ps1: '', ps2: '', colors: false, showTime: false },
        multilineText: '', history: { resetCursor() {} },
        print() {}, flush() {},
    };
    for (const [input, expected, editorMode = false] of [
        ['', []],
        ['1+1', ['1+1']],
        ['1+\x1b[200~2\x1b[201~', ['1+2']],
        ['1+1\x1b', []],
        ['1+1\x1b[', []],
        ['1+1\x1b[200~+2', []],
        ['1+1\x11', []],
        ['1+1', [], true],
    ]) {
        const editor = new LineEditor(host, { tty: false });
        if (editorMode) editor.enterEditorMode();
        assert.deepEqual(Array.from(editor.readInput(input)), []);
        assert.deepEqual(Array.from(editor.readInput('', true)), expected, JSON.stringify({ input, editorMode }));
    }
    assert.equal(terminals, 0);
});

test('REPL editor repaints full-source syntax with shared output width and its fallback', async () => {
    let width = 4, sizeReads = 0;
    const output = { get size() {
        sizeReads++;
        if (width === null) throw new Error('TTY is closing');
        return { width, height: 24 };
    } };
    let printed = '';
    const host = {
        config: { ps1: '', ps2: '', colors: false, showTime: false },
        multilineText: '', history: { resetCursor() {} },
        print(value) { printed += value; }, flush() {},
    };
    const native = {
        os: { STDIN_FILENO: 0, guessHandle: () => 'file' },
        streams: { TTY: class { setRaw() {} } }, fs: {},
    };
    const { LineEditor } = await fixture('src/commands/repl/line-editor.ts', { __test_use__: name => native[name] });
    const editor = new LineEditor(host, { tty: true, output });
    assert.deepEqual(Array.from(editor.readInput('abcdef')), []);
    assert.ok(printed.endsWith('\x1b[3G'));
    width = 5;
    editor.render();
    assert.ok(printed.endsWith('\x1b[2G'));
    for (width of [0, -1, 1.5, NaN, null]) {
        editor.render();
        assert.ok(printed.endsWith('\x1b[2G'));
    }
    const redirected = new LineEditor(host, { tty: true });
    assert.deepEqual(Array.from(redirected.readInput('abcdef')), []);
    assert.ok(printed.endsWith('\x1b[7G'));
    const reads = sizeReads;
    new LineEditor(host, { tty: false, output }).beginLine();
    assert.equal(sizeReads, reads);

    const { JSColorizer } = await fixture('src/commands/repl/colorizer.ts');
    const colored = new LineEditor({
        ...host, colorizer: new JSColorizer(), multilineText: '(',
        config: { ...host.config, colors: true },
    }, { tty: true });
    for (const [input, expected, column] of [
        ['', '', 1],
        [') )', ') \x1b[0m\x1b[31m)\x1b[0m', 4],
        [').help', ').\x1b[0m\x1b[90mhelp\x1b[0m', 7],
        ['"汉😀"', '\x1b[96m"汉😀"\x1b[0m', 7],
    ]) {
        colored.clearLine();
        assert.deepEqual(Array.from(colored.readInput(input)), []);
        printed = '';
        colored.render();
        assert.equal(printed, '\r\x1b[J' + expected + '\x1b[J\x1b[' + column + 'G');
    }
});

async function replFixture(t, { startRead, stopRead, evaluationFactory, now = () => Date.now(), onExit } = {}) {
    let signal;
    let input;
    let outputs = 0;
    class TTY {
        size = { width: 80, height: 24 };
        mode = 0;
        constructor(_fd, readable) { if (readable) input = this; else outputs++; }
        setRaw() {}
        startRead() { startRead?.(); }
        stopRead() { stopRead?.(); }
        write() {}
    }
    const native = {
        os: {
            STDIN_FILENO: 0, STDOUT_FILENO: 1, guessHandle: () => 'tty',
            uname: () => ({ sysname: 'Linux' }),
            getenv() { throw new Error('unset'); },
            exit(code) {
                if (onExit) return onExit(code);
                throw new Error(`unexpected exit: ${code}`);
            },
        },
        streams: { TTY, TTY_MODE_NORMAL: 0 },
        text: { Decoder: TextDecoder },
        signals: {
            signals: { SIGINT: 2 },
            signal(_number, callback) { signal = callback; return { close() {}, ref() {}, unref() {} }; },
        },
        console: { log() {}, warn() {}, error() {} },
        engine: {
            encodeString: value => new TextEncoder().encode(value),
            createEvaluation: evaluationFactory,
            gc: { run() {} },
        },
        error: { errno: { EIO: -5 } },
        fs: { write() {} },
    };
    const TestDate = class extends Date { static now() { return now(); } };
    const { CnoRepl } = await fixture('src/commands/repl/runner.ts', {
        Date: TestDate,
        __test_use__: name => native[name],
    });
    const repl = new CnoRepl({ history: { resetCursor() {}, append() {}, close() {} } });
    assert.equal(outputs, 1);
    t.after(() => repl.cleanup());
    return { repl, input, interrupt: (targeted = false) => signal(targeted) };
}

test('REPL editor separates split bracketed paste from editor submission and cancellation', { timeout: 1000 }, async t => {
    const submitted = [];
    const { repl, input } = await replFixture(t, {
        evaluationFactory: () => ({
            run(source) { submitted.push(source()); return { value: undefined }; },
        }),
    });
    const session = repl.start();
    const encoder = new TextEncoder();
    const bytes = encoder.encode('.editor\n\x1b[200~"🍒"\r\n\x1b[201~+ "!"\n\x04.editor\nignored');
    for (const byte of bytes) input.onread(Uint8Array.of(byte), undefined);
    input.onread(encoder.encode('\x036*'), undefined);
    input.onread(encoder.encode('7\n.q\n'), undefined);
    await session;
    assert.deepEqual(submitted, ['"🍒"\n+ "!"\n', '6*7']);
});

test('REPL ignores delayed idle SIGINT during evaluation without poisoning debounce', { timeout: 1000 }, async t => {
    let resolveEvaluation;
    let notifyEvaluationStarted;
    let cancelCount = 0;
    let readCount = 0;
    let now = 1000;
    const exitCodes = [];
    const evaluationStarted = new Promise(resolve => { notifyEvaluationStarted = resolve; });
    const evaluationResult = new Promise(resolve => { resolveEvaluation = resolve; });
    let notifyInputRestarted;
    const inputRestarted = new Promise(resolve => { notifyInputRestarted = resolve; });
    const { repl, input, interrupt } = await replFixture(t, {
        now: () => now,
        onExit: code => exitCodes.push(code),
        startRead() {
            if (++readCount === 2) notifyInputRestarted();
        },
        evaluationFactory: () => ({
            run() {
                notifyEvaluationStarted();
                return evaluationResult;
            },
            cancel() { cancelCount++; },
        }),
    });
    const session = repl.start();
    input.onread(new TextEncoder().encode('1 + 1\n'), undefined);
    await evaluationStarted;

    interrupt(false);
    assert.equal(cancelCount, 0, 'an idle-time signal must not cancel a later evaluation');

    resolveEvaluation({ value: 2 });
    await inputRestarted;
    now += 100;
    interrupt(false);
    assert.deepEqual(exitCodes, [], 'a real empty-line Ctrl+C must still be the first press');
    assert.equal(cancelCount, 0);
    now += 100;
    interrupt(false);
    assert.deepEqual(exitCodes, [130], 'the next real empty-line Ctrl+C must trigger the double-press exit');
    input.onread(null, undefined);
    repl.cleanup();
    await session;
});

test('REPL finishes when restarting a canceled read finds a detached terminal', { timeout: 1000 }, async t => {
    let reads = 0;
    const { repl, interrupt } = await replFixture(t, {
        startRead() {
            if (++reads === 2) throw Object.assign(new Error('terminal detached'), { code: -5 });
        },
    });
    const session = repl.start();
    interrupt();
    await session;
    assert.equal(reads, 2);
});

test('REPL preserves read ownership when stopRead fails', { timeout: 1000 }, async t => {
    const failure = new Error('stopRead failed');
    let failStop = true;
    let stops = 0;
    const { repl, input, interrupt } = await replFixture(t, {
        stopRead() {
            stops++;
            if (failStop) throw failure;
        },
    });
    const session = repl.start();
    let thrown;
    try { interrupt(); } catch (error) { thrown = error; }
    failStop = false;
    input.onread(null, undefined);
    await session;
    assert.equal(thrown, failure);
    assert.equal(stops, 2);
});

for (const mode of ['file', 'tty']) {
    test(`REPL limits ${mode} input to one chunk during evaluation and reaches EOF`, { timeout: 1000 }, async t => {
        let release;
        let releaseTail;
        let notifyTailStarted;
        let evalCount = 0;
        const submitted = [];
        const evaluation = new Promise(resolve => { release = resolve; });
        const tailEvaluation = new Promise(resolve => { releaseTail = resolve; });
        const tailStarted = new Promise(resolve => { notifyTailStarted = resolve; });
        const chunks = [
            new TextEncoder().encode('await slow()\n2+2\n'),
            Uint8Array.of(...new TextEncoder().encode('1+1\n3+3//'), 0xe2, 0x82),
        ];
        let reads = 0;
        class TTY {
            size = { width: 80, height: 24 };
            mode = 0;
            setRaw() {}
            startRead() {
                const chunk = chunks[reads++];
                setImmediate(() => this.onread?.(chunk ?? null, undefined));
            }
            stopRead() {}
            write() {}
        }
        const native = {
            os: {
                STDIN_FILENO: 0, STDOUT_FILENO: 1,
                guessHandle: () => mode,
                uname: () => ({ sysname: 'Linux' }),
                getenv() { throw new Error('unset'); },
                exit(code) { throw new Error(`unexpected exit: ${code}`); },
            },
            streams: { TTY, TTY_MODE_NORMAL: 0 },
            text: { Decoder: TextDecoder },
            signals: { signals: { SIGINT: 2 }, signal() { return { close() {}, ref() {}, unref() {} }; } },
            console: { log() {}, warn() {}, error() {} },
            engine: {
                encodeString: value => new TextEncoder().encode(value),
                createEvaluation: () => ({
                    run(source) {
                        submitted.push(source());
                        if (++evalCount === 1) return evaluation.then(() => ({ value: 1 }));
                        if (evalCount === 4) {
                            notifyTailStarted();
                            return tailEvaluation.then(() => ({ value: 2 }));
                        }
                        return Promise.resolve({ value: 2 });
                    },
                    cancel() {},
                }),
                gc: { run() {} },
            },
            error: { errno: { EIO: -5 } },
            fs: {
                write(_fd, bytes) { return bytes.length; },
                read(_fd, buffer) {
                    const chunk = chunks[reads++];
                    if (!chunk) return 0;
                    buffer.set(chunk);
                    return chunk.length;
                },
            },
        };
        const { CnoRepl } = await fixture('src/commands/repl/runner.ts', { __test_use__: name => native[name] });
        const repl = new CnoRepl({ history: { resetCursor() {}, append() {}, close() {} } });
        t.after(() => repl.cleanup());
        let finished = false;
        const session = repl.start().then(() => { finished = true; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(reads, 1, `${mode}: input must stop after the line whose evaluation is pending`);
        assert.equal(evalCount, 1, 'the next line in the same chunk must wait for evaluation');
        release();
        if (mode === 'file') {
            await tailStarted;
            assert.equal(finished, false, 'EOF must wait for the unterminated tail evaluation');
            assert.equal(reads, 3);
            releaseTail();
        }
        await session;
        assert.equal(evalCount, mode === 'file' ? 4 : 3, 'TTY EOF must not submit unentered input');
        assert.deepEqual(submitted, mode === 'file'
            ? ['await slow()', '2+2', '1+1', '3+3//�']
            : ['await slow()', '2+2', '1+1']);
        assert.equal(reads, 3, `${mode}: second chunk and EOF must be reachable after evaluation`);
    });
}
