export function shadowBufferGetters(value: object, keys: readonly string[] = ['buffer', 'byteOffset', 'byteLength']): void {
    for (const key of keys) {
        Object.defineProperty(value, key, {
            configurable: true,
            get() { throw new Error(`shadowed ${key} getter ran`); },
        });
    }
}
