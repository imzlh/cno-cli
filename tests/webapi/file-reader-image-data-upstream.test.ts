import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { withTimeout } from '../_helpers/timeout.ts';

Deno.test('FileReader: event attributes keep their registration position when replaced or cleared', async () => {
    const reader = new FileReader();
    const events: Array<[string, number]> = [];
    const calls: string[] = [];
    for (const name of ['loadstart', 'progress', 'load', 'loadend']) {
        reader.addEventListener(name, event => events.push([name, (event as ProgressEvent).loaded]));
    }
    reader.onload = () => calls.push('old');
    reader.addEventListener('load', () => calls.push('listener'));
    reader.onload = null;
    reader.onload = () => calls.push('new');
    const finished = Promise.withResolvers<void>();
    reader.onloadend = () => finished.resolve();
    reader.readAsText(new Blob(['Hello World']));
    throws(() => reader.readAsText(new Blob(['second'])), { name: 'InvalidStateError' });
    await withTimeout(finished.promise, 1000, 'FileReader completion');
    deepStrictEqual(calls, ['new', 'listener']);
    deepStrictEqual(events, [['loadstart', 0], ['progress', 11], ['load', 11], ['loadend', 11]]);
    strictEqual(reader.result, 'Hello World');
    strictEqual(reader.readyState, FileReader.DONE);
    reader.abort();
    strictEqual(reader.result, null);
    for (const afterRegistration of [false, true]) {
        const target = new FileReader();
        const register = target.addEventListener;
        let attempts = 0;
        let calls = 0;
        target.addEventListener = function (type, listener, options) {
            attempts++;
            if (afterRegistration || attempts > 1) register.call(this, type, listener, options);
            if (attempts === 1) throw new Error('registration failed');
        };
        throws(() => { target.onload = () => calls++; }, /registration failed/);
        target.onload = () => calls++;
        target.dispatchEvent(new ProgressEvent('load'));
        strictEqual(calls, 1);
    }
});

Deno.test('FileReader: each representation uses Blob bytes and text keeps the Web encoding labels', async () => {
    const blob = new Blob([Uint8Array.of(0, 65, 255)], { type: 'application/test' });
    const cases = [
        ['readAsArrayBuffer', undefined, Uint8Array.of(0, 65, 255)],
        ['readAsBinaryString', undefined, '\x00A\xff'],
        ['readAsDataURL', undefined, 'data:application/test;base64,AEH/'],
        ['readAsText', undefined, '\x00A�'],
        ['readAsText', 'latin1', '\x00Aÿ'],
    ] as const;
    for (const [method, encoding, expected] of cases) {
        const reader = new FileReader();
        const finished = Promise.withResolvers<void>();
        reader.onloadend = () => finished.resolve();
        Reflect.apply(reader[method], reader, [blob, encoding]);
        await withTimeout(finished.promise, 1000, method);
        strictEqual(reader.error, null);
        if (expected instanceof Uint8Array) {
            ok(reader.result instanceof ArrayBuffer);
            deepStrictEqual(new Uint8Array(reader.result), expected);
        } else strictEqual(reader.result, expected);
    }
});

Deno.test('FileReader: reentrant reads suppress the previous loadend', async () => {
    const failure = new DOMException('file unavailable', 'NotFoundError');
    class FailedBlob extends Blob {
        async arrayBuffer(): Promise<ArrayBuffer> { throw failure; }
    }
    for (const event of ['load', 'abort', 'error'] as const) {
        const reader = new FileReader();
        const results: Array<string | ArrayBuffer | null> = [];
        const ends: Array<string | ArrayBuffer | null> = [];
        const finished = Promise.withResolvers<void>();
        reader.addEventListener(event, () => {
            if (reader.result === 'second') return;
            if (event === 'error') strictEqual(reader.error, failure);
            results.push(reader.result);
            reader.readAsText(new Blob(['second']));
        });
        reader.onloadend = () => { ends.push(reader.result); finished.resolve(); };
        reader.readAsText(event === 'error' ? new FailedBlob() : new Blob(['first']));
        if (event === 'abort') reader.abort();
        await withTimeout(finished.promise, 1000, event + ' reentry');
        deepStrictEqual(results, [event === 'load' ? 'first' : null]);
        deepStrictEqual(ends, ['second']);
        strictEqual(reader.readyState, FileReader.DONE);
        strictEqual(reader.error, null);
    }
});

