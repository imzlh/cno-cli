import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { createHmac } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { CryptoHasher } from '../../cno/src/bun/crypto/index.ts';

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const SHA256_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

Deno.test('bun: CryptoHasher branches incremental state across algorithms and reused chunks', () => {
    const input = Uint8Array.from({ length: 1031 }, (_, index) => (index * 29 + 7) & 255);
    const prefix = input.subarray(0, 521);
    const scratch = new Uint8Array(typeof SharedArrayBuffer === 'function'
        ? new SharedArrayBuffer(69)
        : new ArrayBuffer(69));
    for (const algorithm of CryptoHasher.algorithms) {
        const hasher = new CryptoHasher(algorithm);
        for (let offset = 0; offset < prefix.byteLength; offset += 67) {
            const chunk = prefix.subarray(offset, offset + 67);
            scratch.set(chunk, 1);
            hasher.update(new DataView(scratch.buffer, 1, chunk.byteLength));
            scratch.fill(0);
        }
        const branch = hasher.copy();
        const prefixOnly = branch.copy();
        strictEqual(hasher.update(input.subarray(521)).digest('hex'), CryptoHasher.hash(algorithm, input, 'hex'), algorithm);
        strictEqual(branch.update('tail').digest('hex'), new CryptoHasher(algorithm).update(prefix).update('tail').digest('hex'), algorithm);
        strictEqual(prefixOnly.digest('hex'), CryptoHasher.hash(algorithm, prefix, 'hex'), algorithm);
        strictEqual(hasher.digest('hex'), CryptoHasher.hash(algorithm, '', 'hex'), algorithm);
        strictEqual(hasher.update(input).digest('hex'), CryptoHasher.hash(algorithm, input, 'hex'), algorithm);
    }
});

Deno.test('bun: CryptoHasher HMAC branches preserve keys across block sizes', () => {
    const input = Uint8Array.from({ length: 513 }, (_, index) => (index * 17 + 3) & 255);
    const algorithms = [
        'md5', 'ripemd160', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512',
        'sha512-224', 'sha512-256', 'sha3-224', 'sha3-256', 'sha3-384', 'sha3-512',
    ];
    for (const algorithm of algorithms) {
        for (const length of [0, 71, 200]) {
            const key = Uint8Array.from({ length: length + 2 }, (_, index) => (index * 11 + 5) & 255).subarray(1, length + 1);
            const expected = createHmac(algorithm, key).update(input).digest('hex');
            const alternate = createHmac(algorithm, key).update(input.subarray(0, 257)).update('tail').digest('hex');
            const hasher = new CryptoHasher(algorithm, new DataView(key.buffer, key.byteOffset, key.byteLength));
            key.fill(0);
            hasher.update(input.subarray(0, 63)).update(input.subarray(63, 257));
            const branch = hasher.copy();
            strictEqual(hasher.update(input.subarray(257)).digest('hex'), expected, `${algorithm}/${length}`);
            strictEqual(branch.update('tail').digest('hex'), alternate, `${algorithm}/${length} copy`);
            throws(() => hasher.update('abc'), /HMAC has been consumed/);
            throws(() => hasher.digest(), /HMAC has been consumed/);
            throws(() => hasher.copy(), /HMAC has been consumed/);
        }
    }
});

