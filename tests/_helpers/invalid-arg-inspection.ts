import { ok, strictEqual, throws } from 'node:assert';

export function assertInvalidArgInspection(name: string, validate: (value: unknown) => unknown): void {
    const sentinel = new Error(`${name} validation sentinel`);
    let prototypeReads = 0;
    let constructorReads = 0;
    const proxy = new Proxy({}, {
        getPrototypeOf() {
            prototypeReads++;
            throw sentinel;
        },
        get(target, key, receiver) {
            if (key === 'constructor') constructorReads++;
            return Reflect.get(target, key, receiver);
        },
    });
    throws(() => validate(proxy), (error: Error & { code?: string }) => {
        strictEqual(error.code, 'ERR_INVALID_ARG_TYPE', name);
        return true;
    });
    strictEqual(prototypeReads, 0, `${name} must not inspect the prototype`);
    strictEqual(constructorReads, 1, `${name} constructor reads`);

    let nameReads = 0;
    constructorReads = 0;
    const constructor = Object.defineProperty(function NamedValue() {}, 'name', {
        get() {
            if (++nameReads > 1) throw sentinel;
            return 'NamedValue';
        },
    });
    const named = {
        get constructor() {
            constructorReads++;
            return constructor;
        },
    };
    throws(() => validate(named), (error: Error & { code?: string }) => {
        strictEqual(error.code, 'ERR_INVALID_ARG_TYPE', name);
        ok(error.message.endsWith('Received an instance of NamedValue'), name);
        return true;
    });
    strictEqual(constructorReads, 1, `${name} constructor reads`);
    strictEqual(nameReads, 1, `${name} constructor.name reads`);

    for (const prototype of [Object.prototype, null]) {
        constructorReads = 0;
        const throwing = Object.defineProperty(Object.create(prototype), 'constructor', {
            get() {
                constructorReads++;
                throw sentinel;
            },
        });
        throws(() => validate(throwing), (error) => {
            strictEqual(error, sentinel, `${name} constructor exception identity`);
            return true;
        });
        strictEqual(constructorReads, 1, `${name} throwing constructor reads`);
    }
}