Deno.test('FileReader: abort is silent before reading and prevents stale completion', async () => {
    const reader = new FileReader();
    const events: string[] = [];
    for (const name of ['load', 'abort', 'loadend']) reader.addEventListener(name, () => events.push(name));
    reader.abort();
    strictEqual(reader.readyState, FileReader.EMPTY);
    strictEqual(reader.result, null);
    strictEqual(reader.error, null);
    deepStrictEqual(events, []);
    const requested = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<ArrayBuffer>();
    class DeferredBlob extends Blob {
        arrayBuffer(): Promise<ArrayBuffer> { requested.resolve(); return pending.promise; }
    }
    reader.readAsDataURL(new DeferredBlob());
    await withTimeout(requested.promise, 1000, 'FileReader starts reading');
    reader.abort();
    deepStrictEqual(events, ['abort', 'loadend']);
    strictEqual(reader.result, null);
    strictEqual(reader.readyState, FileReader.DONE);
    pending.resolve(Uint8Array.of(65).buffer);
    const finished = Promise.withResolvers<void>();
    reader.onloadend = () => finished.resolve();
    reader.readAsText(new Blob(['next']));
    await withTimeout(finished.promise, 1000, 'FileReader after abort');
    deepStrictEqual(events, ['abort', 'loadend', 'load', 'loadend']);
    strictEqual(reader.result, 'next');
});

Deno.test('webapi upstream: ImageData constructs unorm8 data with defaults', () => {
    const imageData = new ImageData(16, 9);
    strictEqual(imageData.data.constructor, Uint8ClampedArray);
    strictEqual(imageData.data.length, 16 * 9 * 4);
    strictEqual(imageData.width, 16);
    strictEqual(imageData.height, 9);
    strictEqual(imageData.pixelFormat, 'rgba-unorm8');
    strictEqual(imageData.colorSpace, 'srgb');
});

Deno.test('webapi upstream: ImageData accepts existing data and settings', () => {
    const unorm8 = new Uint8ClampedArray(16 * 9 * 4);
    const imageData = new ImageData(unorm8, 16, 9, { colorSpace: 'display-p3' });
    strictEqual(imageData.data, unorm8);
    strictEqual(imageData.width, 16);
    strictEqual(imageData.height, 9);
    strictEqual(imageData.pixelFormat, 'rgba-unorm8');
    strictEqual(imageData.colorSpace, 'display-p3');

    const float16 = new Float16Array(16 * 9 * 4);
    const floatData = new ImageData(float16, 16, undefined, { pixelFormat: 'rgba-float16' });
    strictEqual(floatData.data, float16);
    strictEqual(floatData.height, 9);
    strictEqual(floatData.pixelFormat, 'rgba-float16');
});

Deno.test('webapi upstream: ImageData validates dimensions data length and settings', () => {
    throws(() => new ImageData(0, 1), RangeError);
    throws(() => new ImageData(1, -1), RangeError);
    throws(() => new ImageData(1.5, 1), RangeError);
    throws(() => new ImageData(new Uint8ClampedArray(3), 1), RangeError);
    throws(() => new ImageData(new Uint8ClampedArray(8), 1, 3), RangeError);
    throws(() => new ImageData(new Uint8ClampedArray(4), 1, 1, { pixelFormat: 'rgba-float16' }), TypeError);
    throws(() => new ImageData(new Float16Array(4), 1, 1, { pixelFormat: 'rgba-unorm8' }), TypeError);
    throws(() => new ImageData(1, 1, { colorSpace: 'bad' as PredefinedColorSpace }), TypeError);
    throws(() => new ImageData(1, 1, { pixelFormat: 'bad' as ImageDataPixelFormat }), TypeError);
});
