import assert from 'node:assert/strict';
import { ArrayBufferSink } from '../../cno/src/bun/array-buffer-sink.ts';
import { shadowBufferGetters } from '../_helpers/bun-parser';

const test = Deno.test;

type SinkResult = number | ArrayBuffer | Uint8Array;

const bytes = (value: SinkResult): number[] => {
    assert.notEqual(typeof value, 'number');
    return [...(value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer))];
};

function asView(value: SinkResult): Uint8Array {
    if (!(value instanceof Uint8Array)) throw new assert.AssertionError({ message: 'expected a Uint8Array' });
    return value;
}

function started(options?: Parameters<ArrayBufferSink['start']>[0]): ArrayBufferSink {
    const sink = new ArrayBufferSink();
    sink.start(options);
    return sink;
}

test('bun: ArrayBufferSink end() returns an exactly sized result of the configured type', () => {
    for (const asUint8Array of [false, true]) {
        for (const text of ['', 'hi']) {
            const sink = started(asUint8Array ? { asUint8Array, highWaterMark: 1024 } : undefined);
            assert.equal(sink.write(text), text.length);
            const result = sink.end();
            assert.deepEqual(bytes(result), [...new TextEncoder().encode(text)]);
            if (asUint8Array) {
                const view = asView(result);
                assert.equal(view.byteOffset, 0);
                assert.equal(view.buffer.byteLength, text.length);
            } else {
                assert.ok(result instanceof ArrayBuffer);
            }
        }
    }
});

test('bun: ArrayBufferSink write() accepts strings, buffers and views and returns byte counts', () => {
    const sink = started();
    assert.equal(sink.write(''), 0);
    assert.equal(sink.write('é'), 2);
    assert.equal(sink.write('\u{1F600}'), 4);
    assert.equal(sink.write('\ud800'), 3, 'lone surrogate is encoded as U+FFFD');
    assert.equal(sink.write(new ArrayBuffer(0)), 0);
    assert.equal(sink.write(new Uint8Array(0)), 0);
    const backing = new Uint8Array([9, 1, 2, 3, 9]).buffer;
    assert.equal(sink.write(new DataView(backing, 1, 3)), 3);
    assert.equal(sink.write(new Uint8Array(backing, 4, 1)), 1);
    assert.equal(sink.write(new Uint16Array([0x0201, 0x0403])), 4);
    assert.equal(sink.write(backing.slice(1, 3)), 2);
    assert.deepEqual(bytes(sink.end()), [
        0xc3, 0xa9,
        0xf0, 0x9f, 0x98, 0x80,
        0xef, 0xbf, 0xbd,
        1, 2, 3,
        9,
        1, 2, 3, 4,
        1, 2,
    ]);
});

test('bun: ArrayBufferSink write() accepts SharedArrayBuffer and views over it', () => {
    const shared = new SharedArrayBuffer(4);
    new Uint8Array(shared).set([5, 6, 7, 8]);
    const sink = started();
    assert.equal(sink.write(shared), 4);
    assert.equal(sink.write(new Uint8Array(shared, 1, 2)), 2);
    assert.deepEqual(bytes(sink.end()), [5, 6, 7, 8, 6, 7]);
});

test('bun: ArrayBufferSink copies intrinsic view windows without using ArrayBuffer.isView', () => {
    const source = new Uint8Array([10, 11, 12, 13]);
    const view = new Uint8Array(source.buffer, 1, 2);
    shadowBufferGetters(view);
    const sink = started();
    assert.equal(sink.write(view), 2);
    source.fill(0xff);
    assert.equal(sink.write(view), 2);
    const original = ArrayBuffer.isView;
    let result: SinkResult;
    try {
        ArrayBuffer.isView = () => { throw new Error('replaced ArrayBuffer.isView'); };
        assert.equal(sink.write(new Uint8Array([20, 21])), 2);
        assert.equal(sink.write(new DataView(new Uint8Array([22, 23]).buffer)), 2);
        result = sink.end();
    } finally {
        ArrayBuffer.isView = original;
    }
    assert.deepEqual(bytes(result), [11, 12, 255, 255, 20, 21, 22, 23]);
});

test('bun: ArrayBufferSink write() rejects unsupported chunks with TypeError', () => {
    const sink = started();
    assert.throws(() => Reflect.apply(sink.write, sink, []), { code: 'ERR_MISSING_ARGS' });
    for (const value of [undefined, null, 1, true, {}, [1, 2], Symbol('x'), 1n, new Blob(['a'])]) {
        assert.throws(() => sink.write(value as never), {
            name: 'TypeError',
            code: value == null ? 'ERR_STREAM_NULL_VALUES' : 'ERR_INVALID_ARG_TYPE',
        });
    }
    let conversions = 0;
    const boxed = Object.assign(new String('ignored'), {
        [Symbol.toPrimitive](hint: string) {
            assert.equal(hint, 'string');
            conversions++;
            return 'é';
        },
    });
    assert.equal(sink.write(boxed as never), 2);
    assert.equal(conversions, 1);
    assert.deepEqual(bytes(sink.end()), [195, 169]);
});