Deno.test('bun: CryptoHasher known vectors cover aliases, state transitions and MD4 HMAC', () => {
    strictEqual(CryptoHasher.algorithms.includes('md4'), true);
    const cases: Array<[string, string, number, string, string, string]> = [
        ['MD4', 'md4', 16,
            'a448017aaf21d8525fc10ae87aa6729d',
            'bde52cb31de33e46245e05fbdbd6fb24',
            '31d6cfe0d16ae931b73c59d7e0c089c0'],
        ['SHA-256', 'sha256', 32,
            SHA256_ABC,
            'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ];
    for (const [inputAlgorithm, algorithm, byteLength, abc, prefix, empty] of cases) {
        const hasher = new CryptoHasher(inputAlgorithm).update('a');
        strictEqual(hasher.algorithm, algorithm);
        strictEqual(hasher.byteLength, byteLength);
        strictEqual(CryptoHasher.hash(inputAlgorithm, 'abc', 'hex'), abc);
        strictEqual(hasher.copy().update('bc').digest('hex'), abc);
        strictEqual(hasher.digest('hex'), prefix);
        strictEqual(hasher.digest('hex'), empty);
    }

    const key = new Uint8Array([9, 107, 101, 121, 9]).subarray(1, 4);
    const keyed = new CryptoHasher('md4', key).update('abc');
    key.fill(0);
    strictEqual(keyed.digest('hex'), '32c43d6d6eda7f1e464711473b956b68');
    strictEqual(new CryptoHasher('md4', '').update('abc').digest('hex'), '98444df21715fe461af8e4f8d5eaa5cf');
    strictEqual(
        new CryptoHasher('md4', new Uint8Array(65).fill(0x61)).update('abc').digest('hex'),
        'a4f6fadf1bd1f1f0e6b76a2fa86477fe',
    );
});

Deno.test('bun: MD4 hashes and HMAC preserve padding boundaries and cloned state', () => {
    const vectors: Array<[number, string, string]> = [
        [55, 'f86ea5181d880959eff65e5d326814cb', 'dfc51c239b8409f98b4e279c20706f94'],
        [56, 'd1e97a2e7f37140d0bd5ef36a006fe96', '1505b6ce7a49862a3fcdc7bdb906efbc'],
        [63, 'af94f96fbe5d42dd13a174dafd0d1f03', '69a0354ed23e3520d88cc3548abe6420'],
        [64, '5d72ce1779d951b4d8a4478584361d3e', 'ee4a510cbd62ce3345d25b14f185a5e7'],
        [65, '9aa47708562ebd26b717de56d678a467', 'cfc54f42c6beecea10a6dd0b0fd24e33'],
        [127, '996a9b0565e23d6e0792670ff165d31a', '48a42acc77814fedf098e651b45fc5fd'],
        [128, '871f36c1cffdd6e757e7553726778ed0', 'c87eb7a9bffe9b93b2b54bba85efd952'],
        [129, '079c7d0544b511c425ef8e96cd5bb53d', '4b6f16eb7d9ccd78589e059465b704bd'],
    ];
    for (const [length, digest, hmac] of vectors) {
        const input = Uint8Array.from({ length }, (_, index) => (index * 29 + 7) & 255);
        strictEqual(CryptoHasher.hash('md4', input, 'hex'), digest, `md4/${length}`);
        const key = Uint8Array.from({ length: 83 }, (_, index) => (index * 11 + 5) & 255);
        const hasher = new CryptoHasher('md4', new DataView(key.buffer, 0, 81));
        key.fill(0);
        hasher.update(input.subarray(0, 55));
        const branch = hasher.copy();
        hasher.update(input.subarray(55));
        branch.update(input.subarray(55, 64)).update(input.subarray(64));
        strictEqual(hasher.digest('hex'), hmac, `hmac-md4/${length}`);
        strictEqual(branch.digest('hex'), hmac, `hmac-md4/${length} copy`);
        throws(() => hasher.update('tail'), /HMAC has been consumed/);
        throws(() => branch.copy(), /HMAC has been consumed/);
    }
});

Deno.test('bun: SHAKE hashes preserve their sponge rate boundaries and reset length', () => {
    const vectors: Array<[string, number, string]> = [
        ['shake128', 167, 'f753936e7c90323047092b575e69e661'],
        ['shake128', 168, '1e8c2560e5900043afe6b28643c1b4c8'],
        ['shake128', 169, 'cf329f7bc0e299770e181c3a64046f40'],
        ['shake256', 135, '722366b1354b14c991481520719d4dc23458acb425060ab8c7b708e6e4b0d1db'],
        ['shake256', 136, '1d813c60c3053540df2a63be475f5bbe64553cc4cad99174a7f22d1fe7cd99b6'],
        ['shake256', 137, '519d54f1e0052896b7cd88124c1c8b797c1fe938ca097f8abf07d7cec50f16c6'],
    ];
    for (const [algorithm, length, expected] of vectors) {
        const input = Uint8Array.from({ length }, (_, index) => (index * 29 + 7) & 255);
        const hasher = new CryptoHasher(algorithm).update(input.subarray(0, length - 1));
        const branch = hasher.copy();
        strictEqual(CryptoHasher.hash(algorithm, input, 'hex'), expected, `${algorithm}/${length} static`);
        strictEqual(hasher.update(input.subarray(length - 1)).digest('hex'), expected, `${algorithm}/${length}`);
        strictEqual(branch.update(input.subarray(length - 1)).digest('hex'), expected, `${algorithm}/${length} copy`);
        strictEqual(hasher.digest('hex'), CryptoHasher.hash(algorithm, '', 'hex'), `${algorithm} reset`);
    }
});

Deno.test('bun: CryptoHasher handles HMAC, input views, and output buffers', () => {
    const input = new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4);
    const h = new CryptoHasher('sha256', 'key').update(input);
    input.fill(0);
    const out = new Uint8Array(64);
    strictEqual(h.digest(out), out);
    strictEqual(Buffer.from(out.subarray(0, 32)).toString('hex'), '9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab');
    deepStrictEqual(Array.from(out.subarray(32)), Array(32).fill(0));
    strictEqual(new CryptoHasher('shake128').digest('hex'), '7f9c2ba4e88f827d616045507605853e');
});

Deno.test('bun: CryptoHasher validates algorithms and outputs', () => {
    throws(() => new CryptoHasher('unknown'), TypeError);
    throws(
        () => new CryptoHasher(''),
        (error: unknown) => error instanceof TypeError && error.message === 'Invalid algorithm name' && code('ERR_INVALID_ARG_TYPE')(error),
    );
    for (const algorithm of ['', 'unknown', 'shake128']) {
        throws(
            () => new CryptoHasher(algorithm, 5 as never),
            (error: unknown) => error instanceof TypeError && error.message === 'hmacKey must be a string, ArrayBuffer or ArrayBufferView' && code('ERR_INVALID_ARG_TYPE')(error),
        );
    }
    throws(
        () => new CryptoHasher('unknown', 'key'),
        (error: unknown) => error instanceof TypeError
            && error.message === "algorithm must be one of 'blake2b256', 'blake2b512', 'blake2s256', 'md4', 'md5', 'ripemd160', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha512-224', 'sha512-256', 'sha3-224', 'sha3-256', 'sha3-384', 'sha3-512', 'shake128' or 'shake256'"
            && code('ERR_INVALID_ARG_TYPE')(error),
    );
    strictEqual(new CryptoHasher('SHA512-256').algorithm, 'sha512-256');
    throws(
        () => new CryptoHasher('shake128', 'key'),
        (error: unknown) => {
            return error instanceof Error
                && error.constructor === Error
                && error.name === 'TODOError'
                && error.message === 'HMAC is not supported for this algorithm yet'
                && (error as { code?: unknown }).code === undefined;
        },
    );
    const h = new CryptoHasher('sha256').update('abc');
    throws(() => h.digest(new Uint8Array(32)), TypeError);
    throws(() => h.digest('invalid'), TypeError);
    throws(() => h.digest(''), TypeError);
    throws(() => h.digest('utf-16le'), TypeError);
    strictEqual(h.digest('hex'), SHA256_ABC);
});

Deno.test('bun: CryptoHasher static hash has its own coercion and output contract', () => {
    const output = new Uint8Array(40).fill(42);
    strictEqual(CryptoHasher.hash('sha256', 'abc', output), output);
    strictEqual(Buffer.from(output.subarray(0, 32)).toString('hex'), SHA256_ABC);
    deepStrictEqual(Array.from(output.subarray(32)), Array(8).fill(42));
    const invalid: [algorithm: unknown, input: unknown, outputs: unknown[], message: string][] = [
        ['sha256', 'abc', [new Uint8Array(31)], 'TypedArray must be at least 32 bytes'],
        ['sha256', 'abc', [null], 'output must be of type string or ArrayBuffer or ArrayBufferView'],
        [new String('sha256'), 'abc', ['hex'], 'algorithm must be a string'],
        ['unknown', Symbol('input'), ['nope'], 'input must be a string, ArrayBuffer, ArrayBufferView or Blob'],
        ['unknown', 'abc', [null, 5, {}], 'output must be of type string or ArrayBuffer or ArrayBufferView'],
        ['unknown', 'abc', [undefined, 'nope', new Uint8Array(1)], 'Unsupported algorithm "unknown"'],
    ];
    for (const [algorithm, input, outputs, message] of invalid) {
        for (const output of outputs) {
            throws(
                () => Reflect.apply(CryptoHasher.hash, CryptoHasher, [algorithm, input, output]),
                (error: unknown) => error instanceof TypeError && error.message === message && code('ERR_INVALID_ARG_TYPE')(error),
            );
        }
    }
});

Deno.test('bun: CryptoHasher accepts views and preserves output offsets', () => {
    for (const output of [new ArrayBuffer(64), new DataView(new ArrayBuffer(64)), new Uint16Array(32), new Float64Array(8)]) {
        strictEqual(CryptoHasher.hash('SHA-256', 'abc', output), output);
        const bytes = output instanceof ArrayBuffer ? new Uint8Array(output) : new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
        strictEqual(Buffer.from(bytes.subarray(0, 32)).toString('hex'), SHA256_ABC);
    }
    const backing = new Uint8Array(80).fill(42);
    const output = backing.subarray(8, 72);
    strictEqual(new CryptoHasher('md5').update(new Blob(['abc'])).digest(output), output);
    strictEqual(Buffer.from(output.subarray(0, 16)).toString('hex'), '900150983cd24fb0d6963f7d28e17f72');
    deepStrictEqual(Array.from(backing.subarray(0, 8)), Array(8).fill(42));
    deepStrictEqual(Array.from(backing.subarray(72)), Array(8).fill(42));
    throws(() => new CryptoHasher('md5').digest(new Uint8Array(63)), /64 bytes/);
});

Deno.test('bun: CryptoHasher input encodings and unsupported algorithms', () => {
    strictEqual(new CryptoHasher('sha256').update('6162', 'HEX').digest('hex'), 'fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603');
    strictEqual(new CryptoHasher('sha256').update('é', 'UTF16LE').digest('hex'), '63e3c807f93f669a2625f37ee673726c36ef3e99b6b7db02c910be25087e0f9c');
    throws(() => new CryptoHasher('blake2s256', 'key'), /HMAC is not supported/);
    throws(() => new CryptoHasher('SHA-512-256'), TypeError);
});

Deno.test('bun: CryptoHasher replaces lone surrogates before string encoding', () => {
    strictEqual(
        CryptoHasher.hash('sha256', '\ud800', 'hex'),
        CryptoHasher.hash('sha256', '\ufffd', 'hex'),
    );
    strictEqual(
        new CryptoHasher('sha256').update('a\ud800b').digest('hex'),
        new CryptoHasher('sha256').update('a\ufffdb').digest('hex'),
    );
});

Deno.test('bun: CryptoHasher construction and receiver checks', () => {
    const Hash = CryptoHasher as unknown as {
        new (algorithm: string): CryptoHasher;
        (...args: unknown[]): unknown;
        hash: Function;
        prototype: CryptoHasher;
    };
    throws(() => Hash('sha256'), (error: unknown) => error instanceof TypeError && code('ERR_ILLEGAL_CONSTRUCTOR')(error));
    for (const method of [Hash.prototype.update, Hash.prototype.digest, Hash.prototype.copy]) {
        throws(
            () => Reflect.apply(method as Function, {}, ['abc']),
            (error: unknown) => error instanceof TypeError && code('ERR_INVALID_THIS')(error),
        );
    }
    const algorithm = Object.getOwnPropertyDescriptor(Hash.prototype, 'algorithm')!.get!;
    throws(() => algorithm.call(Object.create(Hash.prototype)), /only be used on instances of CryptoHasher/);
    strictEqual(Reflect.apply(Hash.hash, null, ['sha256', 'abc', 'hex']), SHA256_ABC);
});

Deno.test('bun: CryptoHasher accepts cross-realm buffers and preserves view windows', () => {
    const foreign = runInNewContext(`(() => {
        const inputBacking = new Uint8Array([9, 97, 98, 99, 9]);
        const outputBacking = new Uint8Array(80).fill(42);
        return {
            buffer: inputBacking.buffer,
            typed: inputBacking.subarray(1, 4),
            data: new DataView(inputBacking.buffer, 1, 3),
            outputBacking,
            output: outputBacking.subarray(8, 72),
        };
    })()`);
    strictEqual(CryptoHasher.hash('sha256', foreign.buffer, 'hex'), CryptoHasher.hash('sha256', new Uint8Array([9, 97, 98, 99, 9]), 'hex'));
    strictEqual(CryptoHasher.hash('sha256', foreign.typed, 'hex'), CryptoHasher.hash('sha256', 'abc', 'hex'));
    strictEqual(CryptoHasher.hash('sha256', foreign.data, foreign.output), foreign.output);
    strictEqual(Buffer.from(foreign.outputBacking.subarray(8, 40)).toString('hex'), CryptoHasher.hash('sha256', 'abc', 'hex'));
    deepStrictEqual(Array.from(foreign.outputBacking.subarray(0, 8)), Array(8).fill(42));
    deepStrictEqual(Array.from(foreign.outputBacking.subarray(72)), Array(8).fill(42));
});
