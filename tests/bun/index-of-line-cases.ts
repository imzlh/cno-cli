type IndexOfLine = (buffer: any, offset?: any) => number;
type Equal = (actual: unknown, expected: unknown, message?: string) => void;
type Throws = (fn: () => unknown, expected?: unknown) => void;
type RunInNewContext = (source: string) => any;

export function assertIndexOfLineCases(
    indexOfLine: IndexOfLine,
    assert: { equal: Equal; throws: Throws },
    runInNewContext: RunInNewContext,
): void {
    const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
    const equal = assert.equal;
    const throws = assert.throws;

    equal(indexOfLine(encode('ab\ncd\n').buffer), 2);

    const bytes = encode('ab\ncd\n');
    equal(indexOfLine(bytes, 3), 5);
    equal(indexOfLine(bytes, 2), 2);
    equal(indexOfLine(bytes, 0n), 2);
    equal(indexOfLine(bytes, 3n), 5);
    equal(indexOfLine(bytes, -1n), 2);
    equal(indexOfLine(bytes, 6n), -1);
    equal(indexOfLine(bytes, 2n ** 100n), -1);
    equal(indexOfLine(bytes.subarray(3), 1n), 2);

    equal(indexOfLine(encode('no newline')), -1);
    equal(indexOfLine(encode('a\nb'), 2), -1);
    equal(indexOfLine(new ArrayBuffer(0)), -1);
    equal(indexOfLine(encode('a\rb\r\nc')), 4);

    const backing = encode('xx\nyy\nzz');
    equal(indexOfLine(backing.subarray(3, 6)), 2);
    equal(indexOfLine(new DataView(backing.buffer, 0, 2)), -1);

    if (typeof SharedArrayBuffer === 'function') {
        const shared = new SharedArrayBuffer(4);
        new Uint8Array(shared).set([97, 10, 98, 10]);
        equal(indexOfLine(shared), 1);
    }

    const foreign = runInNewContext(`(() => {
        const buffer = new ArrayBuffer(8);
        new Uint8Array(buffer).set([120, 120, 10, 97, 98, 10, 121, 121]);
        return {
            buffer,
            typed: new Uint16Array(buffer, 2, 2),
            data: new DataView(buffer, 3, 3),
        };
    })()`);
    equal(indexOfLine(foreign.buffer), 2);
    equal(indexOfLine(foreign.typed), 0);
    equal(indexOfLine(foreign.data), 2);

    if (typeof SharedArrayBuffer === 'function') {
        const shared = runInNewContext(`(() => {
            const buffer = new SharedArrayBuffer(4);
            new Uint8Array(buffer).set([97, 10, 98, 10]);
            return { buffer, view: new Uint8Array(buffer, 1, 2) };
        })()`);
        equal(indexOfLine(shared.buffer), 1);
        equal(indexOfLine(shared.view), 0);
    }

    const view = new Uint8Array([97, 98, 10, 99]);
    for (const key of ['buffer', 'byteOffset', 'byteLength']) {
        Object.defineProperty(view, key, {
            configurable: true,
            get() { throw new Error(`shadowed ${key} getter ran`); },
        });
    }
    equal(indexOfLine(view), 2);

    const originalIndexOf = Uint8Array.prototype.indexOf;
    Object.defineProperty(Uint8Array.prototype, 'indexOf', {
        configurable: true,
        writable: true,
        value() { throw new Error('poisoned indexOf'); },
    });
    try {
        equal(indexOfLine(new Uint8Array([97, 10, 98])), 1);
        equal(indexOfLine(new Uint8Array([97, 10, 98]).buffer), 1);
    } finally {
        Object.defineProperty(Uint8Array.prototype, 'indexOf', {
            configurable: true,
            writable: true,
            value: originalIndexOf,
        });
    }

    for (const makeView of [
        (buffer: ArrayBuffer) => buffer,
        (buffer: ArrayBuffer) => new Uint8Array(buffer),
        (buffer: ArrayBuffer) => new DataView(buffer),
    ]) {
        const buffer = new ArrayBuffer(3);
        new Uint8Array(buffer).set([97, 10, 98]);
        equal(indexOfLine(makeView(buffer), {
            valueOf() {
                structuredClone(buffer, { transfer: [buffer] });
                return 0;
            },
        }), -1);
    }

    const raw = new ArrayBuffer(4);
    const typed = new Uint8Array(raw);
    const dataBuffer = new ArrayBuffer(4);
    const data = new DataView(dataBuffer);
    structuredClone(raw, { transfer: [raw] });
    structuredClone(dataBuffer, { transfer: [dataBuffer] });

    let coercions = 0;
    const offset = {
        [Symbol.toPrimitive](hint: string) {
            coercions++;
            equal(hint, 'number');
            return 0;
        },
    };
    equal(indexOfLine(raw, offset), -1);
    equal(indexOfLine(typed, offset), -1);
    equal(indexOfLine(data, offset), -1);
    equal(coercions, 3);

    throws(() => Reflect.construct(indexOfLine, [encode('\n')]), TypeError);
    throws(() => indexOfLine('text'), {
        name: 'TypeError',
        message: 'buffer must be an ArrayBuffer or ArrayBufferView',
        code: 'ERR_INVALID_ARG_TYPE',
    });
    throws(() => indexOfLine(encode('a\n'), Object(Symbol('offset'))), {
        name: 'TypeError',
        message: 'Cannot convert a symbol to a number',
    });

    let coerced = false;
    throws(() => indexOfLine({}, { valueOf() { coerced = true; return 0; } }), {
        code: 'ERR_INVALID_ARG_TYPE',
    });
    equal(coerced, false);
}