test('bun: ArrayBufferSink grows across many small and large writes', () => {
    const sink = started();
    const expected: number[] = [];
    for (let i = 0; i < 2000; i++) {
        const chunk = new Uint8Array(i % 7).fill(i & 0xff);
        sink.write(chunk);
        expected.push(...chunk);
    }
    const large = new Uint8Array(100_000).map((_, i) => i & 0xff);
    assert.equal(sink.write(large), 100_000);
    const result = new Uint8Array(sink.end() as ArrayBuffer);
    assert.equal(result.length, expected.length + large.length);
    assert.deepEqual([...result.subarray(0, expected.length)], expected);
    assert.deepEqual(result.subarray(expected.length), large);
});

test('bun: ArrayBufferSink without stream flush() returns zero and keeps data', () => {
    const sink = started();
    assert.equal(sink.flush(), 0);
    sink.write('abc');
    sink.write('de');
    assert.equal(sink.flush(), 0);
    sink.write('f');
    assert.equal(sink.flush(), 0);
    // flush() never drains in this mode: end() still returns everything.
    assert.deepEqual(bytes(sink.end()), [97, 98, 99, 100, 101, 102]);
});

test('bun: ArrayBufferSink stream flush() returns independent, exactly sized configured results', () => {
    for (const asUint8Array of [false, true]) {
        const sink = started({ stream: true, asUint8Array, highWaterMark: 64 });
        const empty = sink.flush();
        assert.equal(empty.constructor, asUint8Array ? Uint8Array : ArrayBuffer);
        assert.deepEqual(bytes(empty), []);
        sink.write('ab');
        const first = sink.flush();
        if (asUint8Array) {
            const view = asView(first);
            assert.equal(view.byteOffset, 0);
            assert.equal(view.buffer.byteLength, 2);
        } else {
            assert.ok(first instanceof ArrayBuffer);
        }
        sink.write('c');
        sink.write('d');
        assert.deepEqual(bytes(sink.flush()), [99, 100]);
        assert.deepEqual(bytes(first), [97, 98], 'later writes cannot alias a returned chunk');
        sink.write('e');
        const final = sink.end();
        assert.equal(final.constructor, asUint8Array ? Uint8Array : ArrayBuffer);
        assert.deepEqual(bytes(final), [101], 'end() returns only what was not flushed');
    }
});

test('bun: ArrayBufferSink highWaterMark is only a hint', () => {
    for (const highWaterMark of [0, 1, 3, 4096, 2 ** 40, Infinity, -5, NaN, 1.9, '8', null, {}]) {
        const sink = started({ highWaterMark: highWaterMark as number });
        sink.write('hello world');
        assert.deepEqual(bytes(sink.end()), [...new TextEncoder().encode('hello world')], String(highWaterMark));
    }
});

test('bun: ArrayBufferSink highWaterMark uses captured numeric intrinsics', () => {
    const nativeNumberIsFinite = Number.isFinite;
    const nativeMathTrunc = Math.trunc;
    const nativeMathMin = Math.min;
    const calls = { isFinite: 0, trunc: 0, min: 0 };
    let result: SinkResult;
    try {
        Number.isFinite = () => { calls.isFinite++; throw new Error('patched Number.isFinite called'); };
        Math.trunc = () => { calls.trunc++; throw new Error('patched Math.trunc called'); };
        Math.min = () => { calls.min++; throw new Error('patched Math.min called'); };
        const sink = started({ highWaterMark: 1.5 });
        sink.write('ok');
        result = sink.end();
    } finally {
        Number.isFinite = nativeNumberIsFinite;
        Math.trunc = nativeMathTrunc;
        Math.min = nativeMathMin;
    }
    assert.deepEqual(calls, { isFinite: 0, trunc: 0, min: 0 });
    assert.deepEqual(bytes(result), [111, 107]);
});

test('bun: ArrayBufferSink option flags only honor real booleans and non-object options are ignored', () => {
    for (const options of [undefined, null, 0, 'x', true, [], {}, { asUint8Array: 1, stream: 'yes' }]) {
        const sink = started(options as never);
        sink.write('a');
        assert.equal(sink.flush(), 0, 'stream stays off');
        assert.ok(sink.end() instanceof ArrayBuffer, 'asUint8Array stays off');
    }
});

test('bun: ArrayBufferSink works before start() with default options', () => {
    const sink = new ArrayBufferSink();
    assert.equal(sink.write('ab'), 2);
    assert.equal(sink.flush(), 0);
    assert.deepEqual(bytes(sink.end()), [97, 98]);
});

