import { deepStrictEqual, strictEqual, ok, throws } from 'node:assert';
import * as v8 from 'node:v8';

Deno.test('v8: serialize round-trips objects, primitives and typed arrays', () => {
    for (const input of [{ a: 1, b: [1, 2, 3], c: 'str', d: true, e: null }, 42, 'hello', new Uint16Array([1, 2, 3])]) {
        const serialized = v8.serialize(input);
        ok(serialized instanceof Uint8Array || Buffer.isBuffer(serialized));
        deepStrictEqual(v8.deserialize(serialized), input);
    }
});

Deno.test('v8: serialize preserves cycles, Map, Set, and BigInt', () => {
    const input: {
        map: Map<string, number>;
        set: Set<number>;
        big: bigint;
        self?: unknown;
    } = {
        map: new Map([['a', 1]]),
        set: new Set([2, 3]),
        big: 123n,
    };
    input.self = input;
    const output = v8.deserialize(v8.serialize(input)) as typeof input;
    strictEqual(output.self, output);
    deepStrictEqual(output, input);

    const buffer = new ArrayBuffer(65536);
    const bytes = new Uint8Array(buffer, 8, 16);
    bytes.set([1, 2, 3, 4]);
    const serialized = v8.serialize({ buffer, bytes, view: new DataView(buffer, 10, 8) });
    const decoded = v8.deserialize(serialized);
    serialized.fill(255);
    serialized.buffer.transfer();
    strictEqual(decoded.bytes.buffer, decoded.buffer);
    strictEqual(decoded.view.buffer, decoded.buffer);
    strictEqual(decoded.bytes.byteOffset, 8);
    strictEqual(decoded.view.byteOffset, 10);
    deepStrictEqual([...decoded.bytes.subarray(0, 4)], [1, 2, 3, 4]);
    decoded.view.setUint8(0, 9);
    strictEqual(decoded.bytes[2], 9);
});

Deno.test('v8: Serializer subclasses write values with implicit headers', () => {
    for (const Serializer of [v8.Serializer, v8.DefaultSerializer]) {
        const serializer = new Serializer();
        serializer.writeValue({ x: 42 });
        deepStrictEqual(new v8.Deserializer(serializer.releaseBuffer()).readValue(), { x: 42 });
    }
});

Deno.test('v8: Deserializer header gates wire version and precedes its value', () => {
    const serializer = new v8.Serializer();
    serializer.writeHeader();
    serializer.writeValue({ x: 1 });
    serializer.writeValue({ x: 2 });
    const deserializer = new v8.Deserializer(serializer.releaseBuffer());
    throws(() => deserializer.getWireFormatVersion(), Error);
    strictEqual(deserializer.readHeader(), true);
    strictEqual(deserializer.getWireFormatVersion(), 1);
    deepStrictEqual(deserializer.readValue(), { x: 1 });
    deepStrictEqual(deserializer.readValue(), { x: 2 });
    throws(() => deserializer.readValue(), Error);
});

Deno.test('v8: serialize of function throws clone error', () => {
    throws(() => v8.serialize(() => {}), error =>
        error instanceof Error && /could not be cloned/i.test(error.message));
});

Deno.test('v8: Serializer releaseBuffer can be called repeatedly', () => {
    const serializer = new v8.Serializer();
    serializer.writeHeader();
    ok(serializer.releaseBuffer().byteLength > 0);
    strictEqual(serializer.releaseBuffer().byteLength, 0);
    serializer.writeHeader();
    ok(serializer.releaseBuffer().byteLength > 0);
});

Deno.test('v8: raw methods preserve cursor bounds and borrow input bytes', () => {
    const serializer = new v8.Serializer();
    serializer.writeUint32(0x78563412);
    serializer.writeUint64(0x11223344, 0x55667788);
    serializer.writeDouble(1.5);
    serializer.writeRawBytes(Buffer.from([1, 2, 3, 4]));

    const serialized = serializer.releaseBuffer();
    const backing = new Uint8Array(serialized.byteLength + 8);
    backing.set(serialized, 4);
    const deserializer = new v8.Deserializer(new DataView(backing.buffer, 4, serialized.byteLength) as unknown as Uint8Array);
    strictEqual(deserializer.readUint32(), 0x78563412);
    deepStrictEqual(deserializer.readUint64(), [0x11223344, 0x55667788]);
    strictEqual(deserializer.readDouble(), 1.5);
    throws(() => deserializer.readRawBytes(-1), Error);
    throws(() => deserializer.readRawBytes(Infinity), Error);
    throws(() => deserializer.readRawBytes(5), Error);
    strictEqual(deserializer.readRawBytes(0).byteLength, 0);
    const raw = deserializer.readRawBytes(3.9);
    deepStrictEqual([...raw], [1, 2, 3]);
    strictEqual(raw.buffer, backing.buffer);
    strictEqual(raw.byteOffset, 24);
    backing[24] = 7;
    raw[1] = 8;
    deepStrictEqual([...raw], [7, 8, 3]);
    strictEqual(backing[25], 8);
    deepStrictEqual([...deserializer.readRawBytes(undefined as unknown as number)], [4]);
    throws(() => deserializer.readUint32(), Error);

    const truncated = new v8.Deserializer(new Uint16Array(new Uint8Array([1, 2, 3, 4]).buffer));
    throws(() => truncated.readUint64(), Error);
    strictEqual(truncated.readUint32(), 0x04030201);

    const shared = new Uint8Array(new SharedArrayBuffer(8), 2, 4);
    const sharedRaw = new v8.Deserializer(shared).readRawBytes(2);
    strictEqual(sharedRaw.buffer, shared.buffer);
    strictEqual(sharedRaw.byteOffset, 2);
    sharedRaw[0] = 5;
    shared[1] = 6;
    deepStrictEqual([...sharedRaw], [5, 6]);

    const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
    const resized = new v8.Deserializer(new Uint8Array(resizable, 4, 8));
    resizable.resize(2);
    throws(() => resized.readRawBytes(1), Error);
    throws(() => resized.readRawBytes(0), RangeError);
    resizable.resize(16);
    deepStrictEqual([...resized.readRawBytes(2)], [0, 0]);
    const detached = new v8.Deserializer(new Uint8Array(resizable, 4, 8));
    resizable.transfer();
    throws(() => detached.readRawBytes(0), TypeError);
});

Deno.test('v8: Serializer and Deserializer reject non-view raw buffers', () => {
    const serializer = new v8.Serializer();
    for (const value of ['abc', {}, new ArrayBuffer(8)]) {
        const invalid = value as unknown as Uint8Array;
        throws(() => new v8.Deserializer(invalid), TypeError);
        throws(() => serializer.writeRawBytes(invalid), TypeError);
    }
});

Deno.test('v8: invalid serialized data throws while reading header', () => {
    const invalid = new Uint8Array([1, 2, 3]);
    throws(() => v8.deserialize(Buffer.from(invalid)), Error);
    const serialized = v8.serialize({ value: 42 });
    for (const length of [5, 9, serialized.byteLength - 1]) {
        throws(() => v8.deserialize(serialized.subarray(0, length)), Error);
    }
});

Deno.test('v8: setFlagsFromString changes cachedDataVersionTag', () => {
    strictEqual(v8.setFlagsFromString(''), undefined);
    const before = v8.cachedDataVersionTag();
    ok(before > 0);
    strictEqual(v8.setFlagsFromString('--allow_natives_syntax'), undefined);
    const after = v8.cachedDataVersionTag();
    ok(after !== before);
    v8.setFlagsFromString('');
});