test('bun: ArrayBufferSink end() ends non-stream collection until start()', () => {
    const sink = started({ asUint8Array: true });
    sink.write('a');
    assert.deepEqual(bytes(sink.end()), [97]);
    assert.equal(sink.write('b'), 1);
    assert.equal(sink.flush(), 0);
    const repeated = sink.end();
    assert.ok(repeated instanceof ArrayBuffer);
    assert.deepEqual(bytes(repeated), []);

    sink.start();
    sink.write('c');
    assert.deepEqual(bytes(asView(sink.end())), [99], 'start() reopens and preserves unmodified options');
});

test('bun: ArrayBufferSink start() resets data, preserves empty options, and reopens an ended sink', () => {
    const sink = started({ stream: true, asUint8Array: true });
    sink.write('old');
    sink.start();
    sink.write('new');
    assert.deepEqual(bytes(asView(sink.flush())), [110, 101, 119]);
    assert.deepEqual(bytes(asView(sink.end())), []);

    sink.start({ asUint8Array: true }); // A typed option resets omitted options to defaults.
    assert.equal(sink.write('again'), 5);
    assert.deepEqual(bytes(sink.end()), [97, 103, 97, 105, 110]);
});

test('bun: ArrayBufferSink typed start options reset omitted flags while invalid values preserve flags', () => {
    const sink = started({ stream: true, asUint8Array: true });
    sink.start({ stream: 'yes', asUint8Array: 1, highWaterMark: '8' } as never);
    sink.write('a');
    assert.deepEqual(bytes(asView(sink.flush())), [97], 'invalid option types preserve the configuration');

    sink.start({ highWaterMark: NaN });
    sink.write('b');
    assert.equal(sink.flush(), 0, 'a number-valued highWaterMark resets omitted flags');
    const result = sink.end();
    assert.ok(result instanceof ArrayBuffer);
    assert.deepEqual(bytes(result), [98]);
});

test('bun: ArrayBufferSink streaming writes after end() remain available only to flush()', () => {
    const sink = started({ stream: true, asUint8Array: true });
    sink.write('a');
    assert.deepEqual(bytes(asView(sink.end())), [97]);
    assert.equal(sink.write('bc'), 2);
    assert.deepEqual(bytes(sink.end()), [], 'repeated end() is always an empty ArrayBuffer');
    assert.deepEqual(bytes(asView(sink.flush())), [98, 99]);
    assert.ok(sink.end() instanceof ArrayBuffer);
});

test('bun: ArrayBufferSink close releases pending bytes and cannot be reversed by start or coercion', () => {
    const sink = started(Object.assign(() => {}, { stream: true, asUint8Array: true }));
    sink.write('abc');
    const flushed = asView(sink.flush());
    sink.write('pending');
    const closed = /ArrayBufferSink has already been closed/;
    const chunk = Object.assign(new String('ignored'), {
        toString() { sink.close(); return 'late write'; },
    });
    assert.throws(() => sink.write(chunk as never), closed);
    sink.close();
    assert.throws(() => sink.start(), closed);
    assert.throws(() => sink.write(''), closed);
    assert.throws(() => sink.flush(), closed);
    assert.throws(() => sink.end(), closed);
    assert.deepEqual(bytes(flushed), [97, 98, 99]);

    const other = started();
    assert.throws(() => other.start({ get stream() { other.close(); return true; } }), closed);
    assert.throws(() => other.end(), closed);
});

test('bun: ArrayBufferSink instances are independent and methods reject foreign receivers', () => {
    const a = started();
    const b = started();
    a.write('a');
    b.write('b');
    assert.deepEqual(bytes(a.end()), [97]);
    assert.deepEqual(bytes(b.end()), [98]);
    for (const method of ['start', 'write', 'flush', 'end'] as const) {
        assert.throws(() => Reflect.apply(Object.getPrototypeOf(a)[method], {}, ['x']), {
            name: 'TypeError', code: 'ERR_INVALID_THIS',
        }, method);
    }

    const poisoned = new Uint8Array(1);
    const inputError = new Error('input accessor must not run');
    Object.defineProperty(poisoned, 'buffer', { get() { throw inputError; } });
    assert.throws(
        () => ArrayBufferSink.prototype.write.call({} as ArrayBufferSink, poisoned),
        (error: unknown) => error instanceof TypeError && error !== inputError,
        'write brands its receiver before inspecting a valid binary input',
    );
});

test('bun: ArrayBufferSink start() is atomic against throwing getters', () => {
    const sink = started();
    sink.write('keep');
    const boom = new Error('boom');
    assert.throws(() => sink.start({ get stream(): boolean { throw boom; } }), boom);
    assert.deepEqual(bytes(sink.end()), [107, 101, 101, 112], 'failed start() leaves the sink untouched');
});
